import { fileURLToPath } from "node:url";
import type { PluginContext, PluginMediaRecord, ToolResult, TsukaimaPlugin } from "@tsukaima/sdk";
import {
	ONEBOT_ACTION_METHODS,
	ONEBOT_ACTION_PERMISSIONS,
	OneBotActionFacade,
	type OneBotActionActor,
	type OneBotActionMethod,
} from "./actions.ts";
import { OneBotChannelAdapter } from "./adapter.ts";
import { oneBotPluginConfigSchema, resolveOneBotState, type OneBotPluginConfig } from "./config.ts";
import { safeEndpoint } from "./logging.ts";
import { oneBotNapCatManifest } from "./manifest.ts";
import { formatSendToolResult } from "./send-note.ts";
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
	"listTargets",
	"poke",
	"react",
	"readHistory",
	"send",
	"viewImage",
]);

const TOOL_DESCRIPTIONS: Record<OneBotActionMethod, string> = {
	deleteGroupFile: "Delete a NapCat group file (disabled by default; admin only).",
	deleteMessage: "Delete one platform message.",
	fetchGroupFile: "Resolve a NapCat group file URL by file id. Defaults to the current group.",
	forwardMessage:
		"Forward one or more existing platform messages by messageId (or [msg:<id>]) to the current chat or an explicit target.",
	groupBan: "Mute one group member for a duration (admin only).",
	groupKick: "Remove one member from a group (admin only).",
	groupLeave: "Leave or dismiss a group (admin only).",
	groupSetAdmin: "Grant or revoke group administrator (admin only).",
	groupSetCard: "Set a group member card name (admin only).",
	groupSetName: "Rename a group (admin only).",
	groupSetSpecialTitle: "Set a group member special title (admin only).",
	groupWholeBan: "Enable or disable whole-group mute (admin only).",
	listGroupFiles: "List NapCat group files. Omit groupId to list files in the current group.",
	listTargets:
		"List policy-allowed private and group chat targets known to Tsukaima, highlighting the current conversation.",
	lookupMessage: "Look up one platform message by id (or [msg:<id>]).",
	markRead: "Mark a platform message as read.",
	poke: "Poke a user or group member. Omit target to poke within the current chat.",
	rawAction: "Invoke an allowlisted raw OneBot action (disabled by default).",
	react: "Add or remove an emoji reaction on a message by messageId (or [msg:<id>]).",
	readHistory:
		"Read bounded platform history for the current chat (or an explicit target), including [msg:<id>] references.",
	send: "Send text/media parts to the current chat (when target is omitted) or an explicit private/group target. If you send to the current chat, reply with TSUKAIMA_LURK afterward unless you have genuinely new content for the user.",
	sendForward:
		"Send a combined/forward message bundle to the current chat (when target is omitted) or an explicit target.",
	setAvatar: "Change the bot account avatar (disabled by default; admin only).",
	setLongnick: "Change the bot account long nickname (disabled by default; admin only).",
	setOnlineStatus: "Change the bot account online status (disabled by default; admin only).",
	setProfile: "Change bot account profile fields (disabled by default; admin only).",
	setTyping: "Publish a typing/input indicator.",
	uploadGroupFile: "Upload a file into a NapCat group.",
	viewImage:
		"Inspect an inbound image or sticker on demand by messageId ([msg:<id>]), mediaId, sha256, or the latest image in the current conversation.",
};

const TARGET_SCHEMA = {
	additionalProperties: true,
	description:
		"Optional target chat. Omit to target the current conversation, or pass { kind: 'private' | 'group', platformConversationId: '<QQ user_id or group_id>' }.",
	properties: {
		channelId: { type: "string" },
		kind: { enum: ["private", "group"], type: "string" },
		platformConversationId: {
			description: "QQ user_id (for private chat) or group_id (for group chat).",
			type: "string",
		},
	},
	required: ["kind", "platformConversationId"],
	type: "object",
} as const;

