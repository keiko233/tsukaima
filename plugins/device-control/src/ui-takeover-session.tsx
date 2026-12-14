"use client";

import {
	decodeDeviceConsoleBinaryFrame,
	type DeviceActionStep,
	type DeviceConsoleServerMessage,
	type DevicePreviewFrameMeta,
	type DevicePreviewFrameResponse,
} from "@tsukaima/contracts";
import { usePluginI18n, usePluginRpc, usePluginToast } from "@tsukaima/sdk/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	DEVICE_CONSOLE_WS_INGRESS_SUBPATH,
	DEVICE_CONTROL_PLUGIN_ID,
	DEVICE_PREVIEW_ACT_RPC,
	DEVICE_PREVIEW_FRAME_RPC,
	DEVICE_PREVIEW_TAKEOVER_RPC,
} from "./manifest.ts";

const TAKEOVER_LEASE_MS = 15_000;
const TAKEOVER_HEARTBEAT_MS = 5_000;
const ERROR_TOAST_COOLDOWN_MS = 4_000;

export type ConsoleStreamFps = 1 | 2 | 5 | 10 | 15;

export function clampNorm(value: number): number {
	return Math.min(1_000, Math.max(0, Math.round(value)));
}

export function computeNormalizedPoint(
	clientX: number,
	clientY: number,
	rect: DOMRect,
): { readonly x: number; readonly y: number } {
	const width = Math.max(1, rect.width);
	const height = Math.max(1, rect.height);
	return {
		x: clampNorm(((clientX - rect.left) / width) * 1_000),
		y: clampNorm(((clientY - rect.top) / height) * 1_000),
	};
}

export function buildConsoleWsUrl(): string | null {
	if (typeof window === "undefined") return null;
	const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
	return `${proto}//${window.location.host}/ws/plugins/${DEVICE_CONTROL_PLUGIN_ID}${DEVICE_CONSOLE_WS_INGRESS_SUBPATH}`;
}

function buildSubscriptionKey(targetId: string, fps: number, somOverlay: boolean): string {
	return `${targetId}|${fps}|${somOverlay ? 1 : 0}`;
}

export interface TakeoverConsoleSession {
	readonly acting: boolean;
	readonly dispatchSteps: (steps: readonly DeviceActionStep[], settleMs?: number) => Promise<void>;
	readonly frameSrc: string | null;
	readonly meta: DevicePreviewFrameMeta | null;
	readonly transportMode: "ws" | "rpc";
	readonly triggerManualRefresh: () => void;
}

