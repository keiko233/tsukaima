import {
	MACHINE_TOKEN_SECRET_PREFIX,
	type MachineTokenCreated,
	type MachineTokenSummary,
} from "@tsukaima/contracts";
import { assertPermission, hasPermission, type PluginPermission } from "./permissions.ts";

export type PluginIngressHttpMethod =
	| "GET"
	| "HEAD"
	| "POST"
	| "PUT"
	| "PATCH"
	| "DELETE"
	| "OPTIONS";

export type PluginIngressAuthPolicy =
	| { readonly mode: "admin" }
	| { readonly mode: "scoped"; readonly scope?: string }
	| { readonly mode: "public" };

export interface PluginIngressPrincipal {
	readonly actorId: string;
	readonly kind: "admin-session" | "machine-token" | "anonymous";
	readonly scopes: readonly string[];
	readonly tokenId?: string;
	readonly userId?: string;
	readonly username?: string;
}

export interface PluginIngressHttpContext {
	readonly clientIp?: string;
	readonly pluginId: string;
	readonly principal: PluginIngressPrincipal;
	readonly subpath: `/${string}`;
}

export interface PluginIngressHttpRouteOptions {
	readonly auth: PluginIngressAuthPolicy;
	readonly handler: (
		request: Request,
		context: PluginIngressHttpContext,
	) => Promise<Response> | Response;
	readonly methods?: readonly PluginIngressHttpMethod[];
}

export interface PluginIngressSocket<TState = unknown> {
	readonly id: string;
	readonly principal: PluginIngressPrincipal;
	readonly remoteAddress?: string;
	readonly requestUrl: string;
	readonly subpath: `/${string}`;
	state: TState;
	close(code?: number, reason?: string): void;
	send(data: string | Uint8Array): void;
}

export interface PluginIngressWsRouteOptions<TState = unknown> {
	readonly auth: PluginIngressAuthPolicy;
	readonly close?: (
		socket: PluginIngressSocket<TState>,
		code: number,
		reason: string,
	) => Promise<void> | void;
	readonly createInitialState?: (principal: PluginIngressPrincipal) => TState;
	readonly maxPayloadBytes?: number;
	readonly message: (
		socket: PluginIngressSocket<TState>,
		data: string | Uint8Array,
	) => Promise<void> | void;
	readonly open?: (
		socket: PluginIngressSocket<TState>,
		principal: PluginIngressPrincipal,
	) => Promise<void> | void;
}

export interface PluginIngressTokenIssueInput {
	readonly expiresInDays?: number;
	readonly name: string;
}

export interface PluginIngressTokenPort {
	issueForPlugin(
		pluginId: string,
		input: PluginIngressTokenIssueInput,
	): Promise<MachineTokenCreated>;
	listForPlugin(
		pluginId: string,
		options?: { readonly includeRevoked?: boolean },
	): Promise<readonly MachineTokenSummary[]>;
	revokeForPlugin(pluginId: string, tokenId: string): Promise<boolean>;
}

export interface PluginIngressRegistry {
	readonly pluginId: string;
	readonly defaultScope: string;
	httpPath(subpath?: string): string;
	httpUrl(subpath?: string): string;
	wsPath(subpath?: string): string;
	wsUrl(subpath?: string): string;
	registerHttp(subpath: string, options: PluginIngressHttpRouteOptions): () => void;
	registerWebSocket<TState = unknown>(
		subpath: string,
		options: PluginIngressWsRouteOptions<TState>,
	): () => void;
	issueToken(input: PluginIngressTokenIssueInput): Promise<MachineTokenCreated>;
	listTokens(options?: {
		readonly includeRevoked?: boolean;
	}): Promise<readonly MachineTokenSummary[]>;
	revokeToken(tokenId: string): Promise<boolean>;
}

export function defaultPluginIngressScope(pluginId: string): string {
	return `ingress:${pluginId}`;
}

export function normalizeIngressSubpath(raw: string | undefined): `/${string}` {
	const trimmed = (raw ?? "/").trim();
	if (trimmed.length === 0 || trimmed === "/") return "/";
	let hasControl = false;
	for (let idx = 0; idx < trimmed.length; idx += 1) {
		const code = trimmed.charCodeAt(idx);
		if (code <= 0x1f || code === 0x7f) {
			hasControl = true;
			break;
		}
	}
	if (trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("\\") || hasControl) {
		throw new Error(`Invalid plugin ingress subpath: "${raw}"`);
	}
	const prefixed = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
	if (prefixed.includes("//")) {
		throw new Error(`Plugin ingress subpath must not contain empty segments: "${raw}"`);
	}
	const segments = prefixed.split("/").filter((seg) => seg.length > 0);
	for (const seg of segments) {
		if (seg === "." || seg === "..") {
			throw new Error(`Plugin ingress subpath must not contain dot segments: "${raw}"`);
		}
	}
	return segments.length === 0 ? "/" : (`/${segments.join("/")}` as `/${string}`);
}