const MESSAGE_PART_SCHEMA = {
	additionalProperties: true,
	properties: {
		channelRef: { type: "string" },
		emotion: {
			description: "Emotion identifier for sticker meme parts (e.g. 'happy', '开心').",
			type: "string",
		},
		fileName: {
			description: "File name for file parts (alias: name).",
			type: "string",
		},
		itemId: {
			description: "Sticker item ID for direct sticker meme resolution.",
			type: "string",
		},
		mediaId: { type: "string" },
		messageId: {
			description: "Message reference ([msg:<id>] or ID) to reuse media from conversation history.",
			type: "string",
		},
		mimeType: { type: "string" },
		name: {
			description: "Alias for fileName on file parts, or sticker query alias.",
			type: "string",
		},
		previewText: { type: "string" },
		query: {
			description: "Search query or emotion alias for sticker meme parts (e.g. '开心').",
			type: "string",
		},
		sha256: { type: "string" },
		sourceUrl: {
			description:
				"HTTP(S) URL for image/audio/video/file parts, or a host-allowlisted local file path that is ingested and sent inline (alias: url).",
			type: "string",
		},
		text: { type: "string" },
		type: {
			enum: ["text", "image", "sticker", "audio", "video", "file", "channel-native"],
			type: "string",
		},
		url: {
			description: "Alias for sourceUrl on image/audio/video/file parts.",
			type: "string",
		},
	},
	required: ["type"],
	type: "object",
} as const;

