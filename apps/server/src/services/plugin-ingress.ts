import { MACHINE_TOKEN_SECRET_PREFIX, machineTokenHasScope } from "@tsukaima/contracts";
import {
	defaultPluginIngressScope,
	LocalIngressBridge,
	normalizeIngressSubpath,
	type AuditEntry,
	type LocalRegisteredWsRoute,
	type PluginIngressAuthPolicy,
	type PluginIngressHttpMethod,
	type PluginIngressPrincipal,
	type PluginIngressRegistry,
	type PluginIngressSocket,
	type PluginIngressTokenPort,
	type PluginPermission,
} from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import type { AuthService } from "./auth.ts";

const DEFAULT_WS_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

function jsonError(
	status: number,
	code: string,
	message: string,
	extraHeaders?: Readonly<Record<string, string>>,
): Response {
	const headers = new Headers(extraHeaders);
	headers.set("cache-control", "no-store");
	headers.set("content-type", "application/json; charset=utf-8");
	return new Response(JSON.stringify({ code, message }), { headers, status });
}

function extractBearerCredential(
	request: Request,
	allowQueryToken: boolean,
): {
	readonly token: string | undefined;
	readonly viaHeader: boolean;
} {
	const authHeader = request.headers.get("authorization");
	if (authHeader !== null) {
		const match = /^Bearer\s+(\S+)$/iu.exec(authHeader.trim());
		if (match?.[1] !== undefined) {
			return { token: match[1], viaHeader: true };
		}
	}
	if (allowQueryToken) {
		const queryToken = new URL(request.url).searchParams.get("access_token")?.trim();
		if (queryToken !== undefined && queryToken.length > 0) {
			return { token: queryToken, viaHeader: false };
		}
	}
	return { token: undefined, viaHeader: false };
}

export interface PreparedPluginWsUpgrade {
	readonly clientIp?: string;
	readonly maxPayloadBytes: number;
	readonly pluginId: string;
	readonly principal: PluginIngressPrincipal;
	readonly requestUrl: string;
	readonly route: LocalRegisteredWsRoute;
	readonly subpath: `/${string}`;
}

export interface ActivePluginWsHandle {
	readonly pluginId: string;
	readonly socket: PluginIngressSocket<unknown>;
	readonly route: LocalRegisteredWsRoute;
	readonly subpath: `/${string}`;
}

export interface PluginIngressServiceOptions {
	readonly audit?: (entry: AuditEntry) => Promise<void>;
	readonly baseUrl?: string;
	readonly isPluginStarted: (pluginId: string) => boolean;
	readonly logger: Logger;
}

export class PluginIngressService {
	readonly #activeSockets = new Map<string, Set<ActivePluginWsHandle>>();
	readonly #audit: ((entry: AuditEntry) => Promise<void>) | undefined;
	readonly #bridges = new Map<string, LocalIngressBridge>();
	readonly #isPluginStarted: (pluginId: string) => boolean;
	readonly #logger: Logger;
	#baseUrl: string;
	#tokenPort: PluginIngressTokenPort | undefined;

	constructor(options: PluginIngressServiceOptions) {
		this.#audit = options.audit;
		this.#baseUrl = (options.baseUrl ?? "http://127.0.0.1:7420").replace(/\/+$/u, "");
		this.#isPluginStarted = options.isPluginStarted;
		this.#logger = options.logger.child("ingress");
	}

	setPublicBaseUrl(baseUrl: string): void {
		this.#baseUrl = baseUrl.trim().replace(/\/+$/u, "");
	}

	setTokenPort(tokenPort: PluginIngressTokenPort | undefined): void {
		this.#tokenPort = tokenPort;
	}

	bridgeFor(
		pluginId: string,
		grantedPermissions: readonly PluginPermission[],
	): PluginIngressRegistry | undefined {
		const hasIngressPermission = grantedPermissions.some(
			(permission) =>
				permission === "*" || permission === "ingress" || permission.startsWith("ingress."),
		);
		if (!hasIngressPermission) return undefined;

		const existing = this.#bridges.get(pluginId);
		if (existing !== undefined) return existing;

		const created = new LocalIngressBridge({
			baseUrl: () => this.#baseUrl,
			grantedPermissions,
			onRouteRemoved: (kind, subpath) => {
				if (kind === "ws") {
					this.#closeSockets(pluginId, subpath, 1001, "route_unregistered");
				}
			},
			pluginId,
			tokenPort: () => this.#tokenPort,
		});
		this.#bridges.set(pluginId, created);
		return created;
	}

