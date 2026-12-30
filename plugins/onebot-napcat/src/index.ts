import { fileURLToPath } from "node:url";
import type { PluginContext, PluginMediaRecord, TsukaimaPlugin } from "@tsukaima/sdk";
import {
	ONEBOT_ACTION_METHODS,
	ONEBOT_ACTION_PERMISSIONS,
	OneBotActionFacade,
	type OneBotActionMethod,
} from "./actions.ts";
import { OneBotChannelAdapter } from "./adapter.ts";
import {
	ONEBOT_DEFAULT_CHANNEL_ID,
	oneBotPluginConfigSchema,
	resolveOneBotState,
	type OneBotPluginConfig,
} from "./config.ts";
import { safeEndpoint } from "./logging.ts";
import { oneBotNapCatManifest } from "./manifest.ts";
import { formatSendToolResult, toOneBotToolActor } from "./send-note.ts";
import { TOOL_DESCRIPTIONS, TOOL_PARAMETERS_BY_METHOD } from "./tool-schemas.ts";
import type {
	OneBotAudioTranscribe,
	OneBotConfig,
	OneBotInboundMedia,
	OneBotMentionNameStore,
	OneBotReverseServerFactory,
	OneBotTransportFactory,
	OneBotVideoFrameExtractor,
} from "./protocol/index.ts";

export { ONEBOT_CHANNEL_KIND, OneBotChannelAdapter } from "./adapter.ts";
export { ONEBOT_ACTION_METHODS, OneBotActionFacade } from "./actions.ts";
export {
	ONEBOT_DEFAULT_CHANNEL_ID,
	ONEBOT_DEFAULT_REVERSE_HOST,
	ONEBOT_DEFAULT_REVERSE_PORT,
	normalizeReplyAsQuote,
	oneBotPluginConfigSchema,
	resolveOneBotState,
} from "./config.ts";
export { ONEBOT_PLUGIN_ID, oneBotNapCatManifest } from "./manifest.ts";
export { OneBotChannel, normalizeOneBotEvent, normalizeOneBotRequest } from "./protocol/index.ts";
export type {
	OneBotChannelDiagnostics,
	OneBotConfig,
	OneBotEvent,
	OneBotInboundMedia,
	OneBotMentionNameInput,
	OneBotMentionNameResolver,
	OneBotMentionNameStore,
	OneBotMentionNameStoreInput,
	OneBotRequestEvent,
	OneBotReverseServerFactory,
	OneBotTransport,
	OneBotTransportEvents,
	OneBotTransportFactory,
} from "./protocol/index.ts";

/** Host bindings that inject transports, STT, or media extraction (tests and embedders). */
export const ONEBOT_TRANSPORT_FACTORY_BINDING = "onebot.transportFactory";
export const ONEBOT_REVERSE_SERVER_FACTORY_BINDING = "onebot.reverseServerFactory";
export const ONEBOT_AUDIO_TRANSCRIBE_BINDING = "onebot.audioTranscribe";
export const ONEBOT_VIDEO_FRAME_EXTRACTOR_BINDING = "onebot.videoFrameExtractor";
export const ONEBOT_MENTION_NAME_BINDING = "onebot.mentionName";
export const ONEBOT_INBOUND_MEDIA_BINDING = "onebot.inboundMedia";

/** NapCat runs in its own container, so a local path must be read before it enters a payload. */
function localFilePathFromReference(value: string): string | undefined {
	if (value.startsWith("/")) return value;
	if (!value.startsWith("file://")) return undefined;
	try {
		return fileURLToPath(value);
	} catch {
		return undefined;
	}
}

interface OneBotRuntime {
	adapter?: OneBotChannelAdapter | undefined;
	dispose?: (() => void) | undefined;
	facade?: OneBotActionFacade | undefined;
	settings: OneBotPluginConfig;
	unsubscribe?: (() => void) | undefined;
	/** Restart key: changes exactly when the live connection must be replaced. */
	key?: string | undefined;
	lastEventAtMs?: number | undefined;
}

