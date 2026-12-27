import {
	isSamePluginStatusSemantic,
	pluginStatusInputSchema,
	type MessageEnvelope,
	type PluginStatusSnapshot,
} from "@tsukaima/contracts";
import { isPlainObject } from "es-toolkit";
import type {
	PluginAuditApi,
	PluginChannelRegistry,
	PluginDependencyBag,
	PluginOutboundApi,
	PluginRequestApi,
	PluginSettingsApi,
} from "./host.ts";
import { pluginManifestSchema, type PluginManifest } from "./manifest.ts";
import { LocalModelRegistry } from "./model-bridge.ts";
import { assertPermission, hasPermission } from "./permissions.ts";
import { resolveToolPolicyAccess, toolPayloadTooLarge } from "./policy.ts";
import { LocalTaskBridge } from "./tasks.ts";
import type {
	PluginCacheApi,
	PluginChannelApi,
	PluginContext,
	PluginConversationsApi,
	PluginDatabaseApi,
	PluginEvents,
	PluginFollowUpsApi,
	PluginHookName,
	PluginLogger,
	PluginMediaApi,
	PluginMigrationsApi,
	PluginModelRegistry,
	PluginRpcHandler,
	PluginRpcRegistry,
	PluginSchedulesApi,
	PluginStorage,
	PluginTasksApi,
	PluginTool,
	PluginToolInvocationResult,
	PluginUiDefinition,
	ToolInvocationContext,
} from "./types.ts";

export {
	DEFAULT_TOOL_POLICY,
	isModelVisibleTool,
	resolveToolPolicy,
	resolveToolPolicyAccess,
	toolPayloadTooLarge,
} from "./policy.ts";

type PluginLoggerLevel = "trace" | "debug" | "info" | "warn" | "error";

type PluginLoggerSink = (level: PluginLoggerLevel, message: string, details: unknown) => void;

function mergeLoggerFields(fields: Record<string, unknown> | undefined, details: unknown): unknown {
	if (fields === undefined || Object.keys(fields).length === 0) return details;
	if (details === undefined) return fields;
	if (isPlainObject(details)) return { ...fields, ...details };
	return { ...fields, details };
}

function createChildPluginLogger(
	sink: PluginLoggerSink,
	label: string,
	fields: Record<string, unknown> | undefined,
): PluginLogger {
	const target = label.trim().length > 0 ? label.trim() : "child";
	const write = (level: PluginLoggerLevel, message: string, details: unknown): void => {
		sink(level, `[${target}] ${message}`, mergeLoggerFields(fields, details));
	};
	return {
		trace: (message, details) => write("trace", message, details),
		debug: (message, details) => write("debug", message, details),
		info: (message, details) => write("info", message, details),
		warn: (message, details) => write("warn", message, details),
		error: (message, details) => write("error", message, details),
		child: (nestedTarget, nestedFields) =>
			createChildPluginLogger(
				sink,
				`${target}.${nestedTarget}`,
				fields === undefined
					? nestedFields
					: nestedFields === undefined
						? fields
						: { ...fields, ...nestedFields },
			),
	};
}

function writeConsoleLog(level: PluginLoggerLevel, message: string, details: unknown): void {
	const args: unknown[] = details === undefined ? [message] : [message, details];
	switch (level) {
		case "trace":
		case "debug": {
			console.debug(...args);
			break;
		}
		case "info": {
			console.info(...args);
			break;
		}
		case "warn": {
			console.warn(...args);
			break;
		}
		case "error": {
			console.error(...args);
			break;
		}
	}
}

/**
 * Default plugin logger. `trace` intentionally maps to `console.debug` so enabling verbose
 * plugin logging does not require a dedicated console method.
 */
