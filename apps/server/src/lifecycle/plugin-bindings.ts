import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConversationGatePort, ModelPolicy, ModelUsageLedger } from "@tsukaima/core";
import {
	CONVERSATION_GATE_BINDING,
	SOCIAL_PROFILE_BINDING,
	type ProactiveBubbleGateBridge,
} from "@tsukaima/contracts";
import {
	MEDIA_ROUTING_POLICIES_BINDING,
	MEDIA_USAGE_RECORDER_BINDING,
	type PluginMediaUsagePort,
	type PluginRoutingPoliciesPort,
} from "@tsukaima/sdk";
import {
	MCP_OAUTH_HOST_BINDING,
	type McpOAuthCallbackOutcome,
	type McpOAuthCallbackParams,
	type McpOAuthHost,
} from "@tsukaima-plugin/mcp";
import {
	MEDIA_UNDERSTANDING_ROUTING_POLICIES_BINDING,
	MEDIA_UNDERSTANDING_VIDEO_FRAMES_BINDING,
} from "@tsukaima-plugin/media-understanding";
import {
	ONEBOT_AUDIO_TRANSCRIBE_BINDING,
	ONEBOT_CHANNEL_KIND,
	ONEBOT_MENTION_NAME_BINDING,
	ONEBOT_VIDEO_FRAME_EXTRACTOR_BINDING,
} from "@tsukaima-plugin/onebot-napcat";
import type { TsukaimaConfig } from "../config.ts";
import type { Logger } from "../logging.ts";
import type { ChannelRegistry } from "../services/channel-registry.ts";
import {
	CHAT_HISTORY_SERVICE_BINDING,
	type ChatHistoryService,
} from "../services/chat-history-service.ts";
import type { ConversationRouter } from "../services/conversation-router.ts";
import type { DataHygieneStickerPort } from "../services/data-hygiene.ts";
import type { MediaService } from "../services/media-service.ts";
import { MEMORY_SERVICE_BINDING, type MemoryService } from "../services/memory-service.ts";
import { createMentionIdentityStore } from "../services/mention-identity-store.ts";
import type { PluginHost } from "../services/plugin-host.ts";
import type { SocialProfileService } from "../services/social-profile.ts";
import { createVideoFrameExtractor } from "../services/video-frames.ts";

/**
 * Local filesystem roots from which channel/plugin outbound media ingestion may read files.
 * Includes governed workspace worktrees and sandbox workspaces so artifacts produced by
 * workspace subagents can be sent over channels without exposing `dataDir` root or secrets.
 */
export function resolveMediaLocalFileAllowedRoots(dataDir: string): readonly string[] {
	return [
		join(dataDir, "mcp"),
		join(dataDir, "tmp"),
		join(dataDir, "acp", "artifacts"),
		join(dataDir, "worktrees"),
		join(dataDir, "sandbox-workspaces"),
		tmpdir(),
	];
}

export function createStickerHygienePort(
	pluginHost: PluginHost,
): DataHygieneStickerPort | undefined {
	const context = pluginHost.context("sticker-meme");
	if (context === undefined) return undefined;
	return {
		listHygieneCandidates: async (limit) => {
			const result = await pluginHost.invokeRpc("sticker-meme.hygiene.audit", {
				limit: limit ?? 50,
			});
			const candidates = (result as { candidates?: unknown }).candidates;
			return Array.isArray(candidates)
				? candidates.flatMap((entry) => {
						if (typeof entry !== "object" || entry === null) return [];
						const item = entry as {
							readonly id?: unknown;
							readonly name?: unknown;
							readonly reasons?: unknown;
						};
						if (typeof item.id !== "string" || typeof item.name !== "string") return [];
						return [
							{
								id: item.id,
								name: item.name,
								reasons: Array.isArray(item.reasons)
									? item.reasons.filter((reason): reason is string => typeof reason === "string")
									: [],
							},
						];
					})
				: [];
		},
		purgeExpiredSendTokens: async (nowMs) => {
			const result = await pluginHost.invokeRpc("sticker-meme.hygiene.purgeTokens", {
				nowMs,
			});
			return typeof (result as { deleted?: unknown }).deleted === "number"
				? (result as { deleted: number }).deleted
				: 0;
		},
		reclassifyMissingSemantics: async (options = {}) => {
			const result = await pluginHost.invokeRpc("sticker-meme.hygiene.retag", options);
			const updated = (result as { updated?: unknown }).updated;
			const skipped = (result as { skipped?: unknown }).skipped;
			return typeof updated === "number"
				? {
						updated,
						...(typeof skipped === "number" ? { skipped } : {}),
					}
				: { updated: 0 };
		},
	};
}