export function pluginIngressHttpPath(pluginId: string, subpath?: string): string {
	const normalized = normalizeIngressSubpath(subpath);
	return normalized === "/"
		? `/api/plugins/${encodeURIComponent(pluginId)}`
		: `/api/plugins/${encodeURIComponent(pluginId)}${normalized}`;
}

export function pluginIngressWsPath(pluginId: string, subpath?: string): string {
	const normalized = normalizeIngressSubpath(subpath);
	return normalized === "/"
		? `/ws/plugins/${encodeURIComponent(pluginId)}`
		: `/ws/plugins/${encodeURIComponent(pluginId)}${normalized}`;
}

export function toWebSocketBaseUrl(httpBaseUrl: string): string {
	const trimmed = httpBaseUrl.trim().replace(/\/+$/u, "");
	if (trimmed.startsWith("https://")) return `wss://${trimmed.slice("https://".length)}`;
	if (trimmed.startsWith("http://")) return `ws://${trimmed.slice("http://".length)}`;
	return trimmed;
}

export function resolvePluginIngressScope(
	pluginId: string,
	grantedPermissions: readonly PluginPermission[],
	requestedScope: string | undefined,
): string {
	const defaultScope = defaultPluginIngressScope(pluginId);
	if (requestedScope === undefined || requestedScope.trim().length === 0) {
		return defaultScope;
	}
	const candidate = requestedScope.trim();
	if (
		candidate === defaultScope ||
		candidate.startsWith(`${defaultScope}:`) ||
		hasPermission(grantedPermissions, "*")
	) {
		return candidate;
	}
	throw new Error(
		`Plugin ${pluginId} cannot bind foreign ingress scope "${candidate}" (expected "${defaultScope}" or "${defaultScope}:*")`,
	);
}

export interface LocalRegisteredHttpRoute {
	readonly methods: ReadonlySet<PluginIngressHttpMethod> | undefined;
	readonly options: PluginIngressHttpRouteOptions;
	readonly resolvedScope?: string;
	readonly subpath: `/${string}`;
}

export interface LocalRegisteredWsRoute {
	readonly options: PluginIngressWsRouteOptions<unknown>;
	readonly resolvedScope?: string;
	readonly subpath: `/${string}`;
}

export interface LocalIngressBridgeOptions {
	readonly baseUrl?: string | (() => string);
	readonly grantedPermissions: readonly PluginPermission[];
	readonly onRouteRemoved?: (kind: "http" | "ws", subpath: `/${string}`) => void;
	readonly pluginId: string;
	readonly tokenPort?: PluginIngressTokenPort | (() => PluginIngressTokenPort | undefined);
}

function createMemoryIngressTokenPort(): PluginIngressTokenPort {
	const rows = new Map<string, MachineTokenSummary>();
	return {
		issueForPlugin: async (pluginId, input) => {
			const id = `mtok_${crypto.randomUUID()}`;
			const rawRandom = crypto.randomUUID().replaceAll("-", "");
			const secret = `${MACHINE_TOKEN_SECRET_PREFIX}${rawRandom}`;
			const nowMs = Date.now();
			const expiresAtMs =
				input.expiresInDays === undefined ? null : nowMs + input.expiresInDays * 86_400_000;
			const summary: MachineTokenSummary = {
				createdAtMs: nowMs,
				createdByPluginId: pluginId,
				expiresAtMs,
				id,
				lastUsedAtMs: null,
				lastUsedIp: null,
				name: input.name.trim(),
				revokedAtMs: null,
				scopes: [defaultPluginIngressScope(pluginId)],
				tokenPrefix: secret.slice(0, 14),
				userId: "local-admin",
			};
			rows.set(id, summary);
			return { secret, token: summary };
		},
		listForPlugin: async (pluginId, options) => {
			const scope = defaultPluginIngressScope(pluginId);
			return [...rows.values()].filter(
				(row) =>
					row.scopes.includes(scope) &&
					(options?.includeRevoked === true || row.revokedAtMs === null),
			);
		},
		revokeForPlugin: async (pluginId, tokenId) => {
			const existing = rows.get(tokenId);
			const scope = defaultPluginIngressScope(pluginId);
			if (existing === undefined || !existing.scopes.includes(scope)) return false;
			if (existing.revokedAtMs !== null) return false;
			rows.set(tokenId, { ...existing, revokedAtMs: Date.now() });
			return true;
		},
	};
}

export class LocalIngressBridge implements PluginIngressRegistry {
	readonly pluginId: string;
	readonly defaultScope: string;
	readonly #baseUrl: () => string;
	readonly #fallbackTokens = createMemoryIngressTokenPort();
	readonly #granted: readonly PluginPermission[];
	readonly #httpRoutes = new Map<`/${string}`, LocalRegisteredHttpRoute>();
	readonly #onRouteRemoved: LocalIngressBridgeOptions["onRouteRemoved"];
	readonly #tokenPort: () => PluginIngressTokenPort;
	readonly #wsRoutes = new Map<`/${string}`, LocalRegisteredWsRoute>();