export function createConsolePluginLogger(): PluginLogger {
	return {
		trace: (message, details) => writeConsoleLog("trace", message, details),
		debug: (message, details) => writeConsoleLog("debug", message, details),
		info: (message, details) => writeConsoleLog("info", message, details),
		warn: (message, details) => writeConsoleLog("warn", message, details),
		error: (message, details) => writeConsoleLog("error", message, details),
		child: (target, fields) => createChildPluginLogger(writeConsoleLog, target, fields),
	};
}

/**
 * Completes partial or legacy plugin loggers. A logger without `trace` (for example an older
 * test double) falls back to `debug` so the SDK can always call `trace` safely.
 */
export function normalizePluginLogger(
	logger: Partial<PluginLogger> & Pick<PluginLogger, "debug" | "info" | "warn" | "error">,
): PluginLogger {
	const call = (level: PluginLoggerLevel, message: string, details: unknown): void => {
		const handler = logger[level];
		if (typeof handler === "function") {
			handler.call(logger, message, details);
			return;
		}
		if (level === "trace") {
			logger.debug.call(logger, message, details);
			return;
		}
		const fallback = logger.error ?? logger.warn ?? logger.info ?? logger.debug;
		fallback.call(logger, message, details);
	};
	const normalized: PluginLogger = {
		trace: (message, details) => call("trace", message, details),
		debug: (message, details) => call("debug", message, details),
		info: (message, details) => call("info", message, details),
		warn: (message, details) => call("warn", message, details),
		error: (message, details) => call("error", message, details),
	};
	if (typeof logger.child === "function") {
		const child = logger.child.bind(logger);
		normalized.child = (target, fields) => normalizePluginLogger(child(target, fields));
	}
	return normalized;
}

export class LocalPluginEventBridge {
	readonly #handlers = new Map<
		PluginHookName,
		Set<(payload: unknown) => unknown | Promise<unknown>>
	>();

	on(name: PluginHookName, handler: (payload: unknown) => unknown | Promise<unknown>): () => void {
		const handlers = this.#handlers.get(name) ?? new Set();
		handlers.add(handler);
		this.#handlers.set(name, handlers);
		return () => {
			handlers.delete(handler);
		};
	}

	async emit(name: PluginHookName, payload: unknown): Promise<void> {
		const handlers = this.#handlers.get(name);
		if (!handlers) {
			return;
		}
		for (const handler of handlers) {
			await handler(payload);
		}
	}

	async transform(name: PluginHookName, payload: unknown): Promise<unknown> {
		let current = payload;
		for (const handler of this.#handlers.get(name) ?? []) {
			const next = await handler(current);
			if (next !== undefined) current = next;
		}
		return current;
	}
}

export class LocalToolBridge {
	readonly #tools = new Map<string, PluginTool>();
	readonly #pluginId: string;
	readonly #grantedPermissions: readonly string[];
	readonly #declarations: ReadonlyMap<string, PluginManifest["tools"][number]>;

