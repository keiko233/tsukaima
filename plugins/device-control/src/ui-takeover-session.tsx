"use client";

import {
	decodeDeviceConsoleBinaryFrame,
	decodeTskbFrame,
	DeviceBinaryFrameKind,
	isTskbFrame,
	type DeviceActionStep,
	type DeviceConsoleServerMessage,
	type DevicePreviewFrameMeta,
	type DevicePreviewFrameResponse,
	type DeviceStreamCodec,
} from "@tsukaima/contracts";
import { usePluginI18n, usePluginRpc, usePluginToast } from "@tsukaima/sdk/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	DEVICE_PREVIEW_ACT_RPC,
	DEVICE_PREVIEW_FRAME_RPC,
	DEVICE_PREVIEW_TAKEOVER_RPC,
} from "./manifest.ts";
import {
	buildConsoleWsUrl,
	buildSubscriptionKey,
	clampNorm,
	computeNormalizedPoint,
	DEFAULT_CONSOLE_MAX_WIDTH,
	sendSubscribe,
	sendWsJson,
	type ConsoleStreamFps,
	type ConsoleStreamMode,
} from "./ui-console-protocol.ts";
import {
	buildFastInputPacket,
	WebCodecsStreamPlayer,
	type FastInputDispatch,
} from "./ui-webcodecs-renderer.ts";

const TAKEOVER_LEASE_MS = 15_000;
const TAKEOVER_HEARTBEAT_MS = 5_000;
const ERROR_TOAST_COOLDOWN_MS = 4_000;

export type { ConsoleStreamFps, ConsoleStreamMode, FastInputDispatch };
export { clampNorm, computeNormalizedPoint };

export interface TakeoverConsoleSession {
	readonly acting: boolean;
	readonly canvasRef: (canvas: HTMLCanvasElement | null) => void;
	readonly dispatchFastInput: (input: FastInputDispatch) => boolean;
	readonly dispatchSteps: (steps: readonly DeviceActionStep[], settleMs?: number) => Promise<void>;
	readonly frameSrc: string | null;
	readonly latencyMs: number | null;
	readonly meta: DevicePreviewFrameMeta | null;
	readonly streamCodec: DeviceStreamCodec | null;
	readonly streamMode: ConsoleStreamMode;
	readonly transportMode: "ws" | "rpc";
	readonly triggerManualRefresh: () => void;
}

