import { Elysia } from "elysia";
import { z } from "zod";
import { REALTIME_HEARTBEAT_INTERVAL_MS } from "../services/realtime/realtime-liveness.ts";
import type {
	RealtimeClientControlMessage,
	RealtimeControlSocket,
	RealtimeRoutesPort,
} from "../services/realtime/realtime-runtime-port.ts";
import {
	REALTIME_CONTROL_WS_PATH,
	REALTIME_SESSION_ID_PATTERN,
} from "../services/realtime/realtime-session-core.ts";

export const REALTIME_BEACON_STOP_PATH = "/api/realtime/beacon-stop";

const MAX_CONTROL_MESSAGE_BYTES = 2 * 1024 * 1024;
const MAX_AUDIO_CHARS = 512 * 1024;
const MAX_VIDEO_CHARS = MAX_CONTROL_MESSAGE_BYTES;
const MAX_BEACON_BYTES = 4 * 1024;
const TEARDOWN_TOKEN_PATTERN = /^[0-9a-f]{64}$/u;
const TEXT_DECODER = new TextDecoder();

const beaconStopPayloadSchema = z
	.object({
		realtimeSessionId: z.string().regex(REALTIME_SESSION_ID_PATTERN),
		teardownToken: z.string().regex(TEARDOWN_TOKEN_PATTERN),
	})
	.strict();

export interface RealtimeRouteAuthPort {
	getSession(headers: Headers): Promise<{ readonly username: string } | undefined>;
	isTrustedOrigin(originHeader: string | null): boolean;
}

export interface RealtimeRoutesPluginOptions {
	readonly auth: RealtimeRouteAuthPort;
	readonly realtime: RealtimeRoutesPort | undefined;
}

interface ApprovedWsUpgrade {
	readonly realtimeSessionId: string;
}

interface ActiveWsSocket {
	readonly realtimeSessionId: string;
	readonly socket: RealtimeControlSocket;
	readonly timer: ReturnType<typeof setInterval>;
}

interface WsLike {
	readonly close: (code?: number, reason?: string) => void;
	readonly data: { readonly request: Request };
	readonly raw: object;
	readonly send: (data: string) => unknown;
}

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		headers: {
			"cache-control": "no-store",
			"content-type": "application/json; charset=utf-8",
		},
		status,
	});
}

function isCrossSite(headers: Headers): boolean {
	return headers.get("sec-fetch-site")?.trim().toLowerCase() === "cross-site";
}

function trustedBrowserRequest(headers: Headers, auth: RealtimeRouteAuthPort): boolean {
	if (isCrossSite(headers)) return false;
	return auth.isTrustedOrigin(headers.get("origin"));
}

function decodeWsMessage(
	raw: unknown,
): { readonly byteLength: number; readonly value: unknown } | undefined {
	let text: string;
	if (typeof raw === "string") {
		text = raw;
	} else if (raw instanceof ArrayBuffer) {
		text = TEXT_DECODER.decode(new Uint8Array(raw));
	} else if (ArrayBuffer.isView(raw)) {
		text = TEXT_DECODER.decode(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
	} else if (typeof raw === "object" && raw !== null) {
		try {
			text = JSON.stringify(raw);
		} catch {
			return undefined;
		}
		return { byteLength: Buffer.byteLength(text, "utf8"), value: raw };
	} else {
		return undefined;
	}
	const byteLength = Buffer.byteLength(text, "utf8");
	try {
		return { byteLength, value: JSON.parse(text) };
	} catch {
		return undefined;
	}
}

function parseClientControlMessage(value: unknown): RealtimeClientControlMessage | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (record.type === "ping") return { type: "ping" };
	if (record.type === "pong") return { type: "pong" };
	if (
		record.type === "audio" &&
		typeof record.data === "string" &&
		record.data.length > 0 &&
		record.data.length <= MAX_AUDIO_CHARS
	) {
		return { data: record.data, type: "audio" };
	}
	if (
		record.type === "video" &&
		typeof record.data === "string" &&
		record.data.length > 0 &&
		record.data.length <= MAX_VIDEO_CHARS
	) {
		return {
			...(typeof record.mimeType === "string" ? { mimeType: record.mimeType.slice(0, 64) } : {}),
			data: record.data,
			type: "video",
		};
	}
	return undefined;
}

async function readBoundedBeaconBody(
	request: Request,
): Promise<
	{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly status: 400 | 413 }
> {
	const declared = request.headers.get("content-length");
	if (declared !== null) {
		const parsed = Number(declared);
		if (Number.isFinite(parsed) && parsed > MAX_BEACON_BYTES) {
			return { ok: false, status: 413 };
		}
	}
	if (request.body === null) return { ok: true, text: "" };
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			totalBytes += chunk.value.byteLength;
			if (totalBytes > MAX_BEACON_BYTES) {
				await reader.cancel();
				return { ok: false, status: 413 };
			}
			chunks.push(chunk.value);
		}
	} catch {
		return { ok: false, status: 400 };
	}
	const bytes = Buffer.concat(chunks);
	return { ok: true, text: TEXT_DECODER.decode(bytes) };
}

