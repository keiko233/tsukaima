import {
	personaAutoVoiceModeSchema,
	voiceProfileUpsertInputSchema,
	type ConversationVoiceBinding,
	type SpeechAutoReplyMode,
	type SpeechOutputFormat,
	type VoiceProfile,
} from "@tsukaima/contracts";
import { MODEL_CAPABILITIES, type PluginContext } from "@tsukaima/sdk";
import {
	toPublicSpeechBackend,
	type SpeechBackendPublicSummary,
	type SpeechGenerationConfig,
} from "./config.ts";
import type { VoiceProfileStore } from "./profile-store.ts";
import type { RealtimeVoiceStreamGateway } from "./realtime-stream.ts";
import type { ReferenceAudioIngress } from "./ref-ingress.ts";
import type { SpeechSynthesizerService } from "./service.ts";
import { decodeBase64AudioPayload, type SpeechTranscribeService } from "./transcribe.ts";

export interface SpeechGenerationSnapshot {
	readonly autoReplyMode: SpeechAutoReplyMode;
	readonly backends: readonly SpeechBackendPublicSummary[];
	readonly conversationBindings: readonly ConversationVoiceBinding[];
	readonly defaultBackendId: string;
	readonly defaultFormat: SpeechOutputFormat;
	readonly defaultVoiceProfileId: string;
	readonly enabled: boolean;
	readonly profiles: readonly VoiceProfile[];
	readonly realtimeStreamMounted: boolean;
	readonly realtimeStreamWsPath?: string | undefined;
	readonly refIngressMounted: boolean;
}

function asRecord(input: unknown): Record<string, unknown> {
	return typeof input === "object" && input !== null && !Array.isArray(input)
		? (input as Record<string, unknown>)
		: {};
}

export async function buildSpeechSnapshot(options: {
	readonly config: SpeechGenerationConfig;
	readonly realtimeStream?: RealtimeVoiceStreamGateway | undefined;
	readonly refIngress: ReferenceAudioIngress;
	readonly store: VoiceProfileStore;
}): Promise<SpeechGenerationSnapshot> {
	const [profiles, conversationBindings] = await Promise.all([
		options.store.listProfiles(),
		options.store.listConversationBindings(),
	]);
	return {
		autoReplyMode: options.config.autoReplyMode,
		backends: options.config.backends.map((backend) =>
			toPublicSpeechBackend(backend, options.config),
		),
		conversationBindings,
		defaultBackendId: options.config.defaultBackendId,
		defaultFormat: options.config.defaultFormat,
		defaultVoiceProfileId: options.config.defaultVoiceProfileId,
		enabled: options.config.enabled,
		profiles,
		realtimeStreamMounted: options.realtimeStream?.available ?? false,
		...(options.realtimeStream?.wsPath === undefined
			? {}
			: { realtimeStreamWsPath: options.realtimeStream.wsPath }),
		refIngressMounted: options.refIngress.available,
	};
}

export async function renderSpeechTurnContextHint(options: {
	readonly config: SpeechGenerationConfig;
	readonly context: PluginContext;
	readonly store: VoiceProfileStore;
}): Promise<string | undefined> {
	if (!options.config.enabled) return undefined;
	const enabledBackends = options.config.backends.filter((backend) => backend.enabled);
	if (enabledBackends.length === 0) return undefined;

	const hostTtsModels = await options.context.models
		.listModels({ capability: MODEL_CAPABILITIES.audioTts })
		.catch(() => []);
	const nonHostBackends = enabledBackends.filter((backend) => backend.driver !== "model-registry");
	if (hostTtsModels.length === 0 && nonHostBackends.length === 0) return undefined;

	const profiles = await options.store.listProfiles().catch(() => []);
	const lines: string[] = [
		"Voice synthesis available via tool_search (load and call generate_speech when the user asks you to speak, send a voice message, or read aloud; active Persona VoiceProfiles bind automatically without passing voiceProfileId):",
	];
	for (const backend of nonHostBackends.slice(0, 4)) {
		lines.push(`- tts backendId="${backend.id}" (${backend.driver}: ${backend.name})`);
	}
	for (const model of hostTtsModels.slice(0, 4)) {
		lines.push(
			`- tts providerId="${model.providerId}", modelId="${model.id}"${model.name ? ` (${model.name})` : ""}`,
		);
	}
	if (profiles.length > 0) {
		const summary = profiles
			.slice(0, 6)
			.map((profile) => `${profile.id} (${profile.name})`)
			.join(", ");
		lines.push(`- voice profiles: ${summary}`);
	}
	const joined = lines.join("\n");
	return joined.length <= 900 ? joined : joined.slice(0, 900);
}

