import { fileURLToPath } from "node:url";
import type { MessagePart } from "@tsukaima/contracts";
import type { PluginContext, TsukaimaPlugin } from "@tsukaima/sdk";
import { parseSpeechGenerationConfig, type SpeechGenerationConfig } from "./config.ts";
import { clearGptSovitsWeightCache } from "./drivers/gpt-sovits.ts";
import { speechGenerationManifest } from "./manifest.ts";
import { VoiceProfileStore } from "./profile-store.ts";
import { RealtimeVoiceStreamGateway } from "./realtime-stream.ts";
import { ReferenceAudioIngress } from "./ref-ingress.ts";
import { registerSpeechRpc } from "./rpc.ts";
import { SpeechSynthesizerService } from "./service.ts";
import { registerSpeechTools } from "./tools.ts";
import { SpeechTranscribeService } from "./transcribe.ts";

export {
	BUILTIN_HOST_MODELS_BACKEND,
	HOST_MODELS_BACKEND_ID,
	parseSpeechGenerationConfig,
	speechBackendConfigSchema,
	toPublicSpeechBackend,
	type SpeechBackendConfig,
	type SpeechBackendPublicSummary,
	type SpeechGenerationConfig,
} from "./config.ts";
export {
	GENERATE_SPEECH_MODEL_NAME,
	GENERATE_SPEECH_TOOL,
	SPEECH_BACKENDS_MODELS_RPC,
	SPEECH_BINDINGS_LIST_RPC,
	SPEECH_BINDINGS_SET_RPC,
	SPEECH_GENERATION_PLUGIN_ID,
	SPEECH_PROFILES_DELETE_RPC,
	SPEECH_PROFILES_LIST_RPC,
	SPEECH_PROFILES_UPSERT_RPC,
	SPEECH_REF_INGRESS_SUBPATH,
	SPEECH_STREAM_INGRESS_SUBPATH,
	SPEECH_TOKENS_ISSUE_RPC,
	SPEECH_TOKENS_LIST_RPC,
	SPEECH_TOKENS_REVOKE_RPC,
	SPEECH_REFS_UPLOAD_RPC,
	SPEECH_SNAPSHOT_RPC,
	SPEECH_SYNTHESIZE_PREVIEW_RPC,
	SPEECH_TRANSCRIBE_RPC,
	SPEECH_TURN_CONTEXT_RPC,
	speechGenerationManifest,
} from "./manifest.ts";
export {
	computeWaveformPeaks,
	encodeAudioChannelsToWav,
	encodeInt16PcmToWav,
	parseWavBytes,
	sliceChannelSamples,
	type SlicedAudioClip,
	type WavDecodedAudio,
} from "./audio-wav-trim.ts";
export { VoiceProfileStore } from "./profile-store.ts";
export { RealtimeVoiceStreamGateway } from "./realtime-stream.ts";
export {
	computeInt16Rms,
	RealtimePcmVad,
	type RealtimeVadEvents,
	type RealtimeVadOptions,
} from "./realtime-vad.ts";
export { ReferenceAudioIngress } from "./ref-ingress.ts";
export { IncrementalSentenceSplitter } from "./sentence-splitter.ts";
export { renderSpeechTurnContextHint, type SpeechGenerationSnapshot } from "./rpc.ts";
export {
	prepareSpeechScript,
	type PreparedSpeechScript,
	type PreparedSpeechSkipReason,
} from "./script-sanitizer.ts";
export {
	SpeechSynthesizerService,
	type ResolvedVoiceTarget,
	type SpeechSynthesizeJobInput,
	type SpeechSynthesizeOutcome,
	type VoiceResolutionSource,
} from "./service.ts";
export {
	decodeBase64AudioPayload,
	SpeechTranscribeService,
	type SpeechTranscribeJobInput,
	type SpeechTranscribeOutcome,
} from "./transcribe.ts";

interface SpeechPluginRuntime {
	readonly disposers: Array<() => void>;
}

const runtimes = new WeakMap<PluginContext, SpeechPluginRuntime>();

const MEDIA_PLACEHOLDER_ONLY = /^\s*\[(?:audio|image|video|sticker|file|record)\]\s*$/iu;

async function latestInboundMessageHadAudio(
	context: PluginContext,
	conversationId: string,
): Promise<boolean> {
	if (context.conversations === undefined) return false;
	try {
		const messages = await context.conversations.recentMessages(conversationId, 8);
		const latestInbound = messages.toReversed().find((msg) => msg.direction === "inbound");
		if (latestInbound === undefined) return false;
		if (latestInbound.parts?.some((part) => part.type === "audio") === true) {
			return true;
		}
		return false;
	} catch {
		return false;
	}
}