const TOOL_PARAMETERS_BY_METHOD: Record<OneBotActionMethod, Record<string, unknown>> = {
	deleteGroupFile: {
		additionalProperties: true,
		properties: {
			busid: { type: "integer" },
			fileId: { type: "string" },
			groupId: {
				description: "QQ group_id. Defaults to the current group when omitted.",
				type: "string",
			},
		},
		required: ["fileId"],
		type: "object",
	},
	deleteMessage: {
		additionalProperties: true,
		properties: {
			messageId: { type: "string" },
		},
		required: ["messageId"],
		type: "object",
	},
	fetchGroupFile: {
		additionalProperties: true,
		properties: {
			busid: { type: "integer" },
			fileId: { type: "string" },
			groupId: {
				description: "QQ group_id. Defaults to the current group when omitted.",
				type: "string",
			},
		},
		required: ["fileId"],
		type: "object",
	},
	forwardMessage: {
		additionalProperties: true,
		properties: {
			groupId: { type: "string" },
			messageId: {
				description: "Single platform message id (or [msg:<id>]) to forward.",
				type: "string",
			},
			messageIds: {
				description: "Multiple platform message ids (or [msg:<id>] references) to forward.",
				items: { type: "string" },
				type: "array",
			},
			target: TARGET_SCHEMA,
			userId: { type: "string" },
		},
		type: "object",
	},
	groupBan: {
		additionalProperties: true,
		properties: {
			durationSeconds: { minimum: 0, type: "integer" },
			groupId: { type: "string" },
			userId: { type: "string" },
		},
		required: ["userId", "durationSeconds"],
		type: "object",
	},
	groupKick: {
		additionalProperties: true,
		properties: {
			groupId: { type: "string" },
			rejectAddRequest: { type: "boolean" },
			userId: { type: "string" },
		},
		required: ["userId"],
		type: "object",
	},
	groupLeave: {
		additionalProperties: true,
		properties: {
			dismiss: { type: "boolean" },
			groupId: { type: "string" },
		},
		type: "object",
	},
	groupSetAdmin: {
		additionalProperties: true,
		properties: {
			enable: { type: "boolean" },
			groupId: { type: "string" },
			userId: { type: "string" },
		},
		required: ["userId"],
		type: "object",
	},
	groupSetCard: {
		additionalProperties: true,
		properties: {
			card: { type: "string" },
			groupId: { type: "string" },
			userId: { type: "string" },
		},
		required: ["userId", "card"],
		type: "object",
	},
	groupSetName: {
		additionalProperties: true,
		properties: {
			groupId: { type: "string" },
			groupName: { type: "string" },
		},
		required: ["groupName"],
		type: "object",
	},
	groupSetSpecialTitle: {
		additionalProperties: true,
		properties: {
			groupId: { type: "string" },
			title: { type: "string" },
			userId: { type: "string" },
		},
		required: ["userId", "title"],
		type: "object",
	},
	groupWholeBan: {
		additionalProperties: true,
		properties: {
			enable: { type: "boolean" },
			groupId: { type: "string" },
		},
		type: "object",
	},
	listGroupFiles: {
		additionalProperties: true,
		properties: {
			groupId: {
				description: "QQ group_id. Omit to list files in the current group.",
				type: "string",
			},
		},
		type: "object",
	},
	listTargets: {
		additionalProperties: true,
		properties: {
			kind: {
				description: "Optional filter by chat kind ('private' or 'group').",
				enum: ["private", "group"],
				type: "string",
			},
			limit: { maximum: 100, minimum: 1, type: "integer" },
			query: {
				description: "Optional case-insensitive title or platform ID filter.",
				type: "string",
			},
		},
		type: "object",
	},
	lookupMessage: {
		additionalProperties: true,
		properties: {
			messageId: { type: "string" },
			platformMessageId: { type: "string" },
		},
		type: "object",
	},
	markRead: {
		additionalProperties: true,
		properties: {
			messageId: { type: "string" },
		},
		required: ["messageId"],
		type: "object",
	},
	poke: {
		additionalProperties: true,
		properties: {
			groupId: {
				description: "Optional QQ group_id when poking a member inside a group.",
				type: "string",
			},
			target: TARGET_SCHEMA,
			userId: {
				description:
					"QQ user_id to poke. Defaults to the current chat peer or latest sender when omitted.",
				type: "string",
			},
		},
		type: "object",
	},
	rawAction: {
		additionalProperties: true,
		properties: {
			action: { type: "string" },
			params: { additionalProperties: true, type: "object" },
		},
		required: ["action"],
		type: "object",
	},
	react: {
		additionalProperties: true,
		properties: {
			emojiId: { type: "string" },
			messageId: {
				description: "Platform message id (or [msg:<id>] reference) to react to.",
				type: "string",
			},
			set: { type: "boolean" },
		},
		required: ["messageId", "emojiId"],
		type: "object",
	},
	readHistory: {
		additionalProperties: true,
		properties: {
			groupId: { type: "string" },
			limit: { maximum: 50, minimum: 1, type: "integer" },
			sinceMs: { minimum: 0, type: "integer" },
			target: TARGET_SCHEMA,
			userId: { type: "string" },
		},
		type: "object",
	},
	send: {
		additionalProperties: true,
		properties: {
			forward: { type: "boolean" },
			groupId: { type: "string" },
			messageId: {
				description:
					"Optional message reference ([msg:<id>] or ID) from conversation history to resolve media parts from.",
				type: "string",
			},
			parts: {
				description:
					"Ordered message parts. Text and each media part (image, video, audio, sticker, file) are delivered as separate messages in order, e.g. [{ type: 'text', text: 'Hello' }, { type: 'image', mediaId: '...' }, { type: 'video', sourceUrl: '/tmp/out.mp4' }, { type: 'sticker', query: '开心' }].",
				items: MESSAGE_PART_SCHEMA,
				type: "array",
			},
			replyToPlatformMessageId: {
				description:
					"Optional message reference ([msg:<id>] or platform message id) to quote when a reply needs to point at a specific earlier message.",
				type: "string",
			},
			target: TARGET_SCHEMA,
			text: {
				description:
					"Plain-text message shorthand when parts is omitted. Can contain sticker directives/markers like [表情:开心] which will be transformed into native stickers.",
				type: "string",
			},
			userId: { type: "string" },
		},
		type: "object",
	},
	sendForward: {
		additionalProperties: true,
		properties: {
			groupId: { type: "string" },
			messageId: {
				description:
					"Optional message reference ([msg:<id>] or ID) from conversation history to resolve media parts from.",
				type: "string",
			},
			parts: {
				description:
					"Ordered message parts for the forward bundle, e.g. [{ type: 'text', text: 'Hello' }, { type: 'image', messageId: '[msg:123]' }].",
				items: MESSAGE_PART_SCHEMA,
				type: "array",
			},
			target: TARGET_SCHEMA,
			text: { type: "string" },
			userId: { type: "string" },
		},
		type: "object",
	},
	setAvatar: {
		additionalProperties: true,
		properties: {
			file: { type: "string" },
		},
		required: ["file"],
		type: "object",
	},
	setLongnick: {
		additionalProperties: true,
		properties: {
			longnick: { type: "string" },
		},
		required: ["longnick"],
		type: "object",
	},
	setOnlineStatus: {
		additionalProperties: true,
		properties: {
			batteryStatus: { type: "integer" },
			extStatus: { type: "integer" },
			status: { type: "integer" },
		},
		required: ["status"],
		type: "object",
	},
	setProfile: {
		additionalProperties: true,
		properties: {
			company: { type: "string" },
			email: { type: "string" },
			nickname: { type: "string" },
			personalNote: { type: "string" },
			profile: { additionalProperties: true, type: "object" },
		},
		type: "object",
	},
	setTyping: {
		additionalProperties: true,
		properties: {
			target: TARGET_SCHEMA,
			typing: { type: "boolean" },
			userId: { type: "string" },
		},
		type: "object",
	},
	uploadGroupFile: {
		additionalProperties: true,
		properties: {
			file: { type: "string" },
			folder: { type: "string" },
			groupId: {
				description: "QQ group_id. Defaults to the current group when omitted.",
				type: "string",
			},
			name: { type: "string" },
		},
		required: ["file", "name"],
		type: "object",
	},
	viewImage: {
		additionalProperties: true,
		properties: {
			file: {
				description: "Optional NapCat file reference or URL.",
				type: "string",
			},
			mediaId: {
				description: "Optional canonical mediaId from a message part.",
				type: "string",
			},
			messageId: {
				description:
					"Optional platform message id (or [msg:<id>]) containing the image or sticker. Defaults to the latest image/sticker in the current chat.",
				type: "string",
			},
			sha256: {
				description: "Optional content hash of the stored image/sticker.",
				type: "string",
			},
		},
		type: "object",
	},
};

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
						if (part.type === "text" || part.type === "channel-native") return undefined;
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
								return undefined;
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
				const actor: OneBotActionActor = {
					...(toolContext.userId === undefined ? {} : { actorId: toolContext.userId }),
					actorKind: "agent",
					...(toolContext.channelId === undefined ? {} : { channelId: toolContext.channelId }),
					...(toolContext.chatKind === undefined ? {} : { chatKind: toolContext.chatKind }),
					...(toolContext.conversationId === undefined
						? {}
						: { conversationId: toolContext.conversationId }),
					...(toolContext.platformConversationId === undefined
						? {}
						: { platformConversationId: toolContext.platformConversationId }),
					...(toolContext.senderPlatformId === undefined
						? {}
						: { senderPlatformId: toolContext.senderPlatformId }),
					...(toolContext.isAdmin === true ? { trustedAdmin: true } : {}),
				};
				const outcome = await facade.run(method, input, actor);
				if (!outcome.ok) throw new Error(`OneBot action denied or failed: ${outcome.reason}`);
				if (
					method === "viewImage" &&
					typeof outcome.result === "object" &&
					outcome.result !== null &&
					"data" in outcome.result &&
					typeof (outcome.result as { data?: unknown }).data === "string"
				) {
					const imageResult = outcome.result as {
						readonly data: string;
						readonly mediaId?: string;
						readonly mimeType?: string;
						readonly partType?: string;
						readonly platformMessageId?: string;
						readonly previewText?: string;
						readonly sha256?: string;
						readonly sizeBytes?: number;
					};
					const { data, ...summary } = imageResult;
					return {
						content: [{ text: JSON.stringify(summary), type: "text" }],
						images: [
							{
								data,
								mimeType: imageResult.mimeType ?? "image/png",
							},
						],
					} satisfies ToolResult;
				}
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
