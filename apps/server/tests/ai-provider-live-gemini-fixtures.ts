import { expect } from "bun:test";
import type { PluginLiveCreateInteractionRequest, PluginLiveServerSocketData } from "@tsukaima/sdk";
import {
	GeminiLiveInteractionError,
	type GeminiLiveFetch,
	type GeminiLiveWebSocketFactory,
	type GeminiLiveWebSocketLike,
} from "../src/services/ai-provider-live-gemini.ts";

export const API_KEY = "synthetic-gemini-live-key";
export const NOW = Date.parse("2026-12-18T00:00:00.000Z");
export const HEX_TOKEN = "0123456789abcdef".repeat(4);
export const OTHER_HEX_TOKEN = "fedcba9876543210".repeat(4);

export interface CapturedRequest {
	readonly url: string;
	readonly method: string;
	readonly headers: Record<string, string>;
	readonly body: unknown;
	readonly hasBody: boolean;
}

export function createFetch(respond: (request: CapturedRequest) => Response | Promise<Response>) {
	const requests: CapturedRequest[] = [];
	const fetchImpl: GeminiLiveFetch = async (url, init) => {
		const bodyText = typeof init?.body === "string" ? init.body : undefined;
		const request: CapturedRequest = {
			url,
			method: init?.method ?? "GET",
			headers: Object.fromEntries(new Headers(init?.headers).entries()),
			body: bodyText === undefined ? undefined : JSON.parse(bodyText),
			hasBody: bodyText !== undefined,
		};
		requests.push(request);
		return await respond(request);
	};
	return { fetchImpl, requests };
}

export function jsonResponse(payload: unknown, status = 200): Response {
	return new Response(JSON.stringify(payload), {
		headers: { "content-type": "application/json" },
		status,
	});
}

export class FakeSocket implements GeminiLiveWebSocketLike {
	readonly #listeners = new Map<string, ((event: unknown) => void)[]>();
	readonly sent: PluginLiveServerSocketData[] = [];
	readonly closes: { code: number | undefined; reason: string | undefined }[] = [];
	closeError: Error | undefined;
	sendError: Error | undefined;
	constructor(
		readonly url: string,
		readonly headers: Readonly<Record<string, string>>,
	) {}
	addEventListener(type: string, listener: (event: unknown) => void): void {
		const listeners = this.#listeners.get(type) ?? [];
		listeners.push(listener);
		this.#listeners.set(type, listeners);
	}
	close(code?: number, reason?: string): void {
		if (this.closeError !== undefined) throw this.closeError;
		this.closes.push({ code, reason });
	}
	send(data: PluginLiveServerSocketData): void {
		if (this.sendError !== undefined) throw this.sendError;
		this.sent.push(data);
	}
	emit(type: string, event?: unknown): void {
		for (const listener of this.#listeners.get(type) ?? []) listener(event);
	}
}

export function socketFactory() {
	const sockets: FakeSocket[] = [];
	const factory: GeminiLiveWebSocketFactory = (url, headers) => {
		const socket = new FakeSocket(url, { ...headers });
		sockets.push(socket);
		return socket;
	};
	return { factory, sockets };
}

export async function waitFor(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
	throw new Error("Timed out waiting for condition");
}

export async function captureError(
	run: () => Promise<unknown>,
): Promise<GeminiLiveInteractionError> {
	try {
		await run();
	} catch (error) {
		if (error instanceof GeminiLiveInteractionError) return error;
		throw error;
	}
	throw new Error("Expected GeminiLiveInteractionError");
}

export function captureThrow(run: () => unknown): unknown {
	try {
		run();
	} catch (error) {
		return error;
	}
	throw new Error("Expected throw");
}

export function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error("Expected rejection");
		},
		(error: unknown) => error,
	);
}

export function expectNoKey(...values: readonly unknown[]): void {
	for (const value of values) {
		const serialized =
			value instanceof Error
				? `${value.name}\n${value.message}\n${value.stack ?? ""}\n${JSON.stringify(value)}`
				: typeof value === "string"
					? value
					: JSON.stringify(value);
		expect(serialized).not.toContain(API_KEY);
	}
}

export function createRequest(
	overrides: Partial<PluginLiveCreateInteractionRequest> = {},
): PluginLiveCreateInteractionRequest {
	return {
		actionReliabilityMode: "auto",
		languageCode: "en-US",
		systemInstruction: "synthetic test system instruction",
		transport: "webrtc",
		...overrides,
	};
}
