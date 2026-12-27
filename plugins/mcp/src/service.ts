import { isPlainObject } from "es-toolkit";
import { auth, UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { MCP_SERVERS_STORAGE_KEY } from "./manifest.ts";
import {
	McpOAuthClientProvider,
	McpOAuthStore,
	defaultOAuthRedirectUrl,
	oauthSnapshotFor,
	parseOAuthCallbackUrl,
	validateCallbackOrigin,
	type McpOAuthCallbackOutcome,
	type McpOAuthCallbackParams,
	type McpOAuthHost,
} from "./oauth.ts";
import {
	mcpServerConfigSchema,
	type McpOAuthCompleteInput,
	type McpServerConfig,
	type McpServerCreate,
	type McpServerSnapshot,
	type McpServerState,
	type McpServerUpdate,
	type McpToolInfo,
	type McpToolTaskSupport,
} from "@tsukaima/contracts";
import type {
	AuditEntry,
	PluginAuditApi,
	PluginLogger,
	PluginMediaApi,
	PluginStorage,
	PluginTool,
	ToolInvocationContext,
} from "@tsukaima/sdk";
import { isAdminMcpCaller, mcpCallerIdentity } from "./auth.ts";
import { hasMediaInputSchema, McpMediaBridge } from "./media-bridge.ts";
import { createMcpSecurityGuard } from "./security-guard.ts";
import {
	DEFAULT_MCP_MAX_TASK_DURATION_MS,
	isNativeMcpTaskEligible,
	McpTaskDriver,
	resolveEffectiveMcpTaskPolicy,
	type McpRemoteTaskReconcileResult,
	type McpToolCallResult,
} from "./task-driver.ts";
import {
	allSecretValues,
	deriveServerId,
	describeSpawnFailure,
	maskTransport,
	oauthIdentityChanged,
	preserveSecrets,
	redactSecrets,
	secretKeys,
	shortMessage,
	sseTransportFor,
	stdioEnvironment,
	transportFor,
	type McpToolContent,
} from "./transport-helpers.ts";

export {
	stdioEnvironment,
	type McpRemoteTaskReconcileResult,
	type McpToolCallResult,
	type McpToolContent,
};

export interface McpManagerOptions {
	readonly audit?: PluginAuditApi;
	readonly clientName?: string;
	readonly clientVersion?: string;
	readonly logger: PluginLogger;
	readonly media?: PluginMediaApi | undefined;
	readonly oauthHost?: McpOAuthHost;
	readonly onChanged?: () => Promise<void> | void;
	readonly onToolsChanged?: (info: {
		readonly reason: string;
		readonly serverId: string;
	}) => Promise<void> | void;
	readonly registerTool: (tool: PluginTool) => void;
	readonly storage: PluginStorage;
	readonly unregisterTool: (name: string) => void;
}

interface McpServerRecord {
	client: Client | undefined;
	config: McpServerConfig;
	connectedAt: string | undefined;
	lastError: string | undefined;
	readonly registeredTools: Set<string>;
	state: McpServerState;
	tools: McpToolInfo[];
}

const DEFAULT_CLIENT_NAME = "tsukaima";
const DEFAULT_CLIENT_VERSION = "0.1.0";
const MAX_TOOL_PAGES = 20;

function withOptional<T extends Record<string, unknown>>(
	base: T,
	extra: Record<string, unknown>,
): T {
	const result: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(extra)) {
		if (value !== undefined) result[key] = value;
	}
	return result as T;
}

function toolNamesFor(config: McpServerConfig, tools: readonly McpToolInfo[]): McpToolInfo[] {
	const disabled = new Set(config.disabledTools ?? []);
	const allowed = config.allowedTools;
	return tools.filter((tool) => {
		if (disabled.has(tool.name)) return false;
		return allowed === undefined || allowed.length === 0 || allowed.includes(tool.name);
	});
}

function canonicalToolName(serverId: string, toolName: string): string {
	return `mcp.${serverId}.${toolName}`;
}

function parseTaskSupport(execution: unknown): McpToolTaskSupport | undefined {
	if (!isPlainObject(execution)) return undefined;
	const value = execution.taskSupport;
	return value === "forbidden" || value === "optional" || value === "required" ? value : undefined;
}

type ToolMetadataCacheClient = {
	cacheToolMetadata?: (tools: readonly unknown[]) => void;
};

/**
 * Owns MCP server configuration, live transports, and the plugin tool catalog. Config lives in
 * plugin storage; discovered tools enter and leave `context.tools` as connections change, and
 * `createPluginToolsExtension` re-reads that registry on every turn.
 */
