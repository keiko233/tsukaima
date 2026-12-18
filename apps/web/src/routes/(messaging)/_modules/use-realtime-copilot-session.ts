import {
	realtimePendingApprovalSchema,
	type RealtimePendingApproval,
	type RealtimeSessionTicket,
} from "@tsukaima/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { client } from "@/lib/api";
import { runtimeWsUrl } from "@/lib/runtime-url";
import {
	classifyRealtimeCreateError,
	evaluateRealtimeApprovalControl,
	isRealtimeHardwareUnavailableReason,
	parseRealtimeCaptionEvent,
	realtimeApprovalDeadlineDelays,
	reconcileRealtimeApprovalArmState,
	type RealtimeApprovalArmState,
	type RealtimeApprovalDecision,
	type RealtimeCopilotErrorKey,
	type RealtimeCopilotStatus,
} from "./realtime-copilot-logic";
import {
	bindRealtimeControlSocket,
	createBrowserWebRtcClient,
	createLiveRealtimeSession,
	enqueueFrame,
	enqueuePrivacyBlock,
	prepareLiveCanvas,
	requestRealtimeMicrophoneStream,
	sendWsJson,
	stopLiveSessionGracefully,
	stopMediaStream,
	stopSessionByBeacon,
	teardownLiveSessionResources,
	type LiveRealtimeSession,
} from "./realtime-copilot-session-runtime";
import { applyCaption, createRollingCaptions, type RollingCaptionsState } from "./rolling-captions";

const DEFAULT_NOW = () => Date.now();

interface CloseLiveSessionOptions {
	readonly beacon: boolean;
	readonly errorKey: RealtimeCopilotErrorKey | null;
	readonly status: RealtimeCopilotStatus;
	readonly updateStatus: boolean;
}

export interface UseRealtimeCopilotSessionOptions {
	readonly conversationId: string;
	readonly now?: (() => number) | undefined;
	readonly onTargetError?: (() => void) | undefined;
	readonly targetId?: string | undefined;
}