	constructor(options: LocalIngressBridgeOptions) {
		this.pluginId = options.pluginId;
		this.defaultScope = defaultPluginIngressScope(options.pluginId);
		this.#granted = options.grantedPermissions;
		this.#onRouteRemoved = options.onRouteRemoved;
		const rawBase = options.baseUrl ?? "http://127.0.0.1:7420";
		this.#baseUrl = typeof rawBase === "function" ? rawBase : () => rawBase;
		this.#tokenPort = () => {
			const resolved =
				typeof options.tokenPort === "function" ? options.tokenPort() : options.tokenPort;
			return resolved ?? this.#fallbackTokens;
		};
	}

	httpPath(subpath?: string): string {
		return pluginIngressHttpPath(this.pluginId, subpath);
	}

	wsPath(subpath?: string): string {
		return pluginIngressWsPath(this.pluginId, subpath);
	}

	httpUrl(subpath?: string): string {
		const base = this.#baseUrl().trim().replace(/\/+$/u, "");
		return `${base}${this.httpPath(subpath)}`;
	}

	wsUrl(subpath?: string): string {
		return `${toWebSocketBaseUrl(this.#baseUrl())}${this.wsPath(subpath)}`;
	}

	registerHttp(subpath: string, options: PluginIngressHttpRouteOptions): () => void {
		assertPermission(this.#granted, "ingress.http", this.pluginId);
		if (options.auth.mode === "public") {
			assertPermission(this.#granted, "ingress.public", this.pluginId);
		}
		const normalized = normalizeIngressSubpath(subpath);
		if (this.#httpRoutes.has(normalized)) {
			throw new Error(
				`Plugin ${this.pluginId} already registered HTTP ingress subpath ${normalized}`,
			);
		}
		const resolvedScope =
			options.auth.mode === "scoped"
				? resolvePluginIngressScope(this.pluginId, this.#granted, options.auth.scope)
				: undefined;
		const methods =
			options.methods === undefined || options.methods.length === 0
				? undefined
				: new Set(options.methods);
		this.#httpRoutes.set(normalized, {
			methods,
			options,
			...(resolvedScope === undefined ? {} : { resolvedScope }),
			subpath: normalized,
		});
		return () => {
			if (this.#httpRoutes.delete(normalized)) {
				this.#onRouteRemoved?.("http", normalized);
			}
		};
	}

	registerWebSocket<TState = unknown>(
		subpath: string,
		options: PluginIngressWsRouteOptions<TState>,
	): () => void {
		assertPermission(this.#granted, "ingress.ws", this.pluginId);
		if (options.auth.mode === "public") {
			assertPermission(this.#granted, "ingress.public", this.pluginId);
		}
		const normalized = normalizeIngressSubpath(subpath);
		if (this.#wsRoutes.has(normalized)) {
			throw new Error(
				`Plugin ${this.pluginId} already registered WebSocket ingress subpath ${normalized}`,
			);
		}
		const resolvedScope =
			options.auth.mode === "scoped"
				? resolvePluginIngressScope(this.pluginId, this.#granted, options.auth.scope)
				: undefined;
		this.#wsRoutes.set(normalized, {
			options: options as PluginIngressWsRouteOptions<unknown>,
			...(resolvedScope === undefined ? {} : { resolvedScope }),
			subpath: normalized,
		});
		return () => {
			if (this.#wsRoutes.delete(normalized)) {
				this.#onRouteRemoved?.("ws", normalized);
			}
		};
	}

	async issueToken(input: PluginIngressTokenIssueInput): Promise<MachineTokenCreated> {
		assertPermission(this.#granted, "ingress.tokens", this.pluginId);
		return await this.#tokenPort().issueForPlugin(this.pluginId, input);
	}

	async listTokens(options?: {
		readonly includeRevoked?: boolean;
	}): Promise<readonly MachineTokenSummary[]> {
		assertPermission(this.#granted, "ingress.tokens", this.pluginId);
		return await this.#tokenPort().listForPlugin(this.pluginId, options);
	}

	async revokeToken(tokenId: string): Promise<boolean> {
		assertPermission(this.#granted, "ingress.tokens", this.pluginId);
		return await this.#tokenPort().revokeForPlugin(this.pluginId, tokenId);
	}

	matchHttp(subpath: `/${string}`): LocalRegisteredHttpRoute | undefined {
		return this.#httpRoutes.get(subpath);
	}

	matchWebSocket(subpath: `/${string}`): LocalRegisteredWsRoute | undefined {
		return this.#wsRoutes.get(subpath);
	}

	clear(): void {
		for (const subpath of Array.from(this.#httpRoutes.keys())) {
			this.#httpRoutes.delete(subpath);
			this.#onRouteRemoved?.("http", subpath);
		}
		for (const subpath of Array.from(this.#wsRoutes.keys())) {
			this.#wsRoutes.delete(subpath);
			this.#onRouteRemoved?.("ws", subpath);
		}
	}
}
