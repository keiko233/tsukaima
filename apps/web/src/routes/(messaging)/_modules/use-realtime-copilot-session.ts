import {
	realtimePendingApprovalSchema,
	type RealtimePendingApproval,
	type RealtimeSessionTicket,
} from "@tsukaima/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { client } from "@/lib/api";
import { runtimeWsUrl } from "@/lib/runtime-url";
import {
	evaluateRealtimeApprovalControl,
	parseRealtimeCaptionEvent,
	realtimeApprovalDeadlineDelays,
	reconcileRealtimeApprovalArmState,
	type RealtimeApprovalArmState,
	type RealtimeApprovalDecision,
	type RealtimeCopilotErrorKey,
	type RealtimeCopilotStatus,
} from "./realtime-copilot-logic";
import {
	createLiveRealtimeSession,
	enqueueFrame,
	enqueuePrivacyBlock,
	invokeRealtimeFunction,
	prepareLiveCanvas,
	sendWsJson,
	stopMediaStream,
	stopSessionByBeacon,
	teardownLiveSessionResources,
	type LiveRealtimeSession,
} from "./realtime-copilot-session-runtime";
import { TsukaimaLiveWebRtcClient } from "./realtime-webrtc-client";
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
	readonly targetId?: string | undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export function useRealtimeCopilotSession(options: UseRealtimeCopilotSessionOptions) {
	const { conversationId, targetId } = options;
	const now = options.now ?? DEFAULT_NOW;
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const liveRef = useRef<LiveRealtimeSession | null>(null);
	const generationRef = useRef(0);
	const mountedRef = useRef(true);
	const startInFlightRef = useRef(false);
	const [status, setStatus] = useState<RealtimeCopilotStatus>("idle");
	const [errorKey, setErrorKey] = useState<RealtimeCopilotErrorKey | null>(null);
	const [captions, setCaptions] = useState<RollingCaptionsState>(() => createRollingCaptions());
	const [privacyBlocked, setPrivacyBlocked] = useState(false);
	const [pendingApproval, setPendingApproval] = useState<RealtimePendingApproval | null>(null);
	const [approvalArm, setApprovalArm] = useState<RealtimeApprovalArmState | null>(null);
	const [approvalClockMs, setApprovalClockMs] = useState<number>(() => now());
	const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null);

	const markLiveIfReady = useCallback((live: LiveRealtimeSession) => {
		if (live.closed || liveRef.current !== live) return;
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
			setPrivacyBlocked(false);
			setPendingApproval(null);
			setApprovalArm(null);
			setResolvingApprovalId(null);
			setErrorKey(closeOptions.errorKey);
			setStatus(closeOptions.status);
		},
		[],
	);

	const start = useCallback(async () => {
		if (liveRef.current !== null || startInFlightRef.current) return;
		startInFlightRef.current = true;
		const generation = ++generationRef.current;
		setStatus("starting");
		setErrorKey(null);
		setPrivacyBlocked(false);
		setCaptions(createRollingCaptions());
		clearApproval();
		let micStream: MediaStream | null = null;
		let ticket: RealtimeSessionTicket | null = null;
		let live: LiveRealtimeSession | null = null;
		let stage: RealtimeCopilotErrorKey = "mic";
		try {
			if (
				typeof navigator === "undefined" ||
				typeof navigator.mediaDevices?.getUserMedia !== "function"
			) {
				throw new Error("MIC_UNAVAILABLE");
			}
			micStream = await navigator.mediaDevices.getUserMedia({
				audio: {
					autoGainControl: true,
					channelCount: 1,
					echoCancellation: true,
					noiseSuppression: true,
				},
			});
			if (generation !== generationRef.current || !mountedRef.current) {
				stopMediaStream(micStream);
				return;
			}
			const micTrack = micStream.getAudioTracks()[0];
			if (micTrack === undefined) throw new Error("MIC_TRACK_UNAVAILABLE");
			stage = "session";
			ticket = await client.admin.realtime.createSession({
				conversationId,
				enableVideo: true,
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
			const handleProviderEvent = (event: Record<string, unknown>): void => {
				const current = activeLive;
				if (current === null || current.closed) return;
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
			};
			const webRtc = new TsukaimaLiveWebRtcClient({
				ticket: sessionTicket,
				micTrack,
				micStream,
				audioElement: audio,
				createPeerConnection: (configuration) => new RTCPeerConnection(configuration),
				createMediaStream: (tracks) =>
					tracks === undefined ? new MediaStream() : new MediaStream([...tracks]),
				fetch: (url, init) => globalThis.fetch(url, init),
				setTimeout: (handler, delayMs) =>
					globalThis.setTimeout(handler, delayMs) as unknown as number,
				clearTimeout: (handle) =>
					globalThis.clearTimeout(handle as unknown as ReturnType<typeof setTimeout>),
				now: () => now(),
				onFunctionCall: async (call) =>
					activeLive === null || activeLive.closed
						? {
								isError: true,
								result: {
									aborted: true,
									code: "SESSION_CLOSED",
									reason: "session_closed",
								},
							}
						: await invokeRealtimeFunction(activeLive, call),
				onEvent: handleProviderEvent,
				refreshToken: async () =>
					await client.admin.realtime.refreshToken({
						realtimeSessionId: sessionTicket.realtimeSessionId,
					}),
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
			const handleControlMessage = (message: Record<string, unknown>): void => {
				const current = activeLive;
				if (current === null || current.closed) return;
				const type = typeof message.type === "string" ? message.type : "";
				switch (type) {
					case "realtime.ready": {
						current.wsReady = true;
						sendWsJson(current.ws, { type: "ping" });
						markLiveIfReady(current);
						break;
					}
					case "realtime.ping": {
						sendWsJson(current.ws, { type: "pong" });
						break;
					}
					case "realtime.frame": {
						enqueueFrame(current, message, () => setPrivacyBlocked(false));
						break;
					}
					case "realtime.frame.privacy_blocked": {
						enqueuePrivacyBlock(current, () => setPrivacyBlocked(true));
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
			};
			ws.addEventListener("message", (event) => {
				if (typeof event.data !== "string" || live === null || live.closed) return;
				let parsed: unknown;
				try {
					parsed = JSON.parse(event.data);
				} catch {
					return;
				}
				const record = asRecord(parsed);
				if (record !== undefined) handleControlMessage(record);
			});
			ws.addEventListener("error", () => {
				if (live !== null && !live.closed) setErrorKey("connection");
			});
			ws.addEventListener("close", () => {
				if (live === null || live.closed) return;
				closeLiveSession(live, {
					beacon: false,
					errorKey: "connection",
					status: "error",
					updateStatus: true,
				});
			});
			void webRtc
				.connect()
				.then(() => {
					if (live === null || live.closed) return;
					live.rtcReady = true;
					markLiveIfReady(live);
					void live.audio.play().catch(() => {});
				})
				.catch(() => {
					if (live === null || live.closed) return;
					closeLiveSession(live, {
						beacon: true,
						errorKey: "connection",
						status: "error",
						updateStatus: true,
					});
				});
		} catch {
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
				setErrorKey(stage);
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
				previous === "starting" || previous === "connecting" || previous === "live"
					? "stopped"
					: previous,
			);
			return;
		}
		setStatus("stopping");
		closeLiveSession(live, {
			beacon: true,
			errorKey: null,
			status: "stopped",
			updateStatus: true,
		});
	}, [closeLiveSession]);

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
		const onPageHide = (): void => {
			const live = liveRef.current;
			if (live === null) return;
			closeLiveSession(live, {
				beacon: true,
				errorKey: null,
				status: "stopped",
				updateStatus: false,
			});
		};
		window.addEventListener("pagehide", onPageHide);
		return () => {
			mountedRef.current = false;
			generationRef.current += 1;
			window.removeEventListener("pagehide", onPageHide);
			const live = liveRef.current;
			if (live !== null) {
				closeLiveSession(live, {
					beacon: true,
					errorKey: null,
					status: "stopped",
					updateStatus: false,
				});
			}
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
		canvasRef,
		captions,
		errorKey,
		pendingApproval,
		privacyBlocked,
		resolveApproval,
		start,
		status,
		stop,
	};
}