export function registerSpeechRpc(options: {
	readonly context: PluginContext;
	readonly getConfig: () => SpeechGenerationConfig;
	readonly onProfilesChanged?: (() => Promise<void>) | undefined;
	readonly realtimeStream?: RealtimeVoiceStreamGateway | undefined;
	readonly refIngress: ReferenceAudioIngress;
	readonly store: VoiceProfileStore;
	readonly synthesizer: SpeechSynthesizerService;
	readonly transcriber?: SpeechTranscribeService | undefined;
}): void {
	const { context, getConfig, realtimeStream, refIngress, store, synthesizer, transcriber } =
		options;

	context.rpc.register("snapshot", async () => {
		return await buildSpeechSnapshot({ config: getConfig(), realtimeStream, refIngress, store });
	});

	context.rpc.register("turnContext", async () => {
		const text = await renderSpeechTurnContextHint({ config: getConfig(), context, store });
		return { text: text ?? null };
	});

	context.rpc.register("profiles.list", async () => {
		return await store.listProfiles();
	});

	context.rpc.register("profiles.upsert", async (rawInput) => {
		const parsed = voiceProfileUpsertInputSchema.parse(rawInput);
		const profile = await store.upsertProfile(parsed);
		await options.onProfilesChanged?.();
		return {
			profile,
			snapshot: await buildSpeechSnapshot({
				config: getConfig(),
				realtimeStream,
				refIngress,
				store,
			}),
		};
	});

	context.rpc.register("profiles.delete", async (rawInput) => {
		const record = asRecord(rawInput);
		const id = typeof record.id === "string" ? record.id.trim() : "";
		if (id.length === 0) throw new Error("VoiceProfile id is required");
		const deleted = await store.deleteProfile(id);
		await options.onProfilesChanged?.();
		return {
			deleted,
			snapshot: await buildSpeechSnapshot({
				config: getConfig(),
				realtimeStream,
				refIngress,
				store,
			}),
		};
	});

	context.rpc.register("refs.uploadBase64", async (rawInput) => {
		if (context.media === undefined) {
			throw new Error("MediaService is unavailable in speech-generation context");
		}
		const record = asRecord(rawInput);
		const base64 = typeof record.base64 === "string" ? record.base64 : "";
		if (base64.trim().length === 0) throw new Error("base64 audio payload is required");
		const decoded = decodeBase64AudioPayload(base64);
		if (decoded.bytes.byteLength === 0) throw new Error("Decoded reference audio is empty");
		if (decoded.bytes.byteLength > 25 * 1024 * 1024) {
			throw new Error("Reference audio clip exceeds 25 MB limit");
		}
		const explicitMime =
			typeof record.mimeType === "string" && record.mimeType.trim().length > 0
				? record.mimeType.trim()
				: undefined;
		const mimeType = explicitMime ?? decoded.detectedMime ?? "audio/wav";
		const stored = await context.media.store({
			bytes: decoded.bytes,
			kind: "audio",
			metadata: {
				...(typeof record.fileName === "string" ? { fileName: record.fileName } : {}),
				purpose: "voice-reference",
			},
			mimeType,
			origin: {
				origin: "uploaded",
				parameters: {
					...(typeof record.fileName === "string" ? { fileName: record.fileName } : {}),
					purpose: "voice-reference",
				},
			},
			source: "webui",
		});
		return {
			mediaId: stored.id,
			mimeType: stored.mimeType,
			sha256: stored.sha256,
			sizeBytes: stored.sizeBytes,
		};
	});

	context.rpc.register("bindings.listConversations", async () => {
		return await store.listConversationBindings();
	});

	context.rpc.register("bindings.setConversation", async (rawInput) => {
		const record = asRecord(rawInput);
		const conversationId =
			typeof record.conversationId === "string" ? record.conversationId.trim() : "";
		if (conversationId.length === 0) throw new Error("conversationId is required");
		const voiceProfileId =
			typeof record.voiceProfileId === "string" && record.voiceProfileId.trim().length > 0
				? record.voiceProfileId.trim()
				: null;
		const modeParsed =
			record.autoReplyMode === undefined
				? undefined
				: personaAutoVoiceModeSchema.safeParse(record.autoReplyMode);
		const binding = await store.setConversationBinding({
			...(modeParsed?.success ? { autoReplyMode: modeParsed.data } : {}),
			conversationId,
			voiceProfileId,
		});
		return {
			binding,
			snapshot: await buildSpeechSnapshot({
				config: getConfig(),
				realtimeStream,
				refIngress,
				store,
			}),
		};
	});

	context.rpc.register("backends.listModels", async () => {
		const config = getConfig();
		const hostModels = await context.models
			.listModels({ capability: MODEL_CAPABILITIES.audioTts })
			.catch(() => []);
		return {
			backends: config.backends.map((backend) => toPublicSpeechBackend(backend, config)),
			hostModels,
		};
	});

	context.rpc.register("synthesizePreview", async (rawInput) => {
		const record = asRecord(rawInput);
		const text = typeof record.text === "string" ? record.text.trim() : "";
		if (text.length === 0) throw new Error("Preview text is required");
		const outcome = await synthesizer.synthesize({
			...(typeof record.backendId === "string" && record.backendId.trim().length > 0
				? { backendId: record.backendId.trim() }
				: {}),
			...(typeof record.emotion === "string" && record.emotion.trim().length > 0
				? { emotion: record.emotion.trim() }
				: {}),
			isAutoReply: false,
			...(typeof record.speed === "number" && Number.isFinite(record.speed)
				? { speed: record.speed }
				: {}),
			text,
			...(typeof record.voice === "string" && record.voice.trim().length > 0
				? { voice: record.voice.trim() }
				: {}),
			...(typeof record.voiceProfileId === "string" && record.voiceProfileId.trim().length > 0
				? { voiceProfileId: record.voiceProfileId.trim() }
				: {}),
		});
		if (outcome.skipped) {
			throw new Error(`Preview text could not be synthesized (${outcome.reason})`);
		}
		return {
			backendId: outcome.backendId,
			...(outcome.durationMs === undefined ? {} : { durationMs: outcome.durationMs }),
			...(outcome.emotion === undefined ? {} : { emotion: outcome.emotion }),
			mediaId: outcome.media.id,
			mediaUrl: `/media/${encodeURIComponent(outcome.media.id)}`,
			mimeType: outcome.mimeType,
			modelId: outcome.modelId,
			...(outcome.profileId === undefined ? {} : { profileId: outcome.profileId }),
			providerId: outcome.providerId,
			sanitizedText: outcome.sanitizedText,
			source: outcome.source,
		};
	});

	context.rpc.register("transcribe", async (rawInput) => {
		if (transcriber === undefined) {
			throw new Error("SpeechTranscribeService is unavailable");
		}
		const record = asRecord(rawInput);
		const base64 = typeof record.base64 === "string" ? record.base64 : "";
		if (base64.trim().length === 0) throw new Error("base64 audio payload is required");
		const decoded = decodeBase64AudioPayload(base64);
		const explicitMime =
			typeof record.mimeType === "string" && record.mimeType.trim().length > 0
				? record.mimeType.trim()
				: undefined;
		const outcome = await transcriber.transcribe({
			allowUnconfigured: record.allowUnconfigured === true,
			audio: decoded.bytes,
			...(typeof record.durationMs === "number" && Number.isFinite(record.durationMs)
				? { durationMs: record.durationMs }
				: {}),
			...(typeof record.fileName === "string" ? { fileName: record.fileName } : {}),
			mimeType: explicitMime ?? decoded.detectedMime ?? "audio/wav",
			...(typeof record.modelId === "string" && record.modelId.trim().length > 0
				? { modelId: record.modelId.trim() }
				: {}),
			...(typeof record.providerId === "string" && record.providerId.trim().length > 0
				? { providerId: record.providerId.trim() }
				: {}),
			storeMedia: record.storeMedia === true,
		});
		return {
			...(outcome.durationMs === undefined ? {} : { durationMs: outcome.durationMs }),
			...(outcome.language === undefined ? {} : { language: outcome.language }),
			...(outcome.media === undefined
				? {}
				: {
						mediaId: outcome.media.id,
						mediaUrl: `/media/${encodeURIComponent(outcome.media.id)}`,
						sha256: outcome.media.sha256,
						sizeBytes: outcome.media.sizeBytes,
					}),
			mimeType: outcome.mimeType,
			...(outcome.modelId === undefined ? {} : { modelId: outcome.modelId }),
			...(outcome.providerId === undefined ? {} : { providerId: outcome.providerId }),
			text: outcome.text,
			transcribed: outcome.transcribed,
		};
	});

	context.rpc.register("tokens.list", async () => {
		if (context.ingress === undefined) return [];
		return await context.ingress.listTokens();
	});

	context.rpc.register("tokens.issue", async (rawInput) => {
		if (context.ingress === undefined) {
			throw new Error("Plugin ingress token registry is unavailable");
		}
		const record = asRecord(rawInput);
		const name = typeof record.name === "string" ? record.name.trim() : "";
		if (name.length === 0) throw new Error("Token name is required");
		const expiresInDays =
			typeof record.expiresInDays === "number" && Number.isFinite(record.expiresInDays)
				? Math.max(1, Math.min(3650, Math.trunc(record.expiresInDays)))
				: undefined;
		return await context.ingress.issueToken({
			...(expiresInDays === undefined ? {} : { expiresInDays }),
			name,
		});
	});

	context.rpc.register("tokens.revoke", async (rawInput) => {
		if (context.ingress === undefined) return { revoked: false };
		const record = asRecord(rawInput);
		const tokenId = typeof record.tokenId === "string" ? record.tokenId.trim() : "";
		if (tokenId.length === 0) throw new Error("tokenId is required");
		const revoked = await context.ingress.revokeToken(tokenId);
		return { revoked };
	});
}