export const speechGenerationPlugin: TsukaimaPlugin = {
	manifest: speechGenerationManifest,
	rootDir: fileURLToPath(new URL("../", import.meta.url)),
	async setup(context: PluginContext): Promise<void> {
		let currentConfig: SpeechGenerationConfig = parseSpeechGenerationConfig(
			context.settings === undefined ? {} : await context.settings.get(),
		);
		const store = new VoiceProfileStore({
			database: context.database,
			storage: context.storage,
		});
		const refIngress = new ReferenceAudioIngress({
			ingress: context.ingress,
			media: context.media,
		});
		const synthesizer = new SpeechSynthesizerService({
			context,
			getConfig: () => currentConfig,
			refIngress,
			store,
		});
		const transcriber = new SpeechTranscribeService({ context });
		const realtimeStream = new RealtimeVoiceStreamGateway({
			context,
			getConfig: () => currentConfig,
			ingress: context.ingress,
			synthesizer,
			transcriber,
		});

		const recentToolVoiceAtMs = new Map<string, number>();
		const autoVoiceInFlight = new Set<string>();
		const processedEntryIds = new Set<string>();

		const syncStatus = async (): Promise<void> => {
			if (!currentConfig.enabled) {
				refIngress.dispose();
				realtimeStream.dispose();
				context.ui.setStatus({
					code: "status_disabled",
					level: "warning",
					summary: "Disabled",
				});
				return;
			}
			refIngress.mount();
			realtimeStream.mount();
			const profiles = await store.listProfiles().catch(() => []);
			const enabledBackends = currentConfig.backends.filter((b) => b.enabled).length;
			context.ui.setStatus({
				code: "status_ready",
				details: {
					autoReplyMode: currentConfig.autoReplyMode,
					defaultBackendId: currentConfig.defaultBackendId,
					realtimeStreamMounted: realtimeStream.available,
					refIngressMounted: refIngress.available,
				},
				level: "ok",
				metrics: {
					backends: enabledBackends,
					profiles: profiles.length,
				},
				summary: `${enabledBackends} backend(s) · ${profiles.length} voice profile(s)`,
			});
		};

		const disposers: Array<() => void> = [];
		disposers.push(() => refIngress.dispose());
		disposers.push(() => realtimeStream.dispose());
		if (context.settings !== undefined) {
			disposers.push(
				context.settings.onChange((nextRaw) => {
					currentConfig = parseSpeechGenerationConfig(nextRaw);
					void syncStatus();
				}),
			);
		}

		registerSpeechTools({
			context,
			getConfig: () => currentConfig,
			onToolDeliveredVoice: (conversationId) => {
				recentToolVoiceAtMs.set(conversationId, Date.now());
			},
			synthesizer,
		});

		registerSpeechRpc({
			context,
			getConfig: () => currentConfig,
			onProfilesChanged: syncStatus,
			realtimeStream,
			refIngress,
			store,
			synthesizer,
			transcriber,
		});

		disposers.push(
			context.events.on("after.reply", async (rawPayload) => {
				if (!currentConfig.enabled || context.outbound === undefined) return;
				if (typeof rawPayload !== "object" || rawPayload === null) return;
				const payload = rawPayload as {
					readonly deliveryStatus?: unknown;
					readonly entryId?: unknown;
					readonly sessionId?: unknown;
					readonly text?: unknown;
				};
				if (payload.deliveryStatus !== undefined && payload.deliveryStatus !== "sent") return;
				const conversationId =
					typeof payload.sessionId === "string" ? payload.sessionId.trim() : "";
				const text = typeof payload.text === "string" ? payload.text.trim() : "";
				if (conversationId.length === 0 || text.length === 0) return;
				if (MEDIA_PLACEHOLDER_ONLY.test(text)) return;
				if (autoVoiceInFlight.has(conversationId)) return;

				const entryId = typeof payload.entryId === "string" ? payload.entryId : "";
				if (entryId.length > 0) {
					if (processedEntryIds.has(entryId)) return;
					processedEntryIds.add(entryId);
					if (processedEntryIds.size > 512) {
						const oldest = processedEntryIds.values().next().value;
						if (oldest !== undefined) processedEntryIds.delete(oldest);
					}
				}

				const convSummary = await context.conversations?.get(conversationId).catch(() => undefined);
				const durableId = convSummary?.durableConversationId ?? conversationId;
				const lastToolVoice =
					recentToolVoiceAtMs.get(conversationId) ?? recentToolVoiceAtMs.get(durableId);
				if (lastToolVoice !== undefined && Date.now() - lastToolVoice < 8_000) {
					return;
				}

				try {
					const target = await synthesizer.resolveTarget({ conversationId });
					if (target.autoReplyMode === "off") return;
					if (target.autoReplyMode === "mirror-audio") {
						const inboundWasAudio = await latestInboundMessageHadAudio(context, conversationId);
						if (!inboundWasAudio) return;
					}

					autoVoiceInFlight.add(conversationId);
					try {
						const outcome = await synthesizer.synthesize({
							conversationId,
							isAutoReply: true,
							text,
						});
						if (outcome.skipped) return;
						const audioPart: MessagePart = {
							...(outcome.durationMs === undefined ? {} : { durationMs: outcome.durationMs }),
							mediaId: outcome.media.id,
							mimeType: outcome.mimeType,
							sha256: outcome.media.sha256,
							transcript: outcome.sanitizedText,
							transcriptStatus: "ok",
							type: "audio",
						};
						await context.outbound.sendToConversation({
							conversationId: durableId,
							parts: [audioPart],
						});
					} finally {
						autoVoiceInFlight.delete(conversationId);
					}
				} catch (error) {
					context.logger.debug("automatic voice reply skipped after error", {
						conversationId,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}),
		);

		runtimes.set(context, { disposers });
		await syncStatus();
	},
	teardown(context: PluginContext): void {
		const runtime = runtimes.get(context);
		for (const dispose of runtime?.disposers ?? []) {
			try {
				dispose();
			} catch {
				// Best-effort disposer cleanup during plugin shutdown.
			}
		}
		runtimes.delete(context);
		clearGptSovitsWeightCache();
		context.ui.setStatus(null);
	},
};

export default speechGenerationPlugin;
