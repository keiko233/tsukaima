import type { WebSocket as BunWebSocket, WebSocketOptions } from "bun";
import type { OneBotTransportEvents, OneBotTransportFactory } from "./types.ts";

export const headersFor = (accessToken: string | undefined): Record<string, string> => {
	return accessToken === undefined ? {} : { Authorization: `Bearer ${accessToken}` };
};

export const isWebSocketUrl = (value: string): boolean =>
	value.startsWith("ws://") || value.startsWith("wss://");

export const defaultTransportFactory: OneBotTransportFactory = (url, headers) => {
	const options: WebSocketOptions = { headers };
	const socket: BunWebSocket = new WebSocket(url, options);
	const listeners: Partial<Record<keyof OneBotTransportEvents, unknown>> = {};
	const emit = (name: keyof OneBotTransportEvents, value?: unknown) => {
		const listener = listeners[name];
		if (typeof listener === "function") (listener as (value?: unknown) => void)(value);
	};
	socket.addEventListener("open", () => emit("open"));
	socket.addEventListener("message", (event) => emit("message", String(event.data)));
	socket.addEventListener("close", () => emit("close"));
	socket.addEventListener("error", (event) => emit("error", event));
	return {
		close: () => socket.close(),
		on: (name, listener) => {
			listeners[name] = listener;
		},
		send: (data) => socket.send(data),
	};
};