	constructor(
		pluginId: string,
		grantedPermissions: readonly string[],
		declarations: readonly PluginManifest["tools"][number][] = [],
	) {
		this.#pluginId = pluginId;
		this.#grantedPermissions = grantedPermissions;
		this.#declarations = new Map(
			declarations.map((declaration) => [declaration.name, declaration]),
		);
	}

	register(tool: PluginTool): void {
		const namespace = `${this.#pluginId}.`;
		if (!tool.name.startsWith(namespace) || tool.name === namespace) {
			throw new Error(`Tool ${tool.name} must be namespaced as ${namespace}<name>`);
		}
		for (const permission of tool.requiredPermissions) {
			assertPermission(this.#grantedPermissions, permission, this.#pluginId);
		}
		const declaration = this.#declarations.get(tool.name);
		const lazy = tool.lazy ?? tool.policy?.lazy ?? declaration?.lazy;
		const surface = tool.surface ?? tool.policy?.surface ?? declaration?.surface;
		const shortName =
			tool.modelName ?? tool.shortName ?? declaration?.modelName ?? declaration?.shortName;
		const modelName = tool.modelName ?? declaration?.modelName;
		const aliases = [...(tool.aliases ?? []), ...(declaration?.aliases ?? [])];
		this.#tools.set(tool.name, {
			...tool,
			...(lazy === undefined ? {} : { lazy }),
			...(surface === undefined ? {} : { surface }),
			...(shortName === undefined ? {} : { shortName }),
			...(modelName === undefined ? {} : { modelName }),
			...(aliases.length === 0 ? {} : { aliases }),
		});
	}

	list(): readonly PluginTool[] {
		return [...this.#tools.values()];
	}

	unregister(name: string): void {
		this.#tools.delete(name);
	}

	async invoke(
		name: string,
		input: Record<string, unknown>,
		context: ToolInvocationContext = {},
	): Promise<PluginToolInvocationResult> {
		const tool = this.#tools.get(name);
		if (!tool) {
			return {
				message: `Unknown tool ${name}`,
				ok: false as const,
				reason: "unknown_tool",
			};
		}
		for (const permission of tool.requiredPermissions) {
			if (!hasPermission(this.#grantedPermissions, permission)) {
				return {
					ok: false as const,
					reason: "permission_denied",
					permission,
				};
			}
		}
		const decision = resolveToolPolicyAccess(tool, {
			...context,
			...(context.allowedTools === undefined
				? {}
				: { conversationAllowedTools: context.allowedTools }),
			grantedPermissions: this.#grantedPermissions,
		});
		if (!decision.allowed) {
			return {
				ok: false as const,
				reason: decision.reason?.startsWith("task_kind") ? "task_kind_denied" : "unauthorized",
				...(decision.reason === undefined ? {} : { message: decision.reason }),
			};
		}
		if (toolPayloadTooLarge(tool, input)) {
			return {
				message: `Tool ${name} payload exceeds maxPayloadBytes`,
				ok: false as const,
				reason: "payload_too_large",
			};
		}
		return {
			ok: true as const,
			result: await tool.execute(input, context),
		};
	}
}

export class LocalUiBridge {
	readonly #definitions = new Map<string, PluginUiDefinition>();
	readonly #onStatus: ((status: PluginStatusSnapshot | null) => void) | undefined;
	readonly #pluginId: string;
	readonly #grantedPermissions: readonly string[];
	#status: PluginStatusSnapshot | null = null;

	constructor(
		options: {
			readonly onStatus?: (status: PluginStatusSnapshot | null) => void;
			readonly pluginId?: string;
			readonly grantedPermissions?: readonly string[];
		} = {},
	) {
		this.#onStatus = options.onStatus;
		this.#pluginId = options.pluginId ?? "plugin";
		this.#grantedPermissions = options.grantedPermissions ?? ["ui.panel"];
	}

	register(definition: PluginUiDefinition): void {
		assertPermission(this.#grantedPermissions, "ui.panel", this.#pluginId);
		// Component-specific permissions are enforced by the renderer against the plugin's
		// grant; registration only requires the base ui.panel scope.
		this.#definitions.set(definition.id, definition);
	}

	list(): readonly PluginUiDefinition[] {
		return [...this.#definitions.values()];
	}

	setStatus(input: unknown): void {
		if (!hasPermission(this.#grantedPermissions, "ui.panel")) {
			console.warn(
				`tsukaima: plugin ${this.#pluginId} is not granted permission ui.panel; status dropped`,
			);
			return;
		}
		if (input === null) {
			if (this.#status === null) return;
			this.#status = null;
			this.#onStatus?.(null);
			return;
		}
		const parsed = pluginStatusInputSchema.safeParse(input);
		if (!parsed.success) {
			console.warn("tsukaima: dropped invalid plugin status", parsed.error.message);
			return;
		}
		const metrics = parsed.data.metrics;
		const details = parsed.data.details;
		if (
			(metrics !== undefined && Object.keys(metrics).length > 32) ||
			(details !== undefined && Object.keys(details).length > 32)
		) {
			console.warn("tsukaima: dropped plugin status with too many fields");
			return;
		}
		if (isSamePluginStatusSemantic(this.#status, parsed.data)) {
			return;
		}
		const status: PluginStatusSnapshot = {
			...parsed.data,
			updatedAt: new Date().toISOString(),
		};
		if (JSON.stringify(status).length > 8192) {
			console.warn("tsukaima: dropped oversized plugin status");
			return;
		}
		this.#status = status;
		this.#onStatus?.(status);
	}

	currentStatus(): PluginStatusSnapshot | null {
		return this.#status;
	}
}

export class LocalRpcBridge implements PluginRpcRegistry {
	readonly #handlers = new Map<string, PluginRpcHandler>();

	register(method: string, handler: PluginRpcHandler): () => void {
		const name = method.trim();
		if (!/^[a-z][a-zA-Z0-9._-]*$/u.test(name)) {
			throw new Error(`Invalid plugin RPC method: ${method}`);
		}
		this.#handlers.set(name, handler);
		return () => {
			this.#handlers.delete(name);
		};
	}

	list(): readonly { readonly method: string }[] {
		return [...this.#handlers.keys()].map((method) => ({ method }));
	}

	async invoke(method: string, input: unknown): Promise<unknown> {
		const handler = this.#handlers.get(method);
		if (handler === undefined) throw new Error(`Unknown plugin RPC method: ${method}`);
		return handler(input);
	}
}

export class LocalStorageBridge implements PluginStorage {
	readonly #global = new Map<string, unknown>();
	readonly #conversation = new Map<string, Map<string, unknown>>();

	readonly conversation = {
		get: async <T>(conversationId: string, key: string): Promise<T | undefined> =>
			this.#conversation.get(conversationId)?.get(key) as T | undefined,
		set: async (conversationId: string, key: string, value: unknown): Promise<void> => {
			const values = this.#conversation.get(conversationId) ?? new Map();
			values.set(key, value);
			this.#conversation.set(conversationId, values);
		},
	};

	readonly global = {
		get: async <T>(key: string): Promise<T | undefined> => this.#global.get(key) as T | undefined,
		set: async (key: string, value: unknown): Promise<void> => {
			this.#global.set(key, value);
		},
	};
}

import { LocalIngressBridge, type PluginIngressRegistry } from "./ingress.ts";
import { LocalCacheBridge, LocalConfigBridge } from "./local-cache-config.ts";
export { LocalCacheBridge, LocalConfigBridge };

export interface PluginContextOptions {
	pluginId?: string;
	manifest?: PluginContext["manifest"];
	grantedPermissions?: readonly string[];
	config?: Record<string, unknown>;
	logger?: PluginLogger;
	storage?: PluginStorage;
	cache?: PluginCacheApi;
	conversation?: {
		read(): Promise<readonly MessageEnvelope[]>;
	};
	conversations?: PluginConversationsApi;
	followUps?: PluginFollowUpsApi;
	schedules?: PluginSchedulesApi;
	channel?: PluginChannelApi;
	channels?: PluginChannelRegistry;
	outbound?: PluginOutboundApi;
	events?: PluginEvents;
	media?: PluginMediaApi;
	models?: PluginModelRegistry;
	rpc?: PluginRpcRegistry;
	ingress?: PluginIngressRegistry;
	settings?: PluginSettingsApi;
	requests?: PluginRequestApi;
	audit?: PluginAuditApi;
	tasks?: PluginTasksApi;
	migrations?: PluginMigrationsApi;
	database?: PluginDatabaseApi;
	dependencies?: PluginDependencyBag;
	onStatus?: (status: PluginStatusSnapshot | null) => void;
}

export function createPluginContext(options: PluginContextOptions = {}): PluginContext {
	const storage = options.storage ?? new LocalStorageBridge();
	const logger =
		options.logger === undefined
			? createConsolePluginLogger()
			: normalizePluginLogger(options.logger);
	const events = options.events ?? new LocalPluginEventBridge();
	const pluginId = options.pluginId ?? "plugin";
	const manifest =
		options.manifest ??
		pluginManifestSchema.parse({
			apiVersion: "1",
			kind: "builtin",
			name: pluginId,
			version: "0.0.0",
		});
	const granted = options.grantedPermissions ?? manifest.permissions;
	const cache =
		options.cache ??
		(granted.some(
			(permission) =>
				permission === "*" || permission === "cache" || permission.startsWith("cache."),
		)
			? new LocalCacheBridge()
			: undefined);
	const tools = new LocalToolBridge(
		pluginId,
		options.grantedPermissions ?? manifest.permissions,
		manifest.tools,
	);
	const ui = new LocalUiBridge({
		grantedPermissions: options.grantedPermissions ?? manifest.permissions,
		pluginId,
		...(options.onStatus === undefined ? {} : { onStatus: options.onStatus }),
	});
	const models = options.models ?? new LocalModelRegistry();
	const rpc = options.rpc ?? new LocalRpcBridge();
	const ingress =
		options.ingress ??
		(granted.some(
			(permission) =>
				permission === "*" || permission === "ingress" || permission.startsWith("ingress."),
		)
			? new LocalIngressBridge({ grantedPermissions: granted, pluginId })
			: undefined);
	const tasks =
		options.tasks ??
		new LocalTaskBridge({
			grantedPermissions: options.grantedPermissions ?? manifest.permissions,
			pluginId,
		});
	return {
		pluginId,
		manifest,
		config: new LocalConfigBridge(options.config ?? {}),
		logger,
		storage,
		...(cache === undefined ? {} : { cache }),
		conversation: options.conversation ?? { read: async () => [] },
		...(options.conversations ? { conversations: options.conversations } : {}),
		...(options.followUps ? { followUps: options.followUps } : {}),
		...(options.schedules ? { schedules: options.schedules } : {}),
		events,
		...(options.media ? { media: options.media } : {}),
		tools,
		ui,
		models,
		rpc,
		...(ingress === undefined ? {} : { ingress }),
		...(options.channel ? { channel: options.channel } : {}),
		...(options.channels ? { channels: options.channels } : {}),
		...(options.outbound ? { outbound: options.outbound } : {}),
		...(options.settings ? { settings: options.settings } : {}),
		...(options.requests ? { requests: options.requests } : {}),
		...(options.audit ? { audit: options.audit } : {}),
		tasks,
		...(options.migrations ? { migrations: options.migrations } : {}),
		...(options.database ? { database: options.database } : {}),
		...(options.dependencies ? { dependencies: options.dependencies } : {}),
	};
}

export {
	cancelVideoJobPluginModel,
	generateImagePluginModel,
	pollVideoJobPluginModel,
	submitVideoJobPluginModel,
} from "./media-model-bridge.ts";
export {
	collectPluginModels,
	completePluginModel,
	completeThroughProviderPort,
	decideChoicePluginModel,
	LocalModelRegistry,
} from "./model-bridge.ts";
export {
	createPluginToolsExtension,
	PLUGIN_TOOLS_EXTENSION_NAME,
	type PluginToolsExtensionOptions,
} from "./tool-extension-bridge.ts";
export type {
	PluginToolTaskExecutionRequest,
	PluginToolTaskExecutorPort,
	ResolvedToolTaskPolicy,
	TaskWakeupPolicy,
	ToolBlockingMode,
	ToolSideEffectClass,
	ToolTaskPolicy,
	ToolTaskReporter,
} from "./task-policy-types.ts";
export {
	allocateModelToolNames,
	legacyProviderSafeToolName,
	providerSafeToolName,
	providerToolNameAliases,
	resolveToolName,
	type ModelToolNameEntry,
} from "./tool-names.ts";