export function useRealtimeCopilotSession(options: UseRealtimeCopilotSessionOptions) {
	const { conversationId, targetId } = options;
	const now = options.now ?? DEFAULT_NOW;
	const onTargetErrorRef = useRef(options.onTargetError);
	onTargetErrorRef.current = options.onTargetError;
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const liveRef = useRef<LiveRealtimeSession | null>(null);
	const generationRef = useRef(0);
	const mountedRef = useRef(true);
	const startInFlightRef = useRef(false);
	const stopInFlightRef = useRef<{
		readonly realtimeSessionId: string;
		readonly teardownToken: string;
	} | null>(null);
	const [status, setStatus] = useState<RealtimeCopilotStatus>("idle");
	const [errorKey, setErrorKey] = useState<RealtimeCopilotErrorKey | null>(null);
	const [captions, setCaptions] = useState<RollingCaptionsState>(() => createRollingCaptions());
	const [videoVisible, setVideoVisible] = useState(false);
	const [privacyBlocked, setPrivacyBlocked] = useState(false);
	const [pendingApproval, setPendingApproval] = useState<RealtimePendingApproval | null>(null);
	const [approvalArm, setApprovalArm] = useState<RealtimeApprovalArmState | null>(null);
	const [approvalClockMs, setApprovalClockMs] = useState<number>(() => now());
	const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null);

	const markLiveIfReady = useCallback((live: LiveRealtimeSession) => {
		if (live.closed || live.stopping || liveRef.current !== live) return;
		if (live.wsReady && live.rtcReady) setStatus("live");
	}, []);

	const applyPendingApproval = useCallback(
		(next: RealtimePendingApproval | null) => {
			const current = now();
			setApprovalClockMs(current);
			setPendingApproval(next);
			setApprovalArm((previous) => reconcileRealtimeApprovalArmState(previous, next, current));
		},
		[now],
	);

	const clearApproval = useCallback((approvalId?: string) => {
		if (approvalId === undefined) {
			setPendingApproval(null);
			setApprovalArm(null);
			setResolvingApprovalId(null);
			return;
		}
		setPendingApproval((previous) => (previous?.approvalId === approvalId ? null : previous));
		setApprovalArm((previous) => (previous?.approvalId === approvalId ? null : previous));
		setResolvingApprovalId((previous) => (previous === approvalId ? null : previous));
	}, []);

	const markApprovalExpired = useCallback(
		(approvalId: string) => {
			const expiredAt = now();
			setApprovalClockMs(expiredAt);
			setApprovalArm((previous) =>
				previous?.approvalId === approvalId
					? { ...previous, expiresAtMs: Math.min(previous.expiresAtMs, expiredAt) }
					: previous,
			);
		},
		[now],
	);

	const closeLiveSession = useCallback(
		(live: LiveRealtimeSession, closeOptions: CloseLiveSessionOptions) => {
			if (liveRef.current === live) liveRef.current = null;
			if (!teardownLiveSessionResources(live, closeOptions.beacon)) return;
			if (!closeOptions.updateStatus) return;
			setVideoVisible(false);
			setPrivacyBlocked(false);
			setPendingApproval(null);
			setApprovalArm(null);
			setResolvingApprovalId(null);
			setErrorKey(closeOptions.errorKey);
			setStatus(closeOptions.status);
		},
		[],
	);

	const blankVideo = useCallback(() => {
		const live = liveRef.current;
		if (live === null || live.closed || live.stopping) {
			setVideoVisible(false);
			setPrivacyBlocked(false);
			return;
		}
		enqueuePrivacyBlock(live, () => {
			setVideoVisible(false);
			setPrivacyBlocked(false);
		});
	}, []);

	const start = useCallback(async () => {
		if (liveRef.current !== null || startInFlightRef.current || stopInFlightRef.current !== null) {
			return;
		}
		startInFlightRef.current = true;
		const generation = ++generationRef.current;
		const enableVideo = targetId !== undefined;
		setStatus("starting");
		setErrorKey(null);
		setVideoVisible(false);
		setPrivacyBlocked(false);
		setCaptions(createRollingCaptions());
		clearApproval();
		let micStream: MediaStream | null = null;
		let ticket: RealtimeSessionTicket | null = null;
		let live: LiveRealtimeSession | null = null;
		let stage: RealtimeCopilotErrorKey = "mic";
		try {
			const mic = await requestRealtimeMicrophoneStream();
			micStream = mic.stream;
			if (generation !== generationRef.current || !mountedRef.current) {
				stopMediaStream(micStream);
				return;
			}
			stage = "session";
			ticket = await client.admin.realtime.createSession({
				conversationId,
				enableVideo,
				transport: "webrtc",
				...(targetId === undefined ? {} : { targetId }),
			});
			if (generation !== generationRef.current || !mountedRef.current) {
				stopSessionByBeacon(ticket.realtimeSessionId, ticket.teardownToken);
				stopMediaStream(micStream);
				return;
			}
			const sessionTicket = ticket;
			stage = "connection";
			setStatus("connecting");
			const canvas = prepareLiveCanvas(canvasRef.current);
			const audio = new Audio();
			audio.autoplay = true;
			audio.preload = "auto";
			const ws = new WebSocket(
				runtimeWsUrl(
					`${sessionTicket.controlWsPath}?realtimeSessionId=${encodeURIComponent(sessionTicket.realtimeSessionId)}`,
				),
			);
			let activeLive: LiveRealtimeSession | null = null;
			const webRtc = createBrowserWebRtcClient({
				audio,
				enableVideo,
				getActiveLive: () => activeLive,
				micStream,
				micTrack: mic.track,
				now,
				onEvent: (event) => {
					const current = activeLive;
					if (current === null || current.closed || current.stopping) return;
					const caption = parseRealtimeCaptionEvent(event);
					if (caption !== null) {
						setCaptions((previous) => applyCaption(previous, caption, now()));
					}
					const type =
						typeof event.event_type === "string"
							? event.event_type
							: typeof event.type === "string"
								? event.type
								: "";
					if (type === "interaction.requires_reconnection") {
						current.rtcReady = false;
						setStatus("reconnecting");
					} else if (type === "interaction.connected") {
						current.rtcReady = true;
						markLiveIfReady(current);
						void current.audio.play().catch(() => {});
					}
				},
				ticket: sessionTicket,
			});
			live = createLiveRealtimeSession({
				audio,
				canvas,
				client: webRtc,
				micStream,
				ticket: sessionTicket,
				ws,
			});
			activeLive = live;
			liveRef.current = live;
			bindRealtimeControlSocket(live, {
				onClose: () => {
					if (activeLive !== null) {
						closeLiveSession(activeLive, {
							beacon: false,
							errorKey: "connection",
							status: "error",
							updateStatus: true,
						});
					}
				},
				onError: () => setErrorKey("connection"),
				onMessage: (message) => {
					const current = activeLive;
					if (current === null || current.closed || current.stopping) return;
					switch (typeof message.type === "string" ? message.type : "") {
						case "realtime.ready":
							current.wsReady = true;
							sendWsJson(current.ws, { type: "ping" });
							markLiveIfReady(current);
							break;
						case "realtime.ping":
							sendWsJson(current.ws, { type: "pong" });
							break;
						case "realtime.frame":
							enqueueFrame(current, message, () => {
								setVideoVisible(true);
								setPrivacyBlocked(false);
							});
							break;
						case "realtime.frame.privacy_blocked": {
							const showBadge = !isRealtimeHardwareUnavailableReason(message.reason);
							enqueuePrivacyBlock(current, () => {
								setVideoVisible(false);
								setPrivacyBlocked(showBadge);
							});
							break;
						}
						case "realtime.approval": {
							if (message.pendingApproval === null || message.pendingApproval === undefined) {
								applyPendingApproval(null);
								break;
							}
							const parsed = realtimePendingApprovalSchema.safeParse(message.pendingApproval);
							if (parsed.success) applyPendingApproval(parsed.data);
							break;
						}
						case "realtime.session.closed": {
							const reason = typeof message.reason === "string" ? message.reason : "";
							const normal =
								reason === "stop" ||
								reason === "beacon" ||
								reason === "hard_deadline" ||
								reason === "shutdown";
							closeLiveSession(current, {
								beacon: false,
								errorKey: normal ? null : "connection",
								status: normal ? "stopped" : "error",
								updateStatus: true,
							});
							break;
						}
					}
				},
			});
			void webRtc
				.connect()
				.then(() => {
					if (live === null || live.closed || live.stopping) return;
					live.rtcReady = true;
					markLiveIfReady(live);
					void live.audio.play().catch(() => {});
				})
				.catch(() => {
					if (live === null || live.closed || live.stopping) return;
					closeLiveSession(live, {
						beacon: true,
						errorKey: "connection",
						status: "error",
						updateStatus: true,
					});
				});
		} catch (error) {
			const mappedStage = stage === "session" ? classifyRealtimeCreateError(error) : stage;
			if (mappedStage === "target") onTargetErrorRef.current?.();
			if (live !== null) {
				closeLiveSession(live, {
					beacon: true,
					errorKey: null,
					status: "error",
					updateStatus: false,
				});
			} else if (ticket !== null) {
				stopSessionByBeacon(ticket.realtimeSessionId, ticket.teardownToken);
			}
			stopMediaStream(micStream);
			if (generation === generationRef.current && mountedRef.current) {
				setStatus("error");
				setErrorKey(mappedStage);
			}
		} finally {
			startInFlightRef.current = false;
		}
	}, [
		applyPendingApproval,
		clearApproval,
		closeLiveSession,
		conversationId,
		markLiveIfReady,
		now,
		targetId,
	]);

	const stop = useCallback(() => {
		generationRef.current += 1;
		const live = liveRef.current;
		if (live === null) {
			setStatus((previous) =>
				previous === "starting" ||
				previous === "connecting" ||
				previous === "live" ||
				previous === "reconnecting"
					? "stopped"
					: previous,
			);
			return;
		}
		if (live.stopping || live.closed) return;
		if (live.teardownToken !== null) {
			stopInFlightRef.current = {
				realtimeSessionId: live.realtimeSessionId,
				teardownToken: live.teardownToken,
			};
		}
		setStatus("stopping");
		setVideoVisible(false);
		setPrivacyBlocked(false);
		clearApproval();
		void stopLiveSessionGracefully(live).finally(() => {
			stopInFlightRef.current = null;
			if (liveRef.current === live) liveRef.current = null;
			if (mountedRef.current) {
				setErrorKey(null);
				setStatus("stopped");
			}
		});
	}, [clearApproval]);

	const resolveApproval = useCallback(
		async (decision: RealtimeApprovalDecision) => {
			const approval = pendingApproval;
			if (approval === null) return;
			const control = evaluateRealtimeApprovalControl(
				approvalArm,
				now(),
				resolvingApprovalId === approval.approvalId,
			);
			if (decision === "approve" && control.approveDisabled) return;
			if (decision === "deny" && control.denyDisabled) return;
			setResolvingApprovalId(approval.approvalId);
			try {
				const result = await client.admin.realtime.resolveApproval({
					approvalId: approval.approvalId,
					decision,
				});
				const code =
					result.isError && typeof result.result.code === "string" ? result.result.code : "";
				if (!result.isError) {
					clearApproval(approval.approvalId);
				} else if (code === "APPROVAL_EXPIRED") {
					markApprovalExpired(approval.approvalId);
				} else if (code === "APPROVAL_ALREADY_RESOLVED" || code === "APPROVAL_NOT_FOUND") {
					clearApproval(approval.approvalId);
				} else {
					setErrorKey("approval");
				}
			} catch {
				setErrorKey("approval");
			} finally {
				setResolvingApprovalId((previous) => (previous === approval.approvalId ? null : previous));
			}
		},
		[approvalArm, clearApproval, markApprovalExpired, now, pendingApproval, resolvingApprovalId],
	);

	useEffect(() => {
		if (approvalArm === null) return undefined;
		const current = now();
		const { armInMs, expireInMs } = realtimeApprovalDeadlineDelays(approvalArm, current);
		const timers: Array<ReturnType<typeof setTimeout>> = [];
		if (armInMs !== undefined) {
			timers.push(setTimeout(() => setApprovalClockMs(now()), Math.max(0, armInMs)));
		}
		if (expireInMs !== undefined) {
			timers.push(setTimeout(() => setApprovalClockMs(now()), Math.max(0, expireInMs)));
		}
		return () => {
			for (const timer of timers) clearTimeout(timer);
		};
	}, [approvalArm, now]);

	useEffect(() => {
		mountedRef.current = true;
		const flushUnloadTeardown = (): void => {
			const live = liveRef.current;
			const pendingStop = stopInFlightRef.current;
			stopInFlightRef.current = null;
			if (live !== null && !live.closed) {
				closeLiveSession(live, {
					beacon: true,
					errorKey: null,
					status: "stopped",
					updateStatus: false,
				});
			} else if (pendingStop !== null) {
				stopSessionByBeacon(pendingStop.realtimeSessionId, pendingStop.teardownToken);
			}
		};
		window.addEventListener("pagehide", flushUnloadTeardown);
		return () => {
			mountedRef.current = false;
			generationRef.current += 1;
			window.removeEventListener("pagehide", flushUnloadTeardown);
			flushUnloadTeardown();
		};
	}, [closeLiveSession]);

	const approvalResolving =
		pendingApproval !== null && resolvingApprovalId === pendingApproval.approvalId;
	const approvalControl = useMemo(
		() => evaluateRealtimeApprovalControl(approvalArm, approvalClockMs, approvalResolving),
		[approvalArm, approvalClockMs, approvalResolving],
	);

	return {
		approvalControl,
		approvalResolving,
		blankVideo,
		canvasRef,
		captions,
		errorKey,
		pendingApproval,
		privacyBlocked,
		resolveApproval,
		start,
		status,
		stop,
		videoVisible,
	};
}