export class McpManager {
	readonly #options: McpManagerOptions;
	readonly #oauthStore: McpOAuthStore;
	readonly #mediaBridge: McpMediaBridge | undefined;
	readonly #taskDriver = new McpTaskDriver();
	readonly #records = new Map<string, McpServerRecord>();
	readonly #guard: ReturnType<typeof createMcpSecurityGuard>;
	#callbackDisposer: (() => void) | undefined;
	#started = false;

	constructor(options: McpManagerOptions) {
		this.#options = options;
		this.#oauthStore = new McpOAuthStore(options.storage);
		this.#guard = createMcpSecurityGuard(options.logger);
		this.#mediaBridge = options.media === undefined ? undefined : new McpMediaBridge(options.media);
	}

	get started(): boolean {
		return this.#started;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		await this.#oauthStore.load();
		this.#callbackDisposer = this.#options.oauthHost?.registerCallbackHandler?.((params) =>
			this.handleOAuthCallback(params),
		);
		const configs = await this.#load();
		const connecting: string[] = [];
		for (const config of configs) {
			const record: McpServerRecord = {
				client: undefined,
				config,
				connectedAt: undefined,
				lastError: undefined,
				registeredTools: new Set(),
				state: config.enabled ? "connecting" : "disconnected",
				tools: [],
			};
			this.#records.set(config.id, record);
			if (config.enabled) connecting.push(config.id);
		}
		// Connect concurrently: one slow server must not serialize every other connect attempt.
		await Promise.all(connecting.map((id) => this.#connect(id)));
	}

	async stop(): Promise<void> {
		this.#started = false;
		this.#callbackDisposer?.();
		this.#callbackDisposer = undefined;
		for (const id of this.#records.keys()) {
			await this.#disconnect(id);
		}
	}

	list(): McpServerSnapshot[] {
		return [...this.#records.values()].map((record) => this.#snapshot(record));
	}

	snapshot(id: string): McpServerSnapshot | undefined {
		const record = this.#records.get(id);
		return record === undefined ? undefined : this.#snapshot(record);
	}

	async create(input: McpServerCreate): Promise<McpServerSnapshot> {
		const id = input.id ?? this.#uniqueId(deriveServerId(input.name));
		if (this.#records.has(id)) throw new Error(`MCP server ${id} already exists`);
		const config: McpServerConfig = withOptional(
			{
				defaultSideEffect: input.defaultSideEffect ?? "mutating",
				deferred: input.deferred,
				enabled: input.enabled,
				id,
				maxTaskDurationMs: input.maxTaskDurationMs ?? DEFAULT_MCP_MAX_TASK_DURATION_MS,
				name: input.name,
				scope: input.scope,
				surface: input.surface,
				taskMode: input.taskMode ?? "sync_only",
				timeoutMs: input.timeoutMs,
				transport: input.transport,
			},
			{
				allowedTools: input.allowedTools,
				disabledTools: input.disabledTools,
				inlineGraceMs: input.inlineGraceMs,
				taskTools: input.taskTools,
			},
		);
		const record: McpServerRecord = {
			client: undefined,
			config,
			connectedAt: undefined,
			lastError: undefined,
			registeredTools: new Set(),
			state: config.enabled ? "connecting" : "disconnected",
			tools: [],
		};
		this.#records.set(id, record);
		await this.#persist();
		await this.#audit("mcp.server.create", id, config, "ok");
		if (config.enabled) await this.#connect(id);
		return this.#snapshot(record);
	}

	async update(input: McpServerUpdate): Promise<McpServerSnapshot> {
		const record = this.#records.get(input.id);
		if (record === undefined) throw new Error(`Unknown MCP server ${input.id}`);
		const previous = record.config;
		const nextTransport =
			input.transport === undefined
				? previous.transport
				: preserveSecrets(input.transport, previous.transport);
		const next: McpServerConfig = withOptional(
			{
				defaultSideEffect: input.defaultSideEffect ?? previous.defaultSideEffect,
				deferred: input.deferred ?? previous.deferred,
				enabled: input.enabled ?? previous.enabled,
				id: previous.id,
				maxTaskDurationMs: input.maxTaskDurationMs ?? previous.maxTaskDurationMs,
				name: input.name ?? previous.name,
				scope: input.scope ?? previous.scope,
				surface: input.surface ?? previous.surface,
				taskMode: input.taskMode ?? previous.taskMode,
				timeoutMs: input.timeoutMs ?? previous.timeoutMs,
				transport: nextTransport,
			},
			{
				allowedTools: input.allowedTools ?? previous.allowedTools,
				disabledTools: input.disabledTools ?? previous.disabledTools,
				inlineGraceMs: input.inlineGraceMs ?? previous.inlineGraceMs,
				taskTools: input.taskTools ?? previous.taskTools,
			},
		);
		const reconnected =
			next.enabled &&
			(previous.enabled !== next.enabled ||
				previous.transport.type !== next.transport.type ||
				JSON.stringify(previous.transport) !== JSON.stringify(next.transport) ||
				previous.timeoutMs !== next.timeoutMs);
		record.config = next;
		if (oauthIdentityChanged(previous.transport, next.transport)) {
			await this.#oauthStore.delete(next.id);
		}
		await this.#persist();
		await this.#audit("mcp.server.update", next.id, next, "ok");
		if (reconnected) {
			await this.#disconnect(next.id);
			await this.#connect(next.id);
		} else if (!next.enabled) {
			await this.#disconnect(next.id);
		} else {
			// Deferred/surface/filter changes apply immediately without a reconnect.
			await this.#syncTools(record);
		}
		return this.#snapshot(record);
	}

	async delete(id: string): Promise<{ deleted: boolean; id: string }> {
		const record = this.#records.get(id);
		await this.#disconnect(id);
		this.#records.delete(id);
		await this.#oauthStore.delete(id);
		await this.#persist();
		await this.#audit("mcp.server.delete", id, record?.config, "ok");
		return { deleted: record !== undefined, id };
	}

	async toggle(id: string, enabled: boolean): Promise<McpServerSnapshot> {
		const record = this.#records.get(id);
		if (record === undefined) throw new Error(`Unknown MCP server ${id}`);
		if (record.config.enabled === enabled) return this.#snapshot(record);
		const next: McpServerConfig = { ...record.config, enabled };
		record.config = next;
		await this.#persist();
		await this.#audit("mcp.server.toggle", id, next, "ok");
		if (enabled) {
			await this.#connect(id);
		} else {
			await this.#disconnect(id);
		}
		return this.#snapshot(record);
	}

	async reconnect(id: string): Promise<McpServerSnapshot> {
		const record = this.#records.get(id);
		if (record === undefined) throw new Error(`Unknown MCP server ${id}`);
		await this.#disconnect(id);
		if (record.config.enabled) await this.#connect(id);
		await this.#audit("mcp.server.reconnect", id, record.config, "ok");
		return this.#snapshot(record);
	}

	async startOAuth(id: string, callbackOrigin?: string): Promise<McpServerSnapshot> {
		const record = this.#records.get(id);
		if (record === undefined) throw new Error(`Unknown MCP server ${id}`);
		if (!record.config.enabled) throw new Error(`MCP server ${id} is disabled`);
		if (record.config.transport.type !== "http" || record.config.transport.auth?.type !== "oauth") {
			throw new Error(`MCP server ${id} is not configured for OAuth`);
		}
		const validatedOrigin =
			callbackOrigin === undefined ? undefined : validateCallbackOrigin(callbackOrigin);
		await this.#disconnect(id);
		await this.#oauthStore.update(id, (current) => {
			const {
				codeVerifier: _verifier,
				lastAuthError: _error,
				pending: _pending,
				tokenExpiresAt: _expiry,
				tokens: _tokens,
				...rest
			} = current;
			return rest;
		});
		await this.#connect(
			id,
			validatedOrigin === undefined ? {} : { callbackOrigin: validatedOrigin },
		);
		await this.#audit("mcp.server.oauth.start", id, record.config, "ok");
		return this.#snapshot(record);
	}