const runtimes = new WeakMap<PluginContext, OneBotRuntime>();

const EAGER_ONEBOT_METHODS: ReadonlySet<OneBotActionMethod> = new Set([
	"listMembers",
	"listTargets",
	"poke",
	"react",
	"readHistory",
	"send",
	"viewAvatar",
	"viewImage",
]);

const endpointFor = (config: OneBotConfig): string =>
	config.mode === "reverse"
		? `ws-reverse://${config.host ?? "127.0.0.1"}:${config.port ?? 3002}`
		: (safeEndpoint(config.url) ?? "");

function createStatus(
	adapter: OneBotChannelAdapter,
	config: OneBotConfig,
	state?: "connected" | "disconnected",
) {
	const diagnostics = adapter.diagnostics();
	const connected = state === "connected" || (state === undefined && diagnostics.connected);
	return {
		code: connected ? "status_connected" : "status_disconnected",
		details: {
			endpoint: endpointFor(config),
			mode: diagnostics.mode ?? config.mode ?? "forward",
			...(diagnostics.origin === undefined ? {} : { origin: diagnostics.origin }),
			...(diagnostics.remoteAddress === undefined
				? {}
				: { remoteAddress: diagnostics.remoteAddress }),
		},
		level: connected
			? ("ok" as const)
			: diagnostics.restartRequired
				? ("error" as const)
				: ("warning" as const),
		metrics: {
			events: diagnostics.eventCount ?? 0,
			reconnects: diagnostics.reconnectAttempts ?? 0,
		},
		summary: connected ? "Connected to NapCat" : "Waiting for NapCat",
		...(diagnostics.lastErrorClass === undefined
			? {}
			: { message: `Last error: ${diagnostics.lastErrorClass}` }),
	};
}

function configWithHooks(context: PluginContext, config: OneBotConfig): OneBotConfig {
	const audioTranscribe = context.dependencies?.get<OneBotAudioTranscribe>(
		ONEBOT_AUDIO_TRANSCRIBE_BINDING,
	);
	const extractVideoFrames = context.dependencies?.get<OneBotVideoFrameExtractor>(
		ONEBOT_VIDEO_FRAME_EXTRACTOR_BINDING,
	);
	const mentionNameStore = context.dependencies?.get<OneBotMentionNameStore>(
		ONEBOT_MENTION_NAME_BINDING,
	);
	const fetchInboundMedia = context.dependencies?.get<OneBotInboundMedia>(
		ONEBOT_INBOUND_MEDIA_BINDING,
	);
	const media = context.media;
	const pttEnabled = config.pttToText !== false;
	context.logger.debug("OneBot host hooks resolved", {
		audioTranscribe: audioTranscribe !== undefined && pttEnabled,
		extractVideoFrames: extractVideoFrames !== undefined,
		inboundMediaHook: fetchInboundMedia !== undefined,
		mediaBridge: media !== undefined,
		mentionNames: mentionNameStore !== undefined,
	});
	return {
		...config,
		...(audioTranscribe === undefined || !pttEnabled ? {} : { audioTranscribe }),
		...(extractVideoFrames === undefined ? {} : { extractVideoFrames }),
		...(mentionNameStore === undefined ? {} : { mentionNameStore }),
		...(fetchInboundMedia === undefined ? {} : { fetchInboundMedia }),
		...(media === undefined
			? {}
			: {
					resolveMedia: async (part) => {
						if (part.type === "text" || part.type === "mention" || part.type === "channel-native")
							return undefined;
						const startedAtMs = Date.now();
						const direct =
							part.mediaId === undefined
								? part.sha256 === undefined
									? undefined
									: await media.findBySha(part.sha256)
								: await media.findById(part.mediaId);
						const ingestLocal = async (): Promise<PluginMediaRecord | undefined> => {
							const filePath =
								part.sourceUrl === undefined
									? undefined
									: localFilePathFromReference(part.sourceUrl);
							if (filePath === undefined || media.storeFromLocalFile === undefined) {
								return undefined;
							}
							try {
								const ingested = await media.storeFromLocalFile(filePath, {
									kind: part.type,
									origin: { origin: "outbound_file" },
									source: "generated",
								});
								context.logger.trace("OneBot outbound local media ingested", {
									durationMs: Date.now() - startedAtMs,
									mediaId: ingested.id,
									partType: part.type,
								});
								return ingested;
							} catch (error) {
								context.logger.warn("OneBot outbound local media ingest failed", {
									durationMs: Date.now() - startedAtMs,
									error: error instanceof Error ? error.message : String(error),
									errorClass: error instanceof Error ? error.name : typeof error,
									partType: part.type,
								});
								throw error;
							}
						};
						const stored = direct ?? (await ingestLocal());
						if (stored === undefined) {
							// A local part with no stored bytes degrades to text; record which lookup missed.
							context.logger.trace("OneBot outbound media lookup missed", {
								durationMs: Date.now() - startedAtMs,
								hasLocalSource: part.sourceUrl !== undefined,
								hasMediaId: part.mediaId !== undefined,
								hasSha256: part.sha256 !== undefined,
								partType: part.type,
							});
							return undefined;
						}
						const bytes = await media.readBytes(stored.id);
						context.logger.trace("OneBot outbound media resolved", {
							bytes: bytes.length,
							durationMs: Date.now() - startedAtMs,
							mediaId: stored.id,
							partType: part.type,
						});
						return `base64://${Buffer.from(bytes).toString("base64")}`;
					},
				}),
	};
}

