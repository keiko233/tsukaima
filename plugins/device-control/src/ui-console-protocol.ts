import type { FastInputDispatch } from "./ui-webcodecs-renderer.ts";
import { isWebCodecsStreamAvailable } from "./ui-webcodecs-renderer.ts";
import { DEVICE_CONSOLE_WS_INGRESS_SUBPATH, DEVICE_CONTROL_PLUGIN_ID } from "./manifest.ts";
import { getBrowserWindow } from "./ui-browser-window.ts";

export type ConsoleStreamFps = 1 | 2 | 5 | 10 | 15 | 30 | 60;
export type ConsoleStreamMode = "webcodecs" | "jpeg-stream" | "polling";
export type { FastInputDispatch };

export const DEFAULT_CONSOLE_MAX_WIDTH = 1_280;

export function clampNorm(value: number): number {
	return Math.min(1_000, Math.max(0, Math.round(value)));
}

export function computeNormalizedPoint(
	clientX: number,
	clientY: number,
	rect: {
		readonly height: number;
		readonly left: number;
		readonly top: number;
		readonly width: number;
	},
): { readonly x: number; readonly y: number } {
	const width = Math.max(1, rect.width);
	const height = Math.max(1, rect.height);
	return {
		x: clampNorm(((clientX - rect.left) / width) * 1_000),
		y: clampNorm(((clientY - rect.top) / height) * 1_000),
	};
}

export function buildConsoleWsUrl(): string | null {
	const win = getBrowserWindow();
	if (win === null) return null;
	const proto = win.location.protocol === "https:" ? "wss:" : "ws:";
	return `${proto}//${win.location.host}/ws/plugins/${DEVICE_CONTROL_PLUGIN_ID}${DEVICE_CONSOLE_WS_INGRESS_SUBPATH}`;
}

export const buildSubscriptionKey = (
	targetId: string,
	fps: number,
	som: boolean,
	maxWidth: number,
): string => `${targetId}|${fps}|${som ? 1 : 0}|${maxWidth}`;

export function sendWsJson(ws: WebSocket | null, payload: Record<string, unknown>): boolean {
	if (ws === null || ws.readyState !== WebSocket.OPEN) return false;
	ws.send(JSON.stringify(payload));
	return true;
}

export function sendSubscribe(
	ws: WebSocket,
	targetId: string,
	fps: number,
	som: boolean,
	maxWidth: number,
): void {
	sendWsJson(ws, {
		bakeSom: false,
		fps,
		maxWidth,
		preferStream: isWebCodecsStreamAvailable() ? "auto" : "jpeg",
		som,
		targetId,
		type: "console.subscribe",
	});
}