export function useTakeoverConsoleSession(options: {
	readonly fps: ConsoleStreamFps;
	readonly interactive: boolean;
	readonly somOverlay: boolean;
	readonly targetId: string;
}): TakeoverConsoleSession {
	const { fps, interactive, somOverlay, targetId } = options;
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();

	const [transportMode, setTransportMode] = useState<"ws" | "rpc">("ws");
	const [frameSrc, setFrameSrc] = useState<string | null>(null);
	const [meta, setMeta] = useState<DevicePreviewFrameMeta | null>(null);
	const [acting, setActing] = useState(false);

	const wsRef = useRef<WebSocket | null>(null);
	const objectUrlRef = useRef<string | null>(null);
	const appliedSubKeyRef = useRef<string | null>(null);
	const appliedInteractiveRef = useRef<boolean | null>(null);
	const lastErrorToastRef = useRef<{ atMs: number; message: string }>({ atMs: 0, message: "" });
	const latestRef = useRef({ fps, interactive, rpc, somOverlay, t, targetId, toast });
	latestRef.current = { fps, interactive, rpc, somOverlay, t, targetId, toast };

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
		if (prev !== null && prev.startsWith("blob:")) {
			URL.revokeObjectURL(prev);
		}
	}, []);

	const fetchRpcFrame = useCallback(
		async (fresh = false) => {
			const cur = latestRef.current;
			try {
				const res = await cur.rpc.call<DevicePreviewFrameResponse>(DEVICE_PREVIEW_FRAME_RPC, {
					bakeSom: false,
					fresh,
					includeUiTree: cur.somOverlay,
					maxWidth: 1_280,
					som: cur.somOverlay,
					targetId: cur.targetId,
				});
				if (res !== null && typeof res === "object") {
					setMeta(res);
					if (res.base64Data) {
						updateObjectUrl(`data:${res.mimeType};base64,${res.base64Data}`, false);
					}
				}
			} catch {}
		},
		[updateObjectUrl],
	);

	// WebSocket lifecycle depends strictly on targetId; callbacks and stream options are read via refs.
	useEffect(() => {
		appliedSubKeyRef.current = null;
		appliedInteractiveRef.current = null;
		const wsUrl = buildConsoleWsUrl();
		if (wsUrl === null || typeof WebSocket === "undefined") {
			setTransportMode("rpc");
			return;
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
			appliedSubKeyRef.current = buildSubscriptionKey(targetId, cur.fps, cur.somOverlay);
			appliedInteractiveRef.current = cur.interactive;
			setTransportMode("ws");
			ws.send(
				JSON.stringify({
					bakeSom: false,
					fps: cur.fps,
					maxWidth: 1_280,
					som: cur.somOverlay,
					targetId,
					type: "console.subscribe",
				}),
			);
			ws.send(
				JSON.stringify({
					active: cur.interactive,
					leaseMs: TAKEOVER_LEASE_MS,
					type: "console.takeover",
				}),
			);
		});

		ws.addEventListener("message", (event) => {
			if (closedByCleanup) return;
			if (event.data instanceof ArrayBuffer) {
				const decoded = decodeDeviceConsoleBinaryFrame(event.data);
				if (decoded !== null) {
					setMeta(decoded.meta);
					const copy = new Uint8Array(decoded.imageBytes);
					const blob = new Blob([copy], { type: decoded.meta.mimeType });
					updateObjectUrl(URL.createObjectURL(blob), true);
				}
				return;
			}
			if (typeof event.data === "string") {
				try {
					const msg = JSON.parse(event.data) as DeviceConsoleServerMessage;
					if (msg.type === "console.meta") {
						setMeta(msg.meta);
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
			}
		});

		ws.addEventListener("error", () => {
			if (!closedByCleanup) setTransportMode("rpc");
		});
		ws.addEventListener("close", () => {
			appliedSubKeyRef.current = null;
			appliedInteractiveRef.current = null;
			if (!closedByCleanup) setTransportMode("rpc");
		});

		return () => {
			closedByCleanup = true;
			if (wsRef.current === ws) wsRef.current = null;
			appliedSubKeyRef.current = null;
			appliedInteractiveRef.current = null;
			if (ws.readyState === WebSocket.OPEN) {
				try {
					ws.send(JSON.stringify({ active: false, leaseMs: 1_000, type: "console.takeover" }));
					ws.close(1000, "modal_closed");
				} catch {}
			}
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [targetId]);

	useEffect(() => {
		const ws = wsRef.current;
		const nextSubKey = buildSubscriptionKey(targetId, fps, somOverlay);
		if (ws !== null && ws.readyState === WebSocket.OPEN) {
			if (appliedSubKeyRef.current !== nextSubKey) {
				appliedSubKeyRef.current = nextSubKey;
				ws.send(
					JSON.stringify({
						bakeSom: false,
						fps,
						maxWidth: 1_280,
						som: somOverlay,
						targetId,
						type: "console.subscribe",
					}),
				);
			}
		} else if (transportMode === "rpc") {
			void fetchRpcFrame(true);
		}
	}, [fetchRpcFrame, fps, somOverlay, targetId, transportMode]);

	useEffect(() => {
		if (transportMode !== "rpc") return;
		void fetchRpcFrame(false);
		const intervalMs = Math.max(100, Math.round(1_000 / fps));
		const timer = setInterval(() => {
			void fetchRpcFrame(false);
		}, intervalMs);
		return () => clearInterval(timer);
	}, [fetchRpcFrame, fps, somOverlay, targetId, transportMode]);

	useEffect(() => {
		const pushLease = (active: boolean, isHeartbeat: boolean) => {
			const ws = wsRef.current;
			if (ws !== null && ws.readyState === WebSocket.OPEN) {
				if (!isHeartbeat && appliedInteractiveRef.current === active) return;
				appliedInteractiveRef.current = active;
				ws.send(
					JSON.stringify({
						active,
						leaseMs: TAKEOVER_LEASE_MS,
						type: "console.takeover",
					}),
				);
				return;
			}
			if (ws !== null && ws.readyState === WebSocket.CONNECTING) {
				return;
			}
			void latestRef.current.rpc
				.call(DEVICE_PREVIEW_TAKEOVER_RPC, {
					active,
					leaseMs: TAKEOVER_LEASE_MS,
					targetId,
				})
				.catch(() => undefined);
		};
		pushLease(interactive, false);
		if (!interactive) return;
		const timer = setInterval(() => pushLease(true, true), TAKEOVER_HEARTBEAT_MS);
		return () => clearInterval(timer);
	}, [interactive, targetId, transportMode]);

	useEffect(() => {
		return () => {
			const prev = objectUrlRef.current;
			if (prev !== null && prev.startsWith("blob:")) {
				URL.revokeObjectURL(prev);
			}
		};
	}, []);

	const dispatchSteps = useCallback(
		async (steps: readonly DeviceActionStep[], settleMs = 110) => {
			const cur = latestRef.current;
			if (!cur.interactive || steps.length === 0) return;
			const ws = wsRef.current;
			if (ws !== null && ws.readyState === WebSocket.OPEN) {
				ws.send(
					JSON.stringify({
						requestId: `act_${Date.now().toString(36)}`,
						settleMs,
						steps,
						type: "console.act",
					}),
				);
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
					maxWidth: 1_280,
					refreshAfter: true,
					settleMs,
					som: cur.somOverlay,
					steps,
					takeoverLeaseMs: TAKEOVER_LEASE_MS,
					targetId: cur.targetId,
				});
				if (res && !res.ok && res.error) {
					notifyThrottledError(res.error);
				} else if (res?.frame?.base64Data) {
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
		const ws = wsRef.current;
		const cur = latestRef.current;
		if (ws !== null && ws.readyState === WebSocket.OPEN) {
			ws.send(
				JSON.stringify({
					bakeSom: false,
					fresh: true,
					includeUiTree: cur.somOverlay,
					som: cur.somOverlay,
					type: "console.refresh",
				}),
			);
		} else {
			void fetchRpcFrame(true);
		}
	}, [fetchRpcFrame]);

	return {
		acting,
		dispatchSteps,
		frameSrc,
		meta,
		transportMode,
		triggerManualRefresh,
	};
}