	async completeOAuth(input: McpOAuthCompleteInput): Promise<McpServerSnapshot> {
		const record = this.#records.get(input.id);
		if (record === undefined) throw new Error(`Unknown MCP server ${input.id}`);
		if (!record.config.enabled) throw new Error(`MCP server ${input.id} is disabled`);
		if (record.config.transport.type !== "http" || record.config.transport.auth?.type !== "oauth") {
			throw new Error(`MCP server ${input.id} is not configured for OAuth`);
		}
		const authConfig = record.config.transport.auth;
		if (authConfig.grantType !== "authorization_code") {
			throw new Error(`MCP server ${input.id} does not use authorization_code OAuth`);
		}

		const parsed =
			input.callbackUrl !== undefined
				? parseOAuthCallbackUrl(input.callbackUrl)
				: {
						...(input.code === undefined ? {} : { code: input.code }),
						...(input.state === undefined ? {} : { state: input.state }),
					};
		if (parsed.error !== undefined) {
			const message =
				parsed.errorDescription === undefined
					? parsed.error
					: `${parsed.error}: ${parsed.errorDescription}`;
			await this.#recordAuthError(input.id, record, message);
			throw new Error(`OAuth authorization failed: ${message}`);
		}
		if (parsed.code === undefined || parsed.code.length === 0) {
			throw new Error("OAuth authorization code is missing");
		}

		await this.#oauthStore.load();
		const currentState = this.#oauthStore.get(input.id);
		const pending = currentState?.pending;
		if (pending !== undefined) {
			const expiresMs = Date.parse(pending.expiresAt);
			if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
				await this.#oauthStore.update(input.id, (current) => {
					const { pending: _removed, ...rest } = current;
					return rest;
				});
				throw new Error("OAuth authorization session expired; start authorization again");
			}
			if (parsed.state !== undefined && parsed.state !== pending.state) {
				throw new Error("OAuth state parameter mismatch");
			}
		}

		const redirectUrl =
			pending?.redirectUrl ?? defaultOAuthRedirectUrl(this.#options.oauthHost?.publicUrl);
		await this.#oauthStore.update(input.id, (current) => {
			const { pending: _removed, ...rest } = current;
			return rest;
		});

		try {
			const provider = new McpOAuthClientProvider({
				authConfig,
				redirectUrl,
				serverId: input.id,
				store: this.#oauthStore,
			});
			await auth(provider, {
				authorizationCode: parsed.code,
				serverUrl: record.config.transport.url,
			});
		} catch (error) {
			const reason = redactSecrets(
				shortMessage(error),
				record.config.transport,
				this.#oauthStore.get(input.id),
			);
			await this.#recordAuthError(input.id, record, reason);
			throw new Error(`OAuth token exchange failed: ${reason}`, { cause: error });
		}

		await this.#disconnect(input.id);
		await this.#connect(input.id);
		await this.#audit("mcp.server.oauth.complete", input.id, record.config, "ok");
		return this.#snapshot(record);
	}

	async clearOAuth(id: string): Promise<McpServerSnapshot> {
		const record = this.#records.get(id);
		if (record === undefined) throw new Error(`Unknown MCP server ${id}`);
		await this.#disconnect(id);
		await this.#oauthStore.delete(id);
		if (
			record.config.enabled &&
			record.config.transport.type === "http" &&
			record.config.transport.auth?.type === "oauth"
		) {
			record.state = "auth_required";
		}
		await this.#audit("mcp.server.oauth.clear", id, record.config, "ok");
		return this.#snapshot(record);
	}

	async handleOAuthCallback(params: McpOAuthCallbackParams): Promise<McpOAuthCallbackOutcome> {
		if (params.state === undefined || params.state.length === 0) {
			return { error: "Missing OAuth state parameter", ok: false };
		}
		const matched = await this.#oauthStore.consumePendingState(params.state);
		if (matched === undefined) {
			return { error: "Invalid or expired OAuth state parameter", ok: false };
		}
		const record = this.#records.get(matched.serverId);
		if (
			record === undefined ||
			record.config.transport.type !== "http" ||
			record.config.transport.auth?.type !== "oauth"
		) {
			return {
				error: "MCP server is not configured for OAuth",
				ok: false,
				serverId: matched.serverId,
			};
		}
		if (params.error !== undefined) {
			const message =
				params.errorDescription === undefined
					? params.error
					: `${params.error}: ${params.errorDescription}`;
			await this.#recordAuthError(matched.serverId, record, message);
			await this.#options.onChanged?.();
			return { error: message, ok: false, serverId: matched.serverId };
		}
		if (params.code === undefined || params.code.length === 0) {
			const message = "Missing OAuth authorization code";
			await this.#recordAuthError(matched.serverId, record, message);
			await this.#options.onChanged?.();
			return { error: message, ok: false, serverId: matched.serverId };
		}

		try {
			const provider = new McpOAuthClientProvider({
				authConfig: record.config.transport.auth,
				redirectUrl: matched.pending.redirectUrl,
				serverId: matched.serverId,
				store: this.#oauthStore,
			});
			await auth(provider, {
				authorizationCode: params.code,
				serverUrl: record.config.transport.url,
			});
			await this.#disconnect(matched.serverId);
			if (record.config.enabled) {
				await this.#connect(matched.serverId);
			}
			await this.#audit("mcp.server.oauth.complete", matched.serverId, record.config, "ok");
			await this.#options.onChanged?.();
			return { ok: true, serverId: matched.serverId };
		} catch (error) {
			const reason = redactSecrets(
				shortMessage(error),
				record.config.transport,
				this.#oauthStore.get(matched.serverId),
			);
			await this.#recordAuthError(matched.serverId, record, reason);
			await this.#audit(
				"mcp.server.oauth.complete",
				matched.serverId,
				record.config,
				"failed",
				reason,
			);
			await this.#options.onChanged?.();
			return { error: reason, ok: false, serverId: matched.serverId };
		}
	}

	/**
	 * Runs one MCP tool call under the server's timeout and the caller's abort signal.
	 * Transport failures throw; a tool's own `isError` result is returned with its content.
	 */
	async callTool(
		serverId: string,
		toolName: string,
		args: Record<string, unknown>,
		invocation: Pick<ToolInvocationContext, "conversationId" | "signal" | "task"> = {},
	): Promise<McpToolCallResult> {
		const { conversationId, signal, task } = invocation;
		const record = this.#records.get(serverId);
		if (record === undefined) throw new Error(`Unknown MCP server ${serverId}`);
		if (!record.config.enabled) throw new Error(`MCP server ${serverId} is disabled`);
		const client = record.client;
		if (client === undefined || record.state !== "connected") {
			throw new Error(`MCP server ${serverId} is not connected`);
		}
		this.#guard.assertArgs(serverId, toolName, args);
		const effective = resolveEffectiveMcpTaskPolicy(record.config, toolName);
		const toolInfo = record.tools.find((entry) => entry.name === toolName);
		const nativeEligible = isNativeMcpTaskEligible(client, toolInfo);
		const timeoutMs =
			effective.taskMode === "sync_only" ? record.config.timeoutMs : effective.maxTaskDurationMs;
		const controller = new AbortController();
		const callerAborted = (): boolean => signal?.aborted === true;
		const onCallerAbort = () => controller.abort(signal?.reason);
		if (signal !== undefined) {
			if (signal.aborted) controller.abort(signal.reason);
			else signal.addEventListener("abort", onCallerAbort, { once: true });
		}
		const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
		timer.unref?.();
		try {
			const useNativeTask =
				effective.taskMode === "sync_only"
					? toolInfo?.taskSupport === "required" && nativeEligible
					: nativeEligible;
			if (useNativeTask) {
				return await this.#taskDriver.executeNativeTaskCall({
					args,
					client,
					conversationId,
					maxTaskDurationMs: timeoutMs,
					mediaBridge: this.#mediaBridge,
					reporter: effective.taskMode === "sync_only" ? undefined : task,
					serverId,
					signal: controller.signal,
					taskMode: effective.taskMode,
					toolName,
				});
			}
			return await this.#taskDriver.executeDetachedCall({
				args,
				client,
				conversationId,
				maxTaskDurationMs: timeoutMs,
				mediaBridge: this.#mediaBridge,
				reporter: task,
				serverId,
				signal: controller.signal,
				toolName,
			});
		} catch (error) {
			if (callerAborted())
				throw new Error(`MCP tool ${serverId}.${toolName} aborted`, { cause: error });
			if (controller.signal.aborted) {
				throw new Error(`MCP tool ${serverId}.${toolName} timed out after ${timeoutMs}ms`, {
					cause: error,
				});
			}
			if (error instanceof UnauthorizedError) {
				record.state = "auth_required";
				record.client = undefined;
				record.tools = [];
				record.connectedAt = undefined;
				await this.#syncTools(record);
				await client.close().catch(() => undefined);
				await this.#options.onChanged?.();
				throw new Error(`MCP server ${serverId} requires OAuth re-authorization`, { cause: error });
			}
			throw new Error(
				`MCP tool ${serverId}.${toolName} failed: ${redactSecrets(
					shortMessage(error),
					record.config.transport,
					this.#oauthStore.get(serverId),
				)}`,
				{ cause: error },
			);
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onCallerAbort);
		}
	}

	async reconcileRemoteTask(
		serverId: string,
		externalTaskId: string,
		options: {
			readonly conversationId?: string | undefined;
			readonly signal?: AbortSignal | undefined;
			readonly timeoutMs?: number | undefined;
		} = {},
	): Promise<McpRemoteTaskReconcileResult> {
		const record = this.#records.get(serverId);
		if (record === undefined) throw new Error(`Unknown MCP server ${serverId}`);
		if (!record.config.enabled) throw new Error(`MCP server ${serverId} is disabled`);
		const client = record.client;
		if (client === undefined || record.state !== "connected") {
			throw new Error(`MCP server ${serverId} is not connected`);
		}
		return await this.#taskDriver.reconcileRemoteTask({
			client,
			conversationId: options.conversationId,
			externalTaskId,
			mediaBridge: this.#mediaBridge,
			serverId,
			signal: options.signal,
			timeoutMs: options.timeoutMs ?? record.config.timeoutMs,
		});
	}

	async cancelRemoteTask(
		serverId: string,
		externalTaskId: string,
		timeoutMs?: number,
	): Promise<void> {
		const record = this.#records.get(serverId);
		if (record === undefined) throw new Error(`Unknown MCP server ${serverId}`);
		if (!record.config.enabled) throw new Error(`MCP server ${serverId} is disabled`);
		const client = record.client;
		if (client === undefined || record.state !== "connected") {
			throw new Error(`MCP server ${serverId} is not connected`);
		}
		await this.#taskDriver.cancelRemoteTask(
			client,
			externalTaskId,
			timeoutMs ?? record.config.timeoutMs,
		);
	}

	async #recordAuthError(id: string, record: McpServerRecord, message: string): Promise<void> {
		record.state = "error";
		record.lastError = message;
		record.client = undefined;
		record.tools = [];
		record.connectedAt = undefined;
		await this.#syncTools(record);
		await this.#oauthStore.update(id, (current) => ({
			...current,
			lastAuthError: message,
			updatedAt: new Date().toISOString(),
		}));
	}

	async #connect(id: string, options: { readonly callbackOrigin?: string } = {}): Promise<void> {
		const record = this.#records.get(id);
		if (record === undefined) return;
		record.state = "connecting";
		record.lastError = undefined;
		const config = record.config;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), config.timeoutMs);
		timer.unref?.();
		const client = new Client(
			{
				name: this.#options.clientName ?? DEFAULT_CLIENT_NAME,
				version: this.#options.clientVersion ?? DEFAULT_CLIENT_VERSION,
			},
			{ capabilities: { elicitation: { form: {} } } },
		);
		client.setRequestHandler(ElicitRequestSchema, (request) =>
			this.#taskDriver.handleElicitRequest(id, request),
		);
		const authProvider =
			config.transport.type === "http" && config.transport.auth?.type === "oauth"
				? new McpOAuthClientProvider({
						authConfig: config.transport.auth,
						redirectUrl: defaultOAuthRedirectUrl(
							this.#options.oauthHost?.publicUrl,
							options.callbackOrigin,
						),
						serverId: id,
						store: this.#oauthStore,
					})
				: undefined;
		try {
			let transport = transportFor(config.transport, authProvider);
			try {
				await client.connect(transport, { signal: controller.signal });
			} catch (error) {
				if (
					error instanceof UnauthorizedError ||
					authProvider?.hasCapturedRedirect === true ||
					config.transport.type !== "http" ||
					!/(?:\/sse)(?:[/?#]|$)/iu.test(config.transport.url)
				) {
					throw error;
				}
				await transport.close?.().catch(() => undefined);
				transport = sseTransportFor(config.transport, authProvider);
				await client.connect(transport, { signal: controller.signal });
			}
			const tools = await this.#listTools(client, controller.signal);
			if (record.config !== config || this.#records.get(id) !== record) {
				// A concurrent update/delete replaced this attempt; close the stale connection.
				await client.close().catch(() => undefined);
				return;
			}
			record.client = client;
			record.tools = tools;
			record.state = "connected";
			record.connectedAt = new Date().toISOString();
			await this.#syncTools(record);
			this.#options.logger.info("MCP server connected", {
				serverId: id,
				toolCount: tools.length,
			});
		} catch (error) {
			await client.close().catch(() => undefined);
			if (error instanceof UnauthorizedError || authProvider?.hasCapturedRedirect === true) {
				if (this.#records.get(id) === record && record.config === config) {
					record.state = "auth_required";
					record.lastError = undefined;
					record.client = undefined;
					record.tools = [];
					record.connectedAt = undefined;
					await this.#syncTools(record);
				}
				this.#options.logger.info("MCP server requires OAuth authorization", { serverId: id });
				return;
			}
			const reason = redactSecrets(
				describeSpawnFailure(error, config.transport),
				config.transport,
				this.#oauthStore.get(id),
			);
			if (this.#records.get(id) === record && record.config === config) {
				record.state = "error";
				record.lastError = reason;
				record.client = undefined;
				record.tools = [];
				record.connectedAt = undefined;
				await this.#syncTools(record);
			}
			this.#options.logger.warn("MCP server connection failed", {
				error: reason,
				serverId: id,
			});
		} finally {
			clearTimeout(timer);
		}
	}

	async #listTools(client: Client, signal: AbortSignal): Promise<McpToolInfo[]> {
		const tools: McpToolInfo[] = [];
		const rawTools: unknown[] = [];
		let cursor: string | undefined;
		let pageCount = 0;
		for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
			const result = (await client.listTools(cursor === undefined ? undefined : { cursor }, {
				signal,
			})) as unknown as { nextCursor?: string; tools?: readonly unknown[] };
			pageCount += 1;
			for (const tool of result.tools ?? []) {
				rawTools.push(tool);
				if (!isPlainObject(tool) || typeof tool.name !== "string") continue;
				const taskSupport = parseTaskSupport(tool.execution);
				tools.push({
					...(typeof tool.description === "string" ? { description: tool.description } : {}),
					inputSchema: isPlainObject(tool.inputSchema) ? tool.inputSchema : { type: "object" },
					name: tool.name,
					...(taskSupport === undefined ? {} : { taskSupport }),
				});
			}
			cursor = typeof result.nextCursor === "string" ? result.nextCursor : undefined;
			if (cursor === undefined) break;
		}
		if (pageCount > 1) {
			// SDK listTools replaces its internal metadata cache on every page; restore all pages.
			const cacheClient = client as unknown as ToolMetadataCacheClient;
			cacheClient.cacheToolMetadata?.(rawTools);
		}
		return tools;
	}

	async #disconnect(id: string): Promise<void> {
		const record = this.#records.get(id);
		if (record === undefined) return;
		this.#taskDriver.clearServer(id);
		const client = record.client;
		record.client = undefined;
		record.state = "disconnected";
		record.connectedAt = undefined;
		record.tools = [];
		record.lastError = undefined;
		await this.#syncTools(record);
		if (client !== undefined) {
			try {
				await client.close();
			} catch (error) {
				this.#options.logger.warn("MCP server disconnect failed", {
					error: shortMessage(error),
					serverId: id,
				});
			}
		}
	}

	/** Register exactly the tools of the record's current connected state. */
	async #syncTools(record: McpServerRecord): Promise<void> {
		const hadRegisteredTools = record.registeredTools.size > 0;
		for (const name of record.registeredTools) {
			this.#options.unregisterTool(name);
		}
		record.registeredTools.clear();
		if (record.state !== "connected" || !record.config.enabled) {
			if (hadRegisteredTools) {
				await this.#options.onToolsChanged?.({
					reason: "mcp_tools_cleared",
					serverId: record.config.id,
				});
			}
			return;
		}
		for (const tool of this.#guard.filterTools(
			record.config.id,
			toolNamesFor(record.config, record.tools),
		)) {
			const canonical = canonicalToolName(record.config.id, tool.name);
			try {
				this.#options.registerTool(this.#pluginTool(record.config, tool));
				record.registeredTools.add(canonical);
			} catch (error) {
				this.#options.logger.warn("MCP tool registration failed", {
					error: shortMessage(error),
					tool: canonical,
				});
			}
		}
		if (hadRegisteredTools || record.registeredTools.size > 0) {
			await this.#options.onToolsChanged?.({
				reason: "mcp_tools_synced",
				serverId: record.config.id,
			});
		}
	}

	#pluginTool(config: McpServerConfig, tool: McpToolInfo): PluginTool {
		const surface = config.surface === "workspace" ? "coding" : config.surface;
		const scopeHint = config.scope === "admin" ? ", admin only" : "";
		const description = `${tool.description ?? tool.name}${tool.description === undefined ? " " : "\n"}(MCP server ${config.name}${scopeHint})`;
		const mediaHint =
			this.#mediaBridge !== undefined && hasMediaInputSchema(tool.inputSchema)
				? "\nPass chat mediaId or tsukaima://media/<mediaId> directly for local image/media inputs (auto-staged; no sandbox needed)."
				: "";
		const effective = resolveEffectiveMcpTaskPolicy(config, tool.name);
		const taskPolicy =
			effective.taskMode === "sync_only"
				? undefined
				: {
						blockingMode: effective.taskMode,
						...(effective.inlineGraceMs === undefined
							? {}
							: { inlineGraceMs: effective.inlineGraceMs }),
						maxTaskDurationMs: effective.maxTaskDurationMs,
						sideEffect: effective.sideEffect,
					};
		return {
			source: { id: config.id, kind: "mcp", label: config.name },
			name: canonicalToolName(config.id, tool.name),
			description: `${description}${mediaHint}`,
			parameters:
				tool.inputSchema.type === "object" ? tool.inputSchema : { properties: {}, type: "object" },
			requiredPermissions: [],
			lazy: config.deferred,
			surface,
			policy: {
				lazy: config.deferred,
				maxConcurrent: 4,
				surface,
				...(taskPolicy === undefined ? {} : { task: taskPolicy }),
				timeoutMs: config.timeoutMs,
			},
			execute: async (input, invocation) => {
				if (config.scope === "admin" && !isAdminMcpCaller(invocation)) {
					await this.#auditToolDenied(config, tool.name, invocation);
					return {
						content: [{ text: JSON.stringify({ error: "admin_required" }), type: "text" }],
					};
				}
				const result = await this.callTool(config.id, tool.name, input, invocation);
				const text = result.content
					.filter((part): part is Extract<McpToolContent, { type: "text" }> => part.type === "text")
					.map((part) => part.text);
				if (result.isError) {
					throw new Error(text.join("\n").trim() || "MCP tool returned an error");
				}
				const images = result.content
					.filter(
						(part): part is Extract<McpToolContent, { type: "image" }> => part.type === "image",
					)
					.map((part) => ({ data: part.data, mimeType: part.mimeType }));
				return {
					content: text.map((entry) => ({ text: entry, type: "text" as const })),
					...(images.length === 0 ? {} : { images }),
				};
			},
		};
	}

	async #load(): Promise<McpServerConfig[]> {
		const stored = await this.#options.storage.global.get<unknown>(MCP_SERVERS_STORAGE_KEY);
		if (!Array.isArray(stored)) return [];
		const configs: McpServerConfig[] = [];
		for (const entry of stored) {
			const parsed = mcpServerConfigSchema.safeParse(entry);
			if (!parsed.success) {
				this.#options.logger.warn("stored MCP server configuration is invalid; skipped", {
					error: parsed.error.message,
				});
				continue;
			}
			configs.push(parsed.data);
		}
		return configs;
	}

	async #persist(): Promise<void> {
		await this.#options.storage.global.set(
			MCP_SERVERS_STORAGE_KEY,
			[...this.#records.values()].map((record) => record.config),
		);
	}

	#snapshot(record: McpServerRecord): McpServerSnapshot {
		const config = record.config;
		const values = allSecretValues(config.transport);
		const oauth =
			config.transport.type === "http" && config.transport.auth?.type === "oauth"
				? oauthSnapshotFor(
						config.transport.auth,
						this.#oauthStore.get(config.id),
						defaultOAuthRedirectUrl(this.#options.oauthHost?.publicUrl),
					)
				: undefined;
		return {
			allowedTools: [...(config.allowedTools ?? [])],
			configured: values.every((value) => value.trim().length > 0),
			defaultSideEffect: config.defaultSideEffect,
			deferred: config.deferred,
			disabledTools: [...(config.disabledTools ?? [])],
			enabled: config.enabled,
			id: config.id,
			...(config.inlineGraceMs === undefined ? {} : { inlineGraceMs: config.inlineGraceMs }),
			maxTaskDurationMs: config.maxTaskDurationMs,
			name: config.name,
			scope: config.scope,
			secretKeys: secretKeys(config.transport),
			state: record.state,
			surface: config.surface,
			taskMode: config.taskMode,
			...(config.taskTools === undefined ? {} : { taskTools: { ...config.taskTools } }),
			timeoutMs: config.timeoutMs,
			tools: record.tools.map((tool) => ({
				...(tool.description === undefined ? {} : { description: tool.description }),
				inputSchema: { ...tool.inputSchema },
				name: tool.name,
				...(tool.taskSupport === undefined ? {} : { taskSupport: tool.taskSupport }),
			})),
			transport: maskTransport(config.transport),
			...(record.connectedAt === undefined ? {} : { connectedAt: record.connectedAt }),
			...(record.lastError === undefined ? {} : { lastError: record.lastError }),
			...(oauth === undefined ? {} : { oauth }),
		};
	}

	#uniqueId(base: string): string {
		let candidate = base;
		for (let index = 2; this.#records.has(candidate); index += 1) {
			candidate = `${base}-${index}`;
		}
		return candidate;
	}

	async #audit(
		action: string,
		id: string,
		config: McpServerConfig | undefined,
		result: "failed" | "ok",
		reason?: string,
	): Promise<void> {
		if (this.#options.audit === undefined) return;
		const entry: AuditEntry = {
			action,
			actorKind: "user",
			payload: {
				id,
				...(config === undefined
					? {}
					: {
							enabled: config.enabled,
							scope: config.scope,
							secretKeys: secretKeys(config.transport),
							transport: config.transport.type,
						}),
			},
			...(reason === undefined ? {} : { reason }),
			result,
			targetId: id,
			targetKind: "mcp-server",
		};
		try {
			await this.#options.audit.record(entry);
		} catch (error) {
			this.#options.logger.warn("MCP audit write failed", {
				action,
				error: shortMessage(error),
			});
		}
	}

	async #auditToolDenied(
		config: McpServerConfig,
		toolName: string,
		invocation: ToolInvocationContext,
	): Promise<void> {
		if (this.#options.audit === undefined) return;
		const canonical = canonicalToolName(config.id, toolName);
		const entry: AuditEntry = {
			action: "mcp.tool.denied",
			...(invocation.senderPlatformId === undefined
				? {}
				: { actorId: invocation.senderPlatformId }),
			actorKind: invocation.senderPlatformId === undefined ? "agent" : "user",
			payload: {
				...mcpCallerIdentity(invocation),
				operation: canonical,
				reason: "admin_required",
				scope: config.scope,
				serverId: config.id,
				tool: toolName,
			},
			reason: "admin_required",
			result: "denied",
			targetId: canonical,
			targetKind: "mcp-tool",
		};
		try {
			await this.#options.audit.record(entry);
		} catch (error) {
			this.#options.logger.warn("MCP tool denial audit write failed", {
				error: shortMessage(error),
				tool: canonical,
			});
		}
	}
}