async function applySettings(
	context: PluginContext,
	runtime: OneBotRuntime,
	raw: unknown,
): Promise<void> {
	const parsed = oneBotPluginConfigSchema.parse(raw ?? {});
	const resolved = resolveOneBotState(parsed);
	runtime.settings = resolved.settings;
	if (resolved.key === runtime.key) {
		// The restart key embeds the access token; log only what changed, never the key itself.
		context.logger.debug("OneBot settings unchanged; keeping the live channel", {
			channelId: resolved.channelId,
			mode: resolved.channel?.mode ?? "forward",
			restart: false,
		});
		return;
	}
	runtime.key = resolved.key;
	context.logger.debug("OneBot connection settings changed; recreating the adapter", {
		channelId: resolved.channelId,
		hadAdapter: runtime.adapter !== undefined,
		mode: resolved.channel?.mode ?? "forward",
		restart: true,
	});

	await runtime.adapter?.stop();
	runtime.dispose?.();
	runtime.adapter = undefined;
	runtime.dispose = undefined;

	const registry = context.channels;
	if (resolved.channel === undefined) {
		context.logger.debug("OneBot channel is not configured");
		context.ui.setStatus({
			code: "status_unconfigured",
			level: "unknown",
			summary: "WebSocket URL is not configured",
		});
		return;
	}
	if (registry === undefined) {
		context.logger.warn("channel registry is unavailable; OneBot channel not started");
		return;
	}
	const transportFactory = context.dependencies?.get<OneBotTransportFactory>(
		ONEBOT_TRANSPORT_FACTORY_BINDING,
	);
	const reverseServerFactory = context.dependencies?.get<OneBotReverseServerFactory>(
		ONEBOT_REVERSE_SERVER_FACTORY_BINDING,
	);
	const channelConfig = configWithHooks(context, resolved.channel);
	const adapter = new OneBotChannelAdapter({
		channelId: resolved.channelId,
		config: channelConfig,
		logger: context.logger.child?.("adapter") ?? context.logger,
		...(reverseServerFactory === undefined ? {} : { reverseServerFactory }),
		...(transportFactory === undefined ? {} : { transportFactory }),
		onStateChange: (state) => {
			context.ui.setStatus(createStatus(adapter, channelConfig, state));
			void context.events
				.emit(state === "connected" ? "channel.connected" : "channel.disconnected", {
					channelId: resolved.channelId,
					kind: "onebot-v11",
				})
				.catch(() => undefined);
		},
	});
	runtime.dispose = registry.register(adapter);
	runtime.adapter = adapter;
	runtime.facade = new OneBotActionFacade({
		audit: context.audit,
		...(context.conversations === undefined ? {} : { conversations: context.conversations }),
		getAdapter: () => runtime.adapter,
		getSettings: () => runtime.settings,
		logger: context.logger.child?.("actions") ?? context.logger,
		...(context.media === undefined ? {} : { media: context.media }),
		...(context.outbound === undefined ? {} : { outbound: context.outbound }),
	});
	context.logger.info("starting OneBot channel", {
		endpoint: endpointFor(channelConfig),
		mode: channelConfig.mode ?? "forward",
	});
	await adapter.start();
	context.logger.info("OneBot channel started", { state: adapter.diagnostics().state });
	context.ui.setStatus(createStatus(adapter, channelConfig));
}