	clearPlugin(pluginId: string): void {
		this.#closeSockets(pluginId, undefined, 1001, "plugin_stopped");
		const bridge = this.#bridges.get(pluginId);
		bridge?.clear();
		this.#bridges.delete(pluginId);
	}

	async handleHttp(input: {
		readonly auth: AuthService;
		readonly clientIp?: string;
		readonly pluginId: string;
		readonly request: Request;
		readonly subpathRaw: string | undefined;
	}): Promise<Response> {
		const { auth, clientIp, pluginId, request, subpathRaw } = input;
		if (!this.#isPluginStarted(pluginId)) {
			return jsonError(404, "PLUGIN_INGRESS_NOT_FOUND", "Plugin ingress route not found");
		}
		const bridge = this.#bridges.get(pluginId);
		if (bridge === undefined) {
			return jsonError(404, "PLUGIN_INGRESS_NOT_FOUND", "Plugin ingress route not found");
		}
		let subpath: `/${string}`;
		try {
			subpath = normalizeIngressSubpath(subpathRaw);
		} catch {
			return jsonError(400, "INVALID_INGRESS_PATH", "Invalid plugin ingress subpath");
		}
		const route = bridge.matchHttp(subpath);
		if (route === undefined) {
			return jsonError(404, "PLUGIN_INGRESS_NOT_FOUND", "Plugin ingress route not found");
		}
		const method = request.method.toUpperCase() as PluginIngressHttpMethod;
		if (route.methods !== undefined && !route.methods.has(method)) {
			return jsonError(405, "METHOD_NOT_ALLOWED", `Method ${method} is not allowed`, {
				allow: [...route.methods].join(", "),
			});
		}

		const authOutcome = await this.#authenticate({
			auth,
			...(clientIp === undefined ? {} : { clientIp }),
			isWebSocketUpgrade: false,
			pluginId,
			policy: route.options.auth,
			request,
			...(route.resolvedScope === undefined ? {} : { resolvedScope: route.resolvedScope }),
			subpath,
		});
		if (!authOutcome.ok) {
			return jsonError(authOutcome.status, authOutcome.code, authOutcome.message);
		}

		try {
			return await route.options.handler(request, {
				...(clientIp === undefined ? {} : { clientIp }),
				pluginId,
				principal: authOutcome.principal,
				subpath,
			});
		} catch (error) {
			this.#logger.error("plugin HTTP ingress handler failed", {
				error: error instanceof Error ? error.message : String(error),
				pluginId,
				subpath,
			});
			return jsonError(500, "PLUGIN_INGRESS_ERROR", "Plugin ingress handler failed");
		}
	}

	async prepareWebSocketUpgrade(input: {
		readonly auth: AuthService;
		readonly clientIp?: string;
		readonly pluginId: string;
		readonly request: Request;
		readonly subpathRaw: string | undefined;
	}): Promise<
		| { readonly ok: true; readonly upgrade: PreparedPluginWsUpgrade }
		| { readonly ok: false; readonly response: Response }
	> {
		const { auth, clientIp, pluginId, request, subpathRaw } = input;
		if (!this.#isPluginStarted(pluginId)) {
			return {
				ok: false,
				response: jsonError(404, "PLUGIN_INGRESS_NOT_FOUND", "Plugin WebSocket route not found"),
			};
		}
		const bridge = this.#bridges.get(pluginId);
		if (bridge === undefined) {
			return {
				ok: false,
				response: jsonError(404, "PLUGIN_INGRESS_NOT_FOUND", "Plugin WebSocket route not found"),
			};
		}
		let subpath: `/${string}`;
		try {
			subpath = normalizeIngressSubpath(subpathRaw);
		} catch {
			return {
				ok: false,
				response: jsonError(400, "INVALID_INGRESS_PATH", "Invalid plugin WebSocket subpath"),
			};
		}
		const route = bridge.matchWebSocket(subpath);
		if (route === undefined) {
			return {
				ok: false,
				response: jsonError(404, "PLUGIN_INGRESS_NOT_FOUND", "Plugin WebSocket route not found"),
			};
		}

		const authOutcome = await this.#authenticate({
			auth,
			...(clientIp === undefined ? {} : { clientIp }),
			isWebSocketUpgrade: true,
			pluginId,
			policy: route.options.auth,
			request,
			...(route.resolvedScope === undefined ? {} : { resolvedScope: route.resolvedScope }),
			subpath,
		});
		if (!authOutcome.ok) {
			return {
				ok: false,
				response: jsonError(authOutcome.status, authOutcome.code, authOutcome.message),
			};
		}

		return {
			ok: true,
			upgrade: {
				...(clientIp === undefined ? {} : { clientIp }),
				maxPayloadBytes: route.options.maxPayloadBytes ?? DEFAULT_WS_MAX_PAYLOAD_BYTES,
				pluginId,
				principal: authOutcome.principal,
				requestUrl: request.url,
				route,
				subpath,
			},
		};
	}

	attachWebSocket(
		upgrade: PreparedPluginWsUpgrade,
		transport: {
			readonly close: (code?: number, reason?: string) => void;
			readonly send: (data: string | Uint8Array) => void;
		},
	): ActivePluginWsHandle {
		const initialState = upgrade.route.options.createInitialState?.(upgrade.principal);
		const socket: PluginIngressSocket<unknown> = {
			close: (code, reason) => transport.close(code, reason),
			id: `pws_${crypto.randomUUID()}`,
			principal: upgrade.principal,
			...(upgrade.clientIp === undefined ? {} : { remoteAddress: upgrade.clientIp }),
			requestUrl: upgrade.requestUrl,
			send: (data) => transport.send(data),
			state: initialState,
			subpath: upgrade.subpath,
		};
		const handle: ActivePluginWsHandle = {
			pluginId: upgrade.pluginId,
			route: upgrade.route,
			socket,
			subpath: upgrade.subpath,
		};
		const bucket = this.#activeSockets.get(upgrade.pluginId) ?? new Set<ActivePluginWsHandle>();
		bucket.add(handle);
		this.#activeSockets.set(upgrade.pluginId, bucket);

		try {
			void Promise.resolve(upgrade.route.options.open?.(socket, upgrade.principal)).catch(
				(error: unknown) => {
					this.#logger.warn("plugin WebSocket open handler threw", {
						error: error instanceof Error ? error.message : String(error),
						pluginId: upgrade.pluginId,
						subpath: upgrade.subpath,
					});
				},
			);
		} catch (error) {
			this.#logger.warn("plugin WebSocket open handler threw synchronously", {
				error: error instanceof Error ? error.message : String(error),
				pluginId: upgrade.pluginId,
				subpath: upgrade.subpath,
			});
		}
		return handle;
	}

	dispatchWebSocketMessage(handle: ActivePluginWsHandle, data: string | Uint8Array): void {
		try {
			void Promise.resolve(handle.route.options.message(handle.socket, data)).catch(
				(error: unknown) => {
					this.#logger.warn("plugin WebSocket message handler failed", {
						error: error instanceof Error ? error.message : String(error),
						pluginId: handle.pluginId,
						subpath: handle.subpath,
					});
				},
			);
		} catch (error) {
			this.#logger.warn("plugin WebSocket message handler threw synchronously", {
				error: error instanceof Error ? error.message : String(error),
				pluginId: handle.pluginId,
				subpath: handle.subpath,
			});
		}
	}

	detachWebSocket(handle: ActivePluginWsHandle, code: number, reason: string): void {
		const bucket = this.#activeSockets.get(handle.pluginId);
		if (bucket !== undefined) {
			bucket.delete(handle);
			if (bucket.size === 0) this.#activeSockets.delete(handle.pluginId);
		}
		try {
			void Promise.resolve(handle.route.options.close?.(handle.socket, code, reason)).catch(
				(error: unknown) => {
					this.#logger.debug("plugin WebSocket close handler failed", {
						error: error instanceof Error ? error.message : String(error),
						pluginId: handle.pluginId,
						subpath: handle.subpath,
					});
				},
			);
		} catch {}
	}

	#closeSockets(
		pluginId: string,
		subpath: `/${string}` | undefined,
		code: number,
		reason: string,
	): void {
		const bucket = this.#activeSockets.get(pluginId);
		if (bucket === undefined) return;
		for (const handle of Array.from(bucket)) {
			if (subpath !== undefined && handle.subpath !== subpath) continue;
			bucket.delete(handle);
			try {
				handle.socket.close(code, reason);
			} catch {}
		}
		if (bucket.size === 0) this.#activeSockets.delete(pluginId);
	}

	async #authenticate(input: {
		readonly auth: AuthService;
		readonly clientIp?: string;
		readonly isWebSocketUpgrade: boolean;
		readonly pluginId: string;
		readonly policy: PluginIngressAuthPolicy;
		readonly request: Request;
		readonly resolvedScope?: string;
		readonly subpath: `/${string}`;
	}): Promise<
		| { readonly ok: true; readonly principal: PluginIngressPrincipal }
		| {
				readonly code: string;
				readonly message: string;
				readonly ok: false;
				readonly status: 401 | 403;
		  }
	> {
		const {
			auth,
			clientIp,
			isWebSocketUpgrade,
			pluginId,
			policy,
			request,
			resolvedScope,
			subpath,
		} = input;
		if (policy.mode === "public") {
			return {
				ok: true,
				principal: { actorId: "anonymous", kind: "anonymous", scopes: [] },
			};
		}

		const bearer = extractBearerCredential(request, isWebSocketUpgrade);
		if (bearer.token !== undefined && bearer.token.startsWith(MACHINE_TOKEN_SECRET_PREFIX)) {
			const machinePrincipal = await auth.machineTokens.verifySecret(bearer.token, clientIp);
			if (machinePrincipal === undefined) {
				await this.#auditDenial(
					pluginId,
					subpath,
					"invalid_machine_token",
					"machine-token:invalid",
				);
				return {
					code: "UNAUTHORIZED",
					message: "Invalid, expired, or revoked machine token",
					ok: false,
					status: 401,
				};
			}
			if (policy.mode === "admin") {
				await this.#auditDenial(
					pluginId,
					subpath,
					"admin_session_required",
					machinePrincipal.actorId,
				);
				return {
					code: "FORBIDDEN",
					message: "Admin session required for this plugin endpoint",
					ok: false,
					status: 403,
				};
			}
			const requiredScope = resolvedScope ?? defaultPluginIngressScope(pluginId);
			if (!machineTokenHasScope(machinePrincipal.scopes, requiredScope)) {
				await this.#auditDenial(pluginId, subpath, "insufficient_scope", machinePrincipal.actorId);
				return {
					code: "FORBIDDEN",
					message: `Machine token lacks required scope "${requiredScope}"`,
					ok: false,
					status: 403,
				};
			}
			return { ok: true, principal: machinePrincipal };
		}

		let sessionHeaders = request.headers;
		if (bearer.token !== undefined && !bearer.viaHeader) {
			sessionHeaders = new Headers(request.headers);
			sessionHeaders.set("authorization", `Bearer ${bearer.token}`);
		} else if (bearer.token === undefined && isWebSocketUpgrade) {
			const origin = request.headers.get("origin");
			if (!auth.isTrustedOrigin(origin)) {
				await this.#auditDenial(pluginId, subpath, "untrusted_ws_origin", "browser:untrusted");
				return {
					code: "FORBIDDEN",
					message: "Cross-origin cookie WebSocket upgrade denied",
					ok: false,
					status: 403,
				};
			}
		}

		const session = await auth.getSession(sessionHeaders);
		if (session === undefined) {
			await this.#auditDenial(pluginId, subpath, "unauthenticated", "anonymous");
			return {
				code: "UNAUTHORIZED",
				message: "Authentication required",
				ok: false,
				status: 401,
			};
		}

		return {
			ok: true,
			principal: {
				actorId: `admin:${session.username}`,
				kind: "admin-session",
				scopes: ["*"],
				userId: session.userId,
				username: session.username,
			},
		};
	}

	async #auditDenial(
		pluginId: string,
		subpath: `/${string}`,
		reason: string,
		actorId: string,
	): Promise<void> {
		if (this.#audit === undefined) return;
		try {
			await this.#audit({
				action: "plugin-ingress.denied",
				actorId,
				payload: { pluginId, reason, subpath },
				reason,
				result: "denied",
				targetId: `${pluginId}:${subpath}`,
				targetKind: "plugin-ingress",
			});
		} catch {}
	}
}
