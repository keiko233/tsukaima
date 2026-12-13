import { Elysia } from "elysia";
import type { AuthService } from "../services/auth.ts";
import type {
	ActivePluginWsHandle,
	PluginIngressService,
	PreparedPluginWsUpgrade,
} from "../services/plugin-ingress.ts";

interface ServerWithRequestIp {
	readonly requestIP?: (request: Request) => { readonly address: string } | null;
}

function resolveSocketIp(server: unknown, request: Request): string | undefined {
	return (server as ServerWithRequestIp | null)?.requestIP?.(request)?.address;
}

function normalizeWsMessagePayload(raw: unknown): string | Uint8Array {
	if (typeof raw === "string" || raw instanceof Uint8Array) {
		return raw;
	}
	if (raw instanceof ArrayBuffer) {
		return new Uint8Array(raw);
	}
	if (ArrayBuffer.isView(raw)) {
		return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
	}
	return JSON.stringify(raw);
}

function payloadByteLength(payload: string | Uint8Array): number {
	return typeof payload === "string" ? Buffer.byteLength(payload, "utf8") : payload.byteLength;
}

export function createPluginIngressPlugin(deps: {
	readonly auth: AuthService;
	readonly ingress: PluginIngressService;
}) {
	const approvedUpgrades = new WeakMap<Request, PreparedPluginWsUpgrade>();
	const activeHandles = new WeakMap<object, ActivePluginWsHandle>();

	const handleHttpRoute = async ({
		params,
		request,
		server,
	}: {
		readonly params: { readonly "*"?: string; readonly pluginId: string };
		readonly request: Request;
		readonly server: unknown;
	}) => {
		const clientIp = resolveSocketIp(server, request);
		return await deps.ingress.handleHttp({
			auth: deps.auth,
			...(clientIp === undefined ? {} : { clientIp }),
			pluginId: params.pluginId,
			request,
			subpathRaw: params["*"],
		});
	};

	const wsHook = {
		beforeHandle: async ({
			params,
			request,
			server,
			set,
		}: {
			readonly params: { readonly "*"?: string; readonly pluginId: string };
			readonly request: Request;
			readonly server: unknown;
			readonly set: { status?: number | string };
		}) => {
			const clientIp = resolveSocketIp(server, request);
			const prepared = await deps.ingress.prepareWebSocketUpgrade({
				auth: deps.auth,
				...(clientIp === undefined ? {} : { clientIp }),
				pluginId: params.pluginId,
				request,
				subpathRaw: params["*"],
			});
			if (!prepared.ok) {
				set.status = prepared.response.status;
				return prepared.response;
			}
			approvedUpgrades.set(request, prepared.upgrade);
			return undefined;
		},
		close: (ws: { readonly data: { readonly request: Request }; readonly raw: object }) => {
			const handle = activeHandles.get(ws.raw);
			if (handle !== undefined) {
				activeHandles.delete(ws.raw);
				deps.ingress.detachWebSocket(handle, 1000, "closed");
			}
			approvedUpgrades.delete(ws.data.request);
		},
		message: (
			ws: {
				readonly close: (code?: number, reason?: string) => void;
				readonly raw: object;
			},
			rawMessage: unknown,
		) => {
			const handle = activeHandles.get(ws.raw);
			if (handle === undefined) return;
			const maxBytes = handle.route.options.maxPayloadBytes ?? 16 * 1024 * 1024;
			const normalized = normalizeWsMessagePayload(rawMessage);
			if (payloadByteLength(normalized) > maxBytes) {
				ws.close(1009, "payload_too_large");
				return;
			}
			deps.ingress.dispatchWebSocketMessage(handle, normalized);
		},
		open: (ws: {
			readonly close: (code?: number, reason?: string) => void;
			readonly data: { readonly request: Request };
			readonly raw: object;
			readonly send: (data: string | Uint8Array) => unknown;
		}) => {
			const upgrade = approvedUpgrades.get(ws.data.request);
			if (upgrade === undefined) {
				ws.close(1008, "unauthorized");
				return;
			}
			const handle = deps.ingress.attachWebSocket(upgrade, {
				close: (code, reason) => ws.close(code, reason),
				send: (data) => {
					const rawSender = ws.raw as {
						readonly send?: (payload: string | Uint8Array) => unknown;
					};
					if (data instanceof Uint8Array && typeof rawSender.send === "function") {
						rawSender.send(data);
						return;
					}
					ws.send(data);
				},
			});
			activeHandles.set(ws.raw, handle);
		},
	};

	return new Elysia({ name: "tsukaima-plugin-ingress" })
		.all("/api/plugins/:pluginId", handleHttpRoute, { parse: "none" })
		.get("/api/plugins/:pluginId", handleHttpRoute, { parse: "none" })
		.all("/api/plugins/:pluginId/*", handleHttpRoute, { parse: "none" })
		.get("/api/plugins/:pluginId/*", handleHttpRoute, { parse: "none" })
		.ws("/ws/plugins/:pluginId", wsHook as never)
		.ws("/ws/plugins/:pluginId/*", wsHook as never);
}