function registerTools(context: PluginContext, runtime: OneBotRuntime): void {
	for (const method of ONEBOT_ACTION_METHODS) {
		const lazy = !EAGER_ONEBOT_METHODS.has(method);
		context.tools.register({
			description: TOOL_DESCRIPTIONS[method],
			async execute(input, toolContext) {
				const facade = runtime.facade;
				if (facade === undefined) {
					return { content: [{ text: "OneBot channel is not configured", type: "text" }] };
				}
				const actor = toOneBotToolActor(
					toolContext,
					runtime.adapter?.id ?? runtime.settings.channelId ?? ONEBOT_DEFAULT_CHANNEL_ID,
				);
				const outcome = await facade.run(method, input, actor);
				if (!outcome.ok) throw new Error(`OneBot action denied or failed: ${outcome.reason}`);
				return formatSendToolResult(method, input, toolContext, outcome.result);
			},
			lazy,
			name: `onebot-napcat.${method}`,
			parameters: TOOL_PARAMETERS_BY_METHOD[method],
			policy: { lazy, surface: "chat" },
			requiredPermissions: ONEBOT_ACTION_PERMISSIONS[method],
		});
	}
}

function registerRpcs(context: PluginContext, runtime: OneBotRuntime): void {
	for (const method of ONEBOT_ACTION_METHODS) {
		context.rpc.register(method, async (input) => {
			const facade = runtime.facade;
			if (facade === undefined) return { ok: false, reason: "channel-unavailable" };
			return facade.run(method, input, {
				actorId: "webui-admin",
				actorKind: "user",
				trustedAdmin: true,
			});
		});
	}
}

export const oneBotNapCatPlugin: TsukaimaPlugin = {
	manifest: oneBotNapCatManifest,
	async setup(context) {
		const runtime: OneBotRuntime = { settings: {} };
		runtimes.set(context, runtime);
		const apply = async (next: unknown): Promise<void> => {
			try {
				await applySettings(context, runtime, next);
			} catch (error) {
				context.logger.error("OneBot settings could not be applied", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		};
		await apply((await context.settings?.get()) ?? {});
		runtime.unsubscribe = context.settings?.onChange(async (next) => {
			await apply(next);
		});
		registerTools(context, runtime);
		registerRpcs(context, runtime);
		context.rpc.register("reconnect", async () => {
			context.logger.debug("OneBot reconnect requested", {
				channelId: runtime.settings.channelId ?? "onebot",
			});
			const raw = (await context.settings?.get()) ?? {};
			runtime.key = undefined;
			await apply(raw);
			return { ok: true };
		});
	},
	async teardown(context) {
		const runtime = runtimes.get(context);
		if (runtime === undefined) return;
		context.logger.info("OneBot plugin teardown", {
			channelId: runtime.settings.channelId ?? "onebot",
			connected: runtime.adapter?.diagnostics().connected ?? false,
			events: runtime.adapter?.diagnostics().eventCount ?? 0,
		});
		runtime.unsubscribe?.();
		await runtime.adapter?.stop();
		runtime.dispose?.();
		runtimes.delete(context);
		context.ui.setStatus(null);
	},
};

export default oneBotNapCatPlugin;