export function useTakeoverConsoleSession(options: {
	readonly fps: ConsoleStreamFps;
	readonly interactive: boolean;
	readonly maxWidth?: number;
	readonly somOverlay: boolean;
	readonly targetId: string;
	/** Pure monitoring: never touches the takeover lease, so it cannot pause AI control. */
	readonly viewOnly?: boolean;
}): TakeoverConsoleSession {
	const { fps, interactive, somOverlay, targetId } = options;
	const maxWidth = options.maxWidth ?? DEFAULT_CONSOLE_MAX_WIDTH;
	const viewOnly = options.viewOnly === true;
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();

	const [transportMode, setTransportMode] = useState<"ws" | "rpc">("ws");
	const [streamMode, setStreamMode] = useState<ConsoleStreamMode>("polling");
	const [streamCodec, setStreamCodec] = useState<DeviceStreamCodec | null>(null);
	const [frameSrc, setFrameSrc] = useState<string | null>(null);
	const [latencyMs, setLatencyMs] = useState<number | null>(null);
	const [meta, setMeta] = useState<DevicePreviewFrameMeta | null>(null);
	const [acting, setActing] = useState(false);

	const wsRef = useRef<WebSocket | null>(null);
	const canvasElRef = useRef<HTMLCanvasElement | null>(null);
	const playerRef = useRef<WebCodecsStreamPlayer | null>(null);
	const streamModeRef = useRef<ConsoleStreamMode>("polling");
	const streamSlotRef = useRef(0);
	const fastInputSeqRef = useRef(0);
	const objectUrlRef = useRef<string | null>(null);
	const appliedSubKeyRef = useRef<string | null>(null);
	const appliedInteractiveRef = useRef<boolean | null>(null);
	const lastErrorToastRef = useRef<{ atMs: number; message: string }>({ atMs: 0, message: "" });
	const latestRef = useRef({ fps, interactive, maxWidth, rpc, somOverlay, t, targetId, toast });
	latestRef.current = { fps, interactive, maxWidth, rpc, somOverlay, t, targetId, toast };

	const canvasRef = useCallback((canvas: HTMLCanvasElement | null) => {
		canvasElRef.current = canvas;
		playerRef.current?.attachCanvas(canvas);
	}, []);

	const notifyThrottledError = useCallback((detail: string) => {
		const now = Date.now();
		const prev = lastErrorToastRef.current;
		if (prev.message === detail && now - prev.atMs < ERROR_TOAST_COOLDOWN_MS) return;
		lastErrorToastRef.current = { atMs: now, message: detail };
		latestRef.current.toast.error(latestRef.current.t.t("action_failed"), detail);
	}, []);

	const updateObjectUrl = useCallback((nextUrl: string, revokeOld = true) => {
		const prev = objectUrlRef.current;
		objectUrlRef.current = revokeOld ? nextUrl : null;
		setFrameSrc(nextUrl);
		if (prev !== null && prev.startsWith("blob:")) URL.revokeObjectURL(prev);
	}, []);

	const fetchRpcFrame = useCallback(
		async (fresh = false) => {
			const cur = latestRef.current;
			const startedAt = typeof performance === "undefined" ? Date.now() : performance.now();
			try {
				const res = await cur.rpc.call<DevicePreviewFrameResponse>(DEVICE_PREVIEW_FRAME_RPC, {
					bakeSom: false,
					fresh,
					includeUiTree: cur.somOverlay,
					maxWidth: cur.maxWidth,
					som: cur.somOverlay,
					targetId: cur.targetId,
				});
				const endedAt = typeof performance === "undefined" ? Date.now() : performance.now();
				if (res !== null && typeof res === "object") {
					setLatencyMs(Math.max(0, Math.round(endedAt - startedAt)));
					setMeta(res);
					if (res.base64Data) {
						updateObjectUrl(`data:${res.mimeType};base64,${res.base64Data}`, false);
					}
				}
			} catch {
				setMeta((prev) =>
					prev === null
						? null
						: { ...prev, frameUnavailableReason: cur.t.t("stage_paused") },
				);
			}
		},
		[updateObjectUrl],
	);

	// WebSocket lifecycle depends strictly on targetId; callbacks and stream options are read via refs.
	useEffect(() => {
		appliedSubKeyRef.current = null;
		appliedInteractiveRef.current = null;
		streamModeRef.current = "polling";
		streamSlotRef.current = 0;
		setStreamMode("polling");
		setStreamCodec(null);

		const player = new WebCodecsStreamPlayer({
			onRequestKeyframe: () => {
				sendWsJson(wsRef.current, { type: "console.request_keyframe" });
			},
		});
		player.attachCanvas(canvasElRef.current);
		playerRef.current = player;

		const wsUrl = buildConsoleWsUrl();
		if (wsUrl === null || typeof WebSocket === "undefined") {
			setTransportMode("rpc");
			return () => {
				player.dispose();
				if (playerRef.current === player) playerRef.current = null;
			};
		}

		let closedByCleanup = false;
		const ws = new WebSocket(wsUrl);
		ws.binaryType = "arraybuffer";
		wsRef.current = ws;

		ws.addEventListener("open", () => {
			if (closedByCleanup) {
				try {
					ws.close(1000, "modal_closed");
				} catch {}
				return;
			}
			const cur = latestRef.current;
			appliedSubKeyRef.current = buildSubscriptionKey(
				targetId,
				cur.fps,
				cur.somOverlay,
				cur.maxWidth,
			);
			appliedInteractiveRef.current = cur.interactive;
			setTransportMode("ws");
			sendSubscribe(ws, targetId, cur.fps, cur.somOverlay, cur.maxWidth);
			if (!viewOnly) {
				sendWsJson(ws, {
					active: cur.interactive,
					leaseMs: TAKEOVER_LEASE_MS,
					type: "console.takeover",
				});
			}
		});

		ws.addEventListener("message", (event) => {
			if (closedByCleanup) return;
			if (event.data instanceof ArrayBuffer) {
				if (isTskbFrame(event.data)) {
					const tskb = decodeTskbFrame(event.data);
					if (tskb?.kind === DeviceBinaryFrameKind.VIDEO_CHUNK) player.handleVideoChunk(tskb);
					else if (tskb?.kind === DeviceBinaryFrameKind.PREVIEW_IMAGE)
						void player.handlePreviewImage(tskb);
					return;
				}
				const decoded = decodeDeviceConsoleBinaryFrame(event.data);
				if (decoded !== null) {
					setMeta(decoded.meta);
					const blob = new Blob([new Uint8Array(decoded.imageBytes)], {
						type: decoded.meta.mimeType,
					});
					updateObjectUrl(URL.createObjectURL(blob), true);
				}
				return;
			}
			if (typeof event.data !== "string") return;
			try {
				const msg = JSON.parse(event.data) as DeviceConsoleServerMessage;
				if (msg.type === "console.meta") {
					setMeta(msg.meta);
				} else if (msg.type === "console.stream") {
					const nextMode: ConsoleStreamMode = msg.active ? msg.mode : "polling";
					streamModeRef.current = nextMode;
					streamSlotRef.current = msg.streamSlot ?? 0;
					setStreamMode(nextMode);
					setStreamCodec(msg.active ? (msg.codec ?? null) : null);
					if (nextMode === "polling") player.reset();
				} else if (msg.type === "console.tree") {
					setMeta((prev) =>
						prev === null
							? null
							: {
									...prev,
									uiNodeCount: msg.uiNodes.length,
									uiNodes: msg.uiNodes,
									...(msg.uiTreeSkippedReason === undefined
										? {}
										: { uiTreeSkippedReason: msg.uiTreeSkippedReason }),
								},
					);
				} else if (msg.type === "console.ack" && !msg.ok && msg.error) {
					notifyThrottledError(msg.error);
				} else if (msg.type === "console.error") {
					if (msg.code === "capture_failed") {
						setMeta((prev) =>
							prev === null ? null : { ...prev, frameUnavailableReason: msg.message },
						);
					} else {
						notifyThrottledError(msg.message);
					}
				}
			} catch {}
		});

		const fallbackToPolling = () => {
			appliedSubKeyRef.current = null;
			appliedInteractiveRef.current = null;
			streamModeRef.current = "polling";
			streamSlotRef.current = 0;
			if (!closedByCleanup) {
				setStreamMode("polling");
				setStreamCodec(null);
				setTransportMode("rpc");
			}
		};
		ws.addEventListener("error", fallbackToPolling);
		ws.addEventListener("close", fallbackToPolling);

		return () => {
			closedByCleanup = true;
			if (wsRef.current === ws) wsRef.current = null;
			appliedSubKeyRef.current = null;
			appliedInteractiveRef.current = null;
			player.dispose();
			if (playerRef.current === player) playerRef.current = null;
			if (ws.readyState === WebSocket.OPEN) {
				try {
					if (!viewOnly) {
						sendWsJson(ws, { active: false, leaseMs: 1_000, type: "console.takeover" });
					}
					ws.close(1000, "modal_closed");
				} catch {}
			}
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [targetId]);

	useEffect(() => {
		const ws = wsRef.current;
		const nextSubKey = buildSubscriptionKey(targetId, fps, somOverlay, maxWidth);
		if (ws !== null && ws.readyState === WebSocket.OPEN) {
			if (appliedSubKeyRef.current !== nextSubKey) {
				appliedSubKeyRef.current = nextSubKey;
				sendSubscribe(ws, targetId, fps, somOverlay, maxWidth);
			}
		} else if (transportMode === "rpc") {
			void fetchRpcFrame(true);
		}
	}, [fetchRpcFrame, fps, maxWidth, somOverlay, targetId, transportMode]);

	useEffect(() => {
		if (transportMode !== "rpc") return;
		void fetchRpcFrame(false);
		const timer = setInterval(
			() => void fetchRpcFrame(false),
			Math.max(100, Math.round(1_000 / fps)),
		);
		return () => clearInterval(timer);
	}, [fetchRpcFrame, fps, somOverlay, targetId, transportMode]);

	useEffect(() => {
		if (viewOnly) return;
		const pushLease = (active: boolean, isHeartbeat: boolean) => {
			const ws = wsRef.current;
			if (ws !== null && ws.readyState === WebSocket.OPEN) {
				if (!isHeartbeat && appliedInteractiveRef.current === active) return;
				appliedInteractiveRef.current = active;
				sendWsJson(ws, { active, leaseMs: TAKEOVER_LEASE_MS, type: "console.takeover" });
				return;
			}
			if (ws !== null && ws.readyState === WebSocket.CONNECTING) return;
			void latestRef.current.rpc
				.call(DEVICE_PREVIEW_TAKEOVER_RPC, { active, leaseMs: TAKEOVER_LEASE_MS, targetId })
				.catch(() => undefined);
		};
		pushLease(interactive, false);
		if (!interactive) return;
		const timer = setInterval(() => pushLease(true, true), TAKEOVER_HEARTBEAT_MS);
		return () => clearInterval(timer);
	}, [interactive, targetId, transportMode, viewOnly]);

	useEffect(() => {
		return () => {
			const prev = objectUrlRef.current;
			if (prev !== null && prev.startsWith("blob:")) URL.revokeObjectURL(prev);
		};
	}, []);

	const dispatchFastInput = useCallback((input: FastInputDispatch): boolean => {
		if (!latestRef.current.interactive || streamModeRef.current === "polling") return false;
		const ws = wsRef.current;
		if (ws === null || ws.readyState !== WebSocket.OPEN) return false;
		ws.send(
			buildFastInputPacket({
				...input,
				seq: ++fastInputSeqRef.current,
				streamSlot: streamSlotRef.current,
			}),
		);
		return true;
	}, []);

	const dispatchSteps = useCallback(
		async (steps: readonly DeviceActionStep[], settleMs = 110) => {
			const cur = latestRef.current;
			if (!cur.interactive || steps.length === 0) return;
			if (
				sendWsJson(wsRef.current, {
					requestId: `act_${Date.now().toString(36)}`,
					settleMs,
					steps,
					type: "console.act",
				})
			) {
				return;
			}
			setActing(true);
			try {
				const res = await cur.rpc.call<{
					readonly error?: string;
					readonly frame?: DevicePreviewFrameResponse;
					readonly ok: boolean;
				}>(DEVICE_PREVIEW_ACT_RPC, {
					bakeSom: false,
					maxWidth: cur.maxWidth,
					refreshAfter: true,
					settleMs,
					som: cur.somOverlay,
					steps,
					takeoverLeaseMs: TAKEOVER_LEASE_MS,
					targetId: cur.targetId,
				});
				if (res && !res.ok && res.error) notifyThrottledError(res.error);
				else if (res?.frame?.base64Data) {
					setMeta(res.frame);
					updateObjectUrl(`data:${res.frame.mimeType};base64,${res.frame.base64Data}`, false);
				}
			} catch (error) {
				notifyThrottledError(error instanceof Error ? error.message : String(error));
			} finally {
				setActing(false);
			}
		},
		[notifyThrottledError, updateObjectUrl],
	);

	const triggerManualRefresh = useCallback(() => {
		const cur = latestRef.current;
		if (
			!sendWsJson(wsRef.current, {
				bakeSom: false,
				fresh: true,
				includeUiTree: cur.somOverlay,
				som: cur.somOverlay,
				type: "console.refresh",
			})
		) {
			void fetchRpcFrame(true);
		}
	}, [fetchRpcFrame]);

	return {
		acting,
		canvasRef,
		dispatchFastInput,
		dispatchSteps,
		frameSrc,
		latencyMs,
		meta,
		streamCodec,
		streamMode,
		transportMode,
		triggerManualRefresh,
	};
}
