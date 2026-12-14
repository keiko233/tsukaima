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
	MODEL_CAPABILITIES,
	PERSONA_VOICE_RESOLVER_BINDING,
	type PluginMediaUsagePort,
	type PluginPersonaVoiceResolverPort,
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
import type { ConversationPolicyService } from "../services/conversation-policy.ts";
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
	readonly conversationPolicy?: ConversationPolicyService | undefined;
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
		sshHomeDir: join(input.config.dataDir, "device-control", "ssh"),
	});
	pluginBindings.set(MEMORY_SERVICE_BINDING, input.memory);
	pluginBindings.set(CHAT_HISTORY_SERVICE_BINDING, input.chatHistory);
	pluginBindings.set(SOCIAL_PROFILE_BINDING, input.socialProfiles);

	const mediaRoutingPolicies: PluginRoutingPoliciesPort = {
		list: () => input.routingPolicies(),
	};
	const mediaUsageRecorder: PluginMediaUsagePort = {
		record: (usage) => {
			const kind = usage.capability.startsWith("video")
				? "video"
				: usage.capability.startsWith("audio")
					? "audio"
					: "image";
			input.modelUsageLedger.recordUsage({
				...usage,
				kind,
			});
		},
	};
	if (
		!pluginBindings.has(PERSONA_VOICE_RESOLVER_BINDING) &&
		input.conversationPolicy !== undefined
	) {
		const policy = input.conversationPolicy;
		const personaVoiceResolver: PluginPersonaVoiceResolverPort = {
			resolveForConversation: async (conversationId) => {
				const persona = await policy.personaForDurableConversation(conversationId);
				if (persona === undefined) return undefined;
				return {
					personaId: persona.id,
					personaName: persona.name,
					personaPrompt: persona.prompt,
					...(persona.voice === undefined ? {} : { voice: persona.voice }),
				};
			},
		};
		pluginBindings.set(PERSONA_VOICE_RESOLVER_BINDING, personaVoiceResolver);
	}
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
				readonly channelRef?: string;
				readonly durationMs?: number;
				readonly mimeType?: string;
				readonly sourceUrl?: string;
			}) => {
				let audioBytes = audioInput.audio;
				if (audioBytes === undefined) {
					const channel = input.channels
						.list()
						.find(
							(adapter) => adapter.kind === ONEBOT_CHANNEL_KIND && adapter.fetchMedia !== undefined,
						);
					if (channel?.fetchMedia !== undefined) {
						try {
							const fetched = await channel.fetchMedia({
								...(audioInput.channelRef === undefined
									? {}
									: { channelRef: audioInput.channelRef }),
								...(audioInput.durationMs === undefined
									? {}
									: { durationMs: audioInput.durationMs }),
								...(audioInput.mimeType === undefined ? {} : { mimeType: audioInput.mimeType }),
								...(audioInput.sourceUrl === undefined ? {} : { sourceUrl: audioInput.sourceUrl }),
								type: "audio",
							});
							if (fetched !== undefined && fetched.byteLength > 0) audioBytes = fetched;
						} catch (error) {
							input.runtimeLog.debug("OneBot audio bytes unavailable through channel", {
								error: error instanceof Error ? error.message : String(error),
							});
						}
					}
				}
				if (
					audioBytes === undefined &&
					audioInput.sourceUrl !== undefined &&
					/^https?:\/\//iu.test(audioInput.sourceUrl)
				) {
					try {
						const stored = await input.media.storeFromUrl(audioInput.sourceUrl, {
							kind: "audio",
							source: "channel",
						});
						audioBytes = await input.media.readBytes(stored.sha256);
					} catch (error) {
						input.runtimeLog.debug("OneBot audio URL could not be fetched for transcription", {
							error: error instanceof Error ? error.message : String(error),
						});
					}
				}
				if (audioBytes === undefined || audioBytes.byteLength === 0) return undefined;

				const providers = input.pluginHost().modelProviders();
				const byId = new Map(providers.map((provider) => [provider.id, provider]));
				const policy = input
					.routingPolicies()
					.find((entry) => entry.capability === MODEL_CAPABILITIES.audioTranscribe);
				const targets: Array<{
					readonly modelId?: string;
					readonly provider: (typeof providers)[number];
				}> = [];
				const seen = new Set<string>();
				const pushTarget = (
					provider: (typeof providers)[number] | undefined,
					modelId?: string,
				): void => {
					if (provider === undefined) return;
					if (provider.transcribeAudio === undefined && provider.audioTranscribe === undefined) {
						return;
					}
					const key = `${provider.id}\0${modelId ?? ""}`;
					if (seen.has(key)) return;
					seen.add(key);
					targets.push(modelId === undefined ? { provider } : { modelId, provider });
				};
				if (policy !== undefined) {
					pushTarget(byId.get(policy.primary.providerId), policy.primary.modelId);
					for (const fb of policy.fallbacks ?? []) {
						pushTarget(byId.get(fb.providerId), fb.modelId);
					}
				}
				for (const provider of providers) {
					if (![...seen].some((key) => key.startsWith(`${provider.id}\0`))) {
						pushTarget(provider);
					}
				}

				for (const target of targets) {
					try {
						if ((await target.provider.isConfigured?.()) === false) continue;
						const req = {
							audio: audioBytes,
							...(target.modelId === undefined ? {} : { modelId: target.modelId }),
							...(audioInput.mimeType === undefined ? {} : { mimeType: audioInput.mimeType }),
						};
						const result =
							target.provider.transcribeAudio !== undefined
								? await target.provider.transcribeAudio(req)
								: await target.provider.audioTranscribe!.transcribeAudio(req);
						const text = result.text.trim();
						if (text.length > 0) {
							input.modelUsageLedger.recordUsage({
								capability: MODEL_CAPABILITIES.audioTranscribe,
								count: 1,
								kind: "audio",
								modelId: result.modelId,
								providerId: result.providerId,
							});
							return text;
						}
					} catch (error) {
						input.runtimeLog.debug("OneBot audio transcription failed; degrading gracefully", {
							error: error instanceof Error ? error.message : String(error),
							...(target.modelId === undefined ? {} : { modelId: target.modelId }),
							providerId: target.provider.id,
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