export async function listPluginMcpServers(
	pluginHost: PluginHost,
): Promise<{ id: string; name: string }[]> {
	try {
		const result = await pluginHost.invokeRpc("mcp.list", {});
		if (
			typeof result === "object" &&
			result !== null &&
			"servers" in result &&
			Array.isArray((result as { servers?: unknown }).servers)
		) {
			return (result as { servers: unknown[] }).servers.flatMap((entry) => {
				if (typeof entry !== "object" || entry === null) return [];
				const item = entry as { id?: unknown; name?: unknown };
				if (typeof item.id !== "string" || typeof item.name !== "string") return [];
				return [{ id: item.id, name: item.name }];
			});
		}
	} catch {
		// MCP plugin may be disabled or stopped; fall back to canonical tool prefix parsing.
	}
	return [];
}

export type McpOAuthCallbackHandler = (
	params: McpOAuthCallbackParams,
) => Promise<McpOAuthCallbackOutcome>;

export function createDefaultPluginBindings(input: {
	readonly baseBindings?: ReadonlyMap<string, unknown> | undefined;
	readonly channels: ChannelRegistry;
	readonly chatHistory: ChatHistoryService;
	readonly config: TsukaimaConfig;
	readonly conversationGate: () => ConversationGatePort | undefined;
	readonly conversationRouter: () => ConversationRouter;
	readonly mcpOAuthCallback: {
		readonly get: () => McpOAuthCallbackHandler | undefined;
		readonly set: (handler: McpOAuthCallbackHandler | undefined) => void;
	};
	readonly media: MediaService;
	readonly memory: MemoryService;
	readonly modelUsageLedger: ModelUsageLedger;
	readonly pluginHost: () => PluginHost;
	readonly routingPolicies: () => readonly ModelPolicy[];
	readonly runtimeLog: Logger;
	readonly socialProfiles: SocialProfileService;
}): Map<string, unknown> {
	const pluginBindings = new Map(input.baseBindings ?? []);
	const oauthHost: McpOAuthHost = {
		publicUrl: input.config.publicUrl,
		registerCallbackHandler: (handler) => {
			input.mcpOAuthCallback.set(handler);
			return () => {
				if (input.mcpOAuthCallback.get() === handler) {
					input.mcpOAuthCallback.set(undefined);
				}
			};
		},
	};
	pluginBindings.set(MCP_OAUTH_HOST_BINDING, oauthHost);
	pluginBindings.set("acp.paths", {
		artifactsRootDir: join(input.config.dataDir, "acp", "artifacts"),
		toolsRootDir: join(input.config.dataDir, "acp", "tools"),
	});
	pluginBindings.set("device-control.paths", {
		adbHomeDir: join(input.config.dataDir, "device-control", "adb"),
	});
	pluginBindings.set(MEMORY_SERVICE_BINDING, input.memory);
	pluginBindings.set(CHAT_HISTORY_SERVICE_BINDING, input.chatHistory);
	pluginBindings.set(SOCIAL_PROFILE_BINDING, input.socialProfiles);

	const mediaRoutingPolicies: PluginRoutingPoliciesPort = {
		list: () => input.routingPolicies(),
	};
	const mediaUsageRecorder: PluginMediaUsagePort = {
		record: (usage) => {
			input.modelUsageLedger.recordUsage({
				...usage,
				kind: usage.capability.startsWith("video") ? "video" : "image",
			});
		},
	};
	if (!pluginBindings.has(MEDIA_ROUTING_POLICIES_BINDING)) {
		pluginBindings.set(MEDIA_ROUTING_POLICIES_BINDING, mediaRoutingPolicies);
	}
	if (!pluginBindings.has(MEDIA_USAGE_RECORDER_BINDING)) {
		pluginBindings.set(MEDIA_USAGE_RECORDER_BINDING, mediaUsageRecorder);
	}
	pluginBindings.set(MEDIA_UNDERSTANDING_ROUTING_POLICIES_BINDING, () => input.routingPolicies());
	pluginBindings.set(
		MEDIA_UNDERSTANDING_VIDEO_FRAMES_BINDING,
		async (frameInput: {
			readonly durationMs?: number | undefined;
			readonly maxFrames?: number | undefined;
			readonly mimeType?: string | undefined;
			readonly video: Uint8Array;
		}): Promise<readonly Uint8Array[]> => {
			const extract = createVideoFrameExtractor({
				logger: input.runtimeLog,
				maxFrames: frameInput.maxFrames ?? 4,
				resolveBytes: async () => frameInput.video,
				storeFrame: async (bytes) => {
					const stored = await input.media.store({
						bytes,
						kind: "image",
						metadata: { derivedFrom: "video" },
						mimeType: "image/jpeg",
						source: "generated",
					});
					return { mediaId: stored.id, sha256: stored.sha256 };
				},
				timeoutMs: 20_000,
			});
			const frames = await extract({
				...(frameInput.durationMs === undefined ? {} : { durationMs: frameInput.durationMs }),
				...(frameInput.mimeType === undefined ? {} : { mimeType: frameInput.mimeType }),
			});
			const bytes: Uint8Array[] = [];
			for (const frame of frames) {
				try {
					const stored = await input.media.findById(frame.mediaId ?? "");
					if (stored === undefined) continue;
					bytes.push(await input.media.readBytes(stored.sha256));
				} catch {}
			}
			return bytes;
		},
	);
	const proactiveGateBridge: ProactiveBubbleGateBridge = {
		decideProactiveBubble: async (gateInput) => {
			const gate = input.conversationGate();
			return gate === undefined
				? { decision: "SHOULD", reason: "unconfigured", source: "fallback" }
				: gate.decideProactiveBubble(gateInput);
		},
	};
	pluginBindings.set(CONVERSATION_GATE_BINDING, proactiveGateBridge);
	pluginBindings.set(
		ONEBOT_MENTION_NAME_BINDING,
		createMentionIdentityStore(input.conversationRouter),
	);
	if (!pluginBindings.has(ONEBOT_AUDIO_TRANSCRIBE_BINDING)) {
		pluginBindings.set(
			ONEBOT_AUDIO_TRANSCRIBE_BINDING,
			async (audioInput: {
				readonly audio?: Uint8Array;
				readonly mimeType?: string;
				readonly sourceUrl?: string;
			}) => {
				if (audioInput.audio === undefined) return undefined;
				for (const provider of input.pluginHost().modelProviders()) {
					try {
						const transcribe =
							provider.transcribeAudio !== undefined
								? (req: { readonly audio: Uint8Array; readonly mimeType?: string }) =>
										provider.transcribeAudio!(req)
								: provider.audioTranscribe !== undefined
									? (req: { readonly audio: Uint8Array; readonly mimeType?: string }) =>
											provider.audioTranscribe!.transcribeAudio(req)
									: undefined;
						if (transcribe === undefined) continue;
						const result = await transcribe({
							audio: audioInput.audio,
							...(audioInput.mimeType === undefined ? {} : { mimeType: audioInput.mimeType }),
						});
						const text = result.text.trim();
						if (text.length > 0) return text;
					} catch (error) {
						input.runtimeLog.debug("OneBot audio transcription failed; degrading gracefully", {
							error: error instanceof Error ? error.message : String(error),
							providerId: provider.id,
						});
					}
				}
				return undefined;
			},
		);
	}
	if (!pluginBindings.has(ONEBOT_VIDEO_FRAME_EXTRACTOR_BINDING)) {
		pluginBindings.set(
			ONEBOT_VIDEO_FRAME_EXTRACTOR_BINDING,
			createVideoFrameExtractor({
				logger: input.runtimeLog,
				resolveBytes: async (videoInput) => {
					const channel = input.channels
						.list()
						.find(
							(adapter) => adapter.kind === ONEBOT_CHANNEL_KIND && adapter.fetchMedia !== undefined,
						);
					if (channel?.fetchMedia !== undefined) {
						try {
							const bytes = await channel.fetchMedia({
								...(videoInput.channelRef === undefined
									? {}
									: { channelRef: videoInput.channelRef }),
								...(videoInput.durationMs === undefined
									? {}
									: { durationMs: videoInput.durationMs }),
								...(videoInput.mimeType === undefined ? {} : { mimeType: videoInput.mimeType }),
								...(videoInput.sourceUrl === undefined ? {} : { sourceUrl: videoInput.sourceUrl }),
								type: "video",
							});
							if (bytes !== undefined && bytes.byteLength > 0) return bytes;
						} catch (error) {
							input.runtimeLog.debug("OneBot video bytes unavailable through channel", {
								error: error instanceof Error ? error.message : String(error),
							});
						}
					}
					if (videoInput.sourceUrl === undefined || !/^https?:\/\//iu.test(videoInput.sourceUrl)) {
						return undefined;
					}
					try {
						const stored = await input.media.storeFromUrl(videoInput.sourceUrl, {
							kind: "video",
							source: "channel",
						});
						return await input.media.readBytes(stored.sha256);
					} catch (error) {
						input.runtimeLog.debug("OneBot video URL could not be fetched for frames", {
							error: error instanceof Error ? error.message : String(error),
						});
						return undefined;
					}
				},
				storeFrame: async (bytes, frame) => {
					const stored = await input.media.store({
						bytes,
						kind: "image",
						metadata: { derivedFrom: "video", frameIndex: frame.index },
						mimeType: frame.mimeType,
						source: "channel",
					});
					return { mediaId: stored.id, sha256: stored.sha256 };
				},
			}),
		);
	}
	return pluginBindings;
}