export function createRealtimeRoutesPlugin(options: RealtimeRoutesPluginOptions) {
	const approvedUpgrades = new WeakMap<Request, ApprovedWsUpgrade>();
	const activeSockets = new WeakMap<object, ActiveWsSocket>();

	const wsHook = {
		beforeHandle: async ({
			request,
			set,
		}: {
			readonly request: Request;
			readonly set: { status?: number | string };
		}) => {
			if (!trustedBrowserRequest(request.headers, options.auth)) {
				set.status = 403;
				return jsonResponse(403, { error: "forbidden" });
			}
			const session = await options.auth.getSession(request.headers);
			if (session === undefined) {
				set.status = 401;
				return jsonResponse(401, { error: "authentication_required" });
			}
			const port = options.realtime;
			if (port === undefined) {
				set.status = 503;
				return jsonResponse(503, { error: "realtime_unavailable" });
			}
			const realtimeSessionId = new URL(request.url).searchParams.get("realtimeSessionId");
			if (realtimeSessionId === null || !REALTIME_SESSION_ID_PATTERN.test(realtimeSessionId)) {
				set.status = 400;
				return jsonResponse(400, { error: "invalid_session_id" });
			}
			if (port.status(realtimeSessionId) === null) {
				set.status = 404;
				return jsonResponse(404, { error: "session_not_found" });
			}
			approvedUpgrades.set(request, { realtimeSessionId });
			return undefined;
		},
		open: (ws: WsLike) => {
			const approved = approvedUpgrades.get(ws.data.request);
			approvedUpgrades.delete(ws.data.request);
			const port = options.realtime;
			if (approved === undefined || port === undefined) {
				ws.close(1008, "unauthorized");
				return;
			}
			const summary = port.status(approved.realtimeSessionId);
			if (summary === null) {
				ws.close(1008, "session_not_found");
				return;
			}
			const socket: RealtimeControlSocket = {
				close: (code, reason) => ws.close(code, reason),
				send: (event) => {
					ws.send(JSON.stringify(event));
				},
			};
			if (!port.subscribeControlSocket(approved.realtimeSessionId, socket)) {
				ws.close(1008, "session_not_found");
				return;
			}
			socket.send({
				heartbeatIntervalMs: REALTIME_HEARTBEAT_INTERVAL_MS,
				realtimeSessionId: approved.realtimeSessionId,
				transport: summary.transport,
				type: "realtime.ready",
			});
			const timer = setInterval(() => {
				try {
					socket.send({ type: "realtime.ping" });
				} catch {
					clearInterval(timer);
				}
			}, REALTIME_HEARTBEAT_INTERVAL_MS);
			timer.unref?.();
			activeSockets.set(ws.raw, {
				realtimeSessionId: approved.realtimeSessionId,
				socket,
				timer,
			});
		},
		message: (ws: WsLike, rawMessage: unknown) => {
			const active = activeSockets.get(ws.raw);
			const port = options.realtime;
			if (active === undefined || port === undefined) return;
			const decoded = decodeWsMessage(rawMessage);
			if (decoded === undefined) {
				ws.close(1003, "invalid_message");
				return;
			}
			if (decoded.byteLength > MAX_CONTROL_MESSAGE_BYTES) {
				ws.close(1009, "payload_too_large");
				return;
			}
			const message = parseClientControlMessage(decoded.value);
			if (message === undefined) {
				ws.close(1003, "invalid_message");
				return;
			}
			if (!port.heartbeat(active.realtimeSessionId)) {
				ws.close(1008, "session_not_found");
				return;
			}
			if (message.type === "ping") {
				active.socket.send({ type: "realtime.pong" });
				return;
			}
			if (message.type === "pong") return;
			void Promise.resolve(port.receiveControlMessage(active.realtimeSessionId, message)).catch(
				() => {
					try {
						ws.close(1011, "control_message_failed");
					} catch {}
				},
			);
		},
		close: (ws: { readonly data: { readonly request: Request }; readonly raw: object }) => {
			approvedUpgrades.delete(ws.data.request);
			const active = activeSockets.get(ws.raw);
			if (active === undefined) return;
			activeSockets.delete(ws.raw);
			clearInterval(active.timer);
			void Promise.resolve(options.realtime?.detachControlSocket(active.realtimeSessionId)).catch(
				() => {},
			);
		},
	};

	return new Elysia({ name: "tsukaima-realtime-routes" })
		.ws(REALTIME_CONTROL_WS_PATH, wsHook as never)
		.post(
			REALTIME_BEACON_STOP_PATH,
			async ({ request }: { readonly request: Request }) => {
				if (!trustedBrowserRequest(request.headers, options.auth)) {
					return jsonResponse(403, { error: "forbidden" });
				}
				const port = options.realtime;
				if (port === undefined) {
					return jsonResponse(503, { error: "realtime_unavailable" });
				}
				const body = await readBoundedBeaconBody(request);
				if (!body.ok) {
					return jsonResponse(body.status, {
						error: body.status === 413 ? "payload_too_large" : "invalid_request",
					});
				}
				let parsed: unknown;
				try {
					parsed = JSON.parse(body.text);
				} catch {
					return jsonResponse(400, { error: "invalid_request" });
				}
				const payload = beaconStopPayloadSchema.safeParse(parsed);
				if (!payload.success) {
					return jsonResponse(400, { error: "invalid_request" });
				}
				const result = await port.teardownByToken(
					payload.data.realtimeSessionId,
					payload.data.teardownToken,
				);
				if (!result.stopped) {
					return jsonResponse(403, { error: "forbidden" });
				}
				return jsonResponse(200, { stopped: true });
			},
			{ parse: "none" },
		);
}
