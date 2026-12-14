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
			try {
				const res = await rpc.call<DevicePreviewFrameResponse>(DEVICE_PREVIEW_FRAME_RPC, {
					bakeSom: false,
					fresh,
					includeUiTree: somOverlay,
					maxWidth: 1_280,
					som: somOverlay,
					targetId,
				});
				if (res !== null && typeof res === "object") {
					setMeta(res);
					if (res.base64Data) {
						updateObjectUrl(`data:${res.mimeType};base64,${res.base64Data}`, false);
					}
				}
			} catch {}
		},
		[rpc, somOverlay, targetId, updateObjectUrl],
	);

	useEffect(() => {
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
			if (closedByCleanup) return;
			setTransportMode("ws");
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
			ws.send(
				JSON.stringify({
					active: interactive,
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
						toast.error(t.t("action_failed"), msg.error);
					}
				} catch {}
			}
		});

		ws.addEventListener("error", () => {
			if (!closedByCleanup) setTransportMode("rpc");
		});
		ws.addEventListener("close", () => {
			if (!closedByCleanup) setTransportMode("rpc");
		});

		return () => {
			closedByCleanup = true;
			wsRef.current = null;
			try {
				if (ws.readyState === WebSocket.OPEN) {
					ws.send(JSON.stringify({ active: false, leaseMs: 1_000, type: "console.takeover" }));
				}
				ws.close(1000, "modal_closed");
			} catch {}
		};
	}, [targetId, toast, t, updateObjectUrl]);

	useEffect(() => {
		const ws = wsRef.current;
		if (ws !== null && ws.readyState === WebSocket.OPEN) {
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
	}, [fetchRpcFrame, fps, transportMode]);

	useEffect(() => {
		const pushLease = (active: boolean) => {
			const ws = wsRef.current;
			if (ws !== null && ws.readyState === WebSocket.OPEN) {
				ws.send(
					JSON.stringify({
						active,
						leaseMs: TAKEOVER_LEASE_MS,
						type: "console.takeover",
					}),
				);
			} else {
				void rpc
					.call(DEVICE_PREVIEW_TAKEOVER_RPC, {
						active,
						leaseMs: TAKEOVER_LEASE_MS,
						targetId,
					})
					.catch(() => undefined);
			}
		};
		pushLease(interactive);
		if (!interactive) return;
		const timer = setInterval(() => pushLease(true), TAKEOVER_HEARTBEAT_MS);
		return () => clearInterval(timer);
	}, [interactive, rpc, targetId]);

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
			if (!interactive || steps.length === 0) return;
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
				const res = await rpc.call<{
					readonly error?: string;
					readonly frame?: DevicePreviewFrameResponse;
					readonly ok: boolean;
				}>(DEVICE_PREVIEW_ACT_RPC, {
					bakeSom: false,
					maxWidth: 1_280,
					refreshAfter: true,
					settleMs,
					som: somOverlay,
					steps,
					takeoverLeaseMs: TAKEOVER_LEASE_MS,
					targetId,
				});
				if (res && !res.ok && res.error) {
					toast.error(t.t("action_failed"), res.error);
				} else if (res?.frame?.base64Data) {
					setMeta(res.frame);
					updateObjectUrl(`data:${res.frame.mimeType};base64,${res.frame.base64Data}`, false);
				}
			} catch (error) {
				toast.error(t.t("action_failed"), error instanceof Error ? error.message : String(error));
			} finally {
				setActing(false);
			}
		},
		[interactive, rpc, somOverlay, t, targetId, toast, updateObjectUrl],
	);

	const triggerManualRefresh = useCallback(() => {
		const ws = wsRef.current;
		if (ws !== null && ws.readyState === WebSocket.OPEN) {
			ws.send(
				JSON.stringify({
					bakeSom: false,
					fresh: true,
					includeUiTree: somOverlay,
					som: somOverlay,
					type: "console.refresh",
				}),
			);
		} else {
			void fetchRpcFrame(true);
		}
	}, [fetchRpcFrame, somOverlay]);

	return {
		acting,
		dispatchSteps,
		frameSrc,
		meta,
		transportMode,
		triggerManualRefresh,
	};
}
