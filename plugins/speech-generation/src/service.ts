import type {
	SpeechAutoReplyMode,
	SpeechLanguage,
	SpeechOutputFormat,
	VoiceProfile,
	VoiceReferenceClip,
} from "@tsukaima/contracts";
import {
	MEDIA_ROUTING_POLICIES_BINDING,
	MEDIA_USAGE_RECORDER_BINDING,
	MODEL_CAPABILITIES,
	PERSONA_VOICE_RESOLVER_BINDING,
	type PluginContext,
	type PluginMediaRecord,
	type PluginMediaUsagePort,
	type PluginPersonaVoiceResolverPort,
	type PluginRoutingPoliciesPort,
	type PluginStagedMediaFile,
} from "@tsukaima/sdk";
import {
	HOST_MODELS_BACKEND_ID,
	type SpeechBackendConfig,
	type SpeechGenerationConfig,
} from "./config.ts";
import { fishAudioSpeechDriver } from "./drivers/fish-audio.ts";
import { gptSovitsSpeechDriver } from "./drivers/gpt-sovits.ts";
import { indexTtsSpeechDriver } from "./drivers/indextts.ts";
import {
	createModelRegistrySpeechDriver,
	openAiCompatibleSpeechDriver,
} from "./drivers/openai-speech.ts";
import type { ResolvedReferenceAudio, SpeechBackendDriver, SpeechFetch } from "./drivers/types.ts";
import type { VoiceProfileStore } from "./profile-store.ts";
import type { ReferenceAudioIngress } from "./ref-ingress.ts";
import { prepareSpeechScript, type PreparedSpeechSkipReason } from "./script-sanitizer.ts";

export type VoiceResolutionSource =
	| "tool-override"
	| "conversation-binding"
	| "persona-binding"
	| "plugin-default"
	| "unassigned";

export interface ResolvedVoiceTarget {
	readonly autoReplyMode: SpeechAutoReplyMode;
	readonly backend: SpeechBackendConfig;
	readonly defaultEmotion?: string | undefined;
	readonly personaId?: string | undefined;
	readonly personaName?: string | undefined;
	readonly profile?: VoiceProfile | undefined;
	readonly source: VoiceResolutionSource;
	readonly speed: number;
}

export interface SpeechSynthesizeJobInput {
	readonly backendId?: string | undefined;
	readonly conversationId?: string | undefined;
	readonly emotion?: string | undefined;
	readonly format?: SpeechOutputFormat | undefined;
	readonly isAutoReply?: boolean | undefined;
	readonly language?: SpeechLanguage | undefined;
	readonly modelId?: string | undefined;
	readonly providerId?: string | undefined;
	readonly signal?: AbortSignal | undefined;
	readonly speed?: number | undefined;
	readonly text: string;
	readonly voice?: string | undefined;
	readonly voiceProfileId?: string | undefined;
}

export type SpeechSynthesizeOutcome =
	| {
			readonly audio: Uint8Array;
			readonly backendId: string;
			readonly durationMs?: number | undefined;
			readonly emotion?: string | undefined;
			readonly media: PluginMediaRecord;
			readonly mimeType: string;
			readonly modelId: string;
			readonly personaId?: string | undefined;
			readonly profileId?: string | undefined;
			readonly providerId: string;
			readonly sanitizedText: string;
			readonly skipped: false;
			readonly source: VoiceResolutionSource;
	  }
	| {
			readonly reason: PreparedSpeechSkipReason;
			readonly skipped: true;
	  };

export class SpeechSynthesizerService {
	readonly #context: PluginContext;
	readonly #drivers: ReadonlyMap<SpeechBackendConfig["driver"], SpeechBackendDriver>;
	readonly #fetchImpl: SpeechFetch;
	readonly #getConfig: () => SpeechGenerationConfig;
	readonly #refIngress: ReferenceAudioIngress;
	readonly #store: VoiceProfileStore;

	constructor(options: {
		readonly context: PluginContext;
		readonly fetchImpl?: SpeechFetch | undefined;
		readonly getConfig: () => SpeechGenerationConfig;
		readonly refIngress: ReferenceAudioIngress;
		readonly store: VoiceProfileStore;
	}) {
		this.#context = options.context;
		this.#getConfig = options.getConfig;
		this.#store = options.store;
		this.#refIngress = options.refIngress;
		this.#fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));

		const routingPort = options.context.dependencies?.get<PluginRoutingPoliciesPort>(
			MEDIA_ROUTING_POLICIES_BINDING,
		);
		const modelRegistryDriver = createModelRegistrySpeechDriver({
			models: options.context.models,
			routingPolicies: () => routingPort?.list() ?? [],
		});
		this.#drivers = new Map<SpeechBackendConfig["driver"], SpeechBackendDriver>([
			["fish-audio", fishAudioSpeechDriver],
			["gpt-sovits", gptSovitsSpeechDriver],
			["indextts", indexTtsSpeechDriver],
			["model-registry", modelRegistryDriver],
			["openai-compatible", openAiCompatibleSpeechDriver],
		]);
	}

	/**
	 * Resolve the effective `VoiceProfile`, TTS backend, speaking speed, and auto-reply policy
	 * through the 4-tier cascade:
	 *   1. Explicit tool override (`voiceProfileId` / `backendId`)
	 *   2. Per-conversation voice binding (`conversation_voice_bindings`)
	 *   3. Active Persona voice binding (`PERSONA_VOICE_RESOLVER_BINDING`)
	 *   4. Plugin default `defaultVoiceProfileId` & `defaultBackendId`
	 */
	async resolveTarget(input: {
		readonly backendId?: string | undefined;
		readonly conversationId?: string | undefined;
		readonly speed?: number | undefined;
		readonly voiceProfileId?: string | undefined;
	}): Promise<ResolvedVoiceTarget> {
		const config = this.#getConfig();
		const personaResolver = this.#context.dependencies?.get<PluginPersonaVoiceResolverPort>(
			PERSONA_VOICE_RESOLVER_BINDING,
		);
		const personaResolved =
			input.conversationId !== undefined && personaResolver !== undefined
				? await personaResolver.resolveForConversation(input.conversationId).catch(() => undefined)
				: undefined;
		let convBinding =
			input.conversationId !== undefined
				? await this.#store.getConversationBinding(input.conversationId)
				: undefined;
		if (
			convBinding === undefined &&
			input.conversationId !== undefined &&
			this.#context.conversations !== undefined
		) {
			const summary = await this.#context.conversations
				.get(input.conversationId)
				.catch(() => undefined);
			if (summary !== undefined) {
				convBinding =
					(await this.#store.getConversationBinding(summary.id)) ??
					(await this.#store.getConversationBinding(summary.durableConversationId));
			}
		}

		let profile: VoiceProfile | undefined;
		let source: VoiceResolutionSource = "unassigned";

		if (input.voiceProfileId !== undefined && input.voiceProfileId.trim().length > 0) {
			profile = await this.#store.getProfile(input.voiceProfileId.trim());
			if (profile === undefined) {
				throw new Error(`VoiceProfile "${input.voiceProfileId}" was not found`);
			}
			source = "tool-override";
		} else if (convBinding !== undefined) {
			profile = await this.#store.getProfile(convBinding.voiceProfileId);
			if (profile !== undefined) source = "conversation-binding";
		}
		if (
			profile === undefined &&
			personaResolved?.voice?.voiceProfileId !== undefined &&
			personaResolved.voice.voiceProfileId !== null
		) {
			profile = await this.#store.getProfile(personaResolved.voice.voiceProfileId);
			if (profile !== undefined) source = "persona-binding";
		}
		if (profile === undefined && config.defaultVoiceProfileId.length > 0) {
			profile = await this.#store.getProfile(config.defaultVoiceProfileId);
			if (profile !== undefined) source = "plugin-default";
		}

		const convAuto = convBinding?.autoReplyMode;
		const personaAuto = personaResolved?.voice?.autoReplyMode;
		const autoReplyMode: SpeechAutoReplyMode =
			convAuto !== undefined && convAuto !== "inherit"
				? convAuto
				: personaAuto !== undefined && personaAuto !== "inherit"
					? personaAuto
					: config.autoReplyMode;

		const backend = this.#selectBackend(config, input.backendId, profile);
		const speed = input.speed ?? personaResolved?.voice?.speed ?? profile?.defaultSpeed ?? 1;

		return {
			autoReplyMode,
			backend,
			...(personaResolved?.voice?.defaultEmotion === undefined
				? {}
				: { defaultEmotion: personaResolved.voice.defaultEmotion }),
			...(personaResolved?.personaId === undefined ? {} : { personaId: personaResolved.personaId }),
			...(personaResolved?.personaName === undefined
				? {}
				: { personaName: personaResolved.personaName }),
			...(profile === undefined ? {} : { profile }),
			source,
			speed,
		};
	}

	async synthesize(input: SpeechSynthesizeJobInput): Promise<SpeechSynthesizeOutcome> {
		if (this.#context.media === undefined) {
			throw new Error("speech-generation requires media.read and media.write permissions");
		}
		const config = this.#getConfig();
		const target = await this.resolveTarget({
			backendId: input.backendId,
			conversationId: input.conversationId,
			speed: input.speed,
			voiceProfileId: input.voiceProfileId,
		});
		const driver = this.#drivers.get(target.backend.driver);
		if (driver === undefined) {
			throw new Error(`Unsupported TTS driver "${target.backend.driver}"`);
		}

		const prepared = prepareSpeechScript({
			explicitEmotion: input.emotion ?? target.defaultEmotion,
			isAutoReply: input.isAutoReply === true,
			maxChars: input.isAutoReply === true ? config.maxAutoReplyChars : config.maxToolChars,
			supportsInlineTags: driver.supportsInlineTags,
			text: input.text,
		});
		if (prepared.skipped) {
			return prepared;
		}

		const stagedCleanup: Array<() => Promise<void>> = [];
		try {
			const primaryRef =
				target.profile?.primaryRef === undefined
					? undefined
					: await this.#hydrateClip(
							target.profile.primaryRef,
							target.backend,
							config,
							stagedCleanup,
						);
			const matchedEmotionClip =
				prepared.emotion !== undefined && target.profile !== undefined
					? target.profile.emotionRefs[prepared.emotion]
					: undefined;
			const emotionRef =
				matchedEmotionClip === undefined
					? undefined
					: await this.#hydrateClip(matchedEmotionClip, target.backend, config, stagedCleanup);

			const format = input.format ?? target.backend.format ?? config.defaultFormat;
			const result = await driver.synthesize({
				backend: target.backend,
				config,
				...(prepared.emotion === undefined ? {} : { emotion: prepared.emotion }),
				...(emotionRef === undefined ? {} : { emotionRef }),
				fetchImpl: this.#fetchImpl,
				format,
				language: input.language ?? "auto",
				...(input.modelId === undefined ? {} : { modelId: input.modelId }),
				...(primaryRef === undefined ? {} : { primaryRef }),
				...(target.profile === undefined ? {} : { profile: target.profile }),
				...(input.providerId === undefined ? {} : { providerId: input.providerId }),
				refIngress: this.#refIngress,
				...(input.signal === undefined ? {} : { signal: input.signal }),
				speed: target.speed,
				store: this.#store,
				text: prepared.text,
				...(input.voice === undefined ? {} : { voice: input.voice }),
			});

			const stored = await this.#context.media.store({
				bytes: result.audio,
				...(result.durationMs === undefined ? {} : { durationMs: result.durationMs }),
				kind: "audio",
				metadata: {
					backendId: target.backend.id,
					driver: target.backend.driver,
					...(prepared.emotion === undefined ? {} : { emotion: prepared.emotion }),
					modelId: result.modelId,
					...(target.profile === undefined ? {} : { voiceProfileId: target.profile.id }),
				},
				mimeType: result.mimeType,
				origin: {
					model: result.modelId,
					origin: "generated",
					parameters: {
						backendId: target.backend.id,
						driver: target.backend.driver,
						...(result.durationMs === undefined ? {} : { durationMs: result.durationMs }),
						...(prepared.emotion === undefined ? {} : { emotion: prepared.emotion }),
						...(target.profile === undefined ? {} : { voiceProfileId: target.profile.id }),
					},
					prompt: prepared.text,
					provider: result.providerId,
				},
				source: "generated",
			});

			this.#context.dependencies?.get<PluginMediaUsagePort>(MEDIA_USAGE_RECORDER_BINDING)?.record({
				capability: MODEL_CAPABILITIES.audioTts,
				count: 1,
				modelId: result.modelId,
				providerId: result.providerId,
			});

			return {
				audio: result.audio,
				backendId: target.backend.id,
				...(result.durationMs === undefined ? {} : { durationMs: result.durationMs }),
				...(prepared.emotion === undefined ? {} : { emotion: prepared.emotion }),
				media: stored,
				mimeType: result.mimeType,
				modelId: result.modelId,
				...(target.personaId === undefined ? {} : { personaId: target.personaId }),
				...(target.profile === undefined ? {} : { profileId: target.profile.id }),
				providerId: result.providerId,
				sanitizedText: prepared.text,
				skipped: false,
				source: target.source,
			};
		} finally {
			for (const dispose of stagedCleanup) {
				await dispose().catch(() => undefined);
			}
		}
	}

	#selectBackend(
		config: SpeechGenerationConfig,
		explicitBackendId: string | undefined,
		profile: VoiceProfile | undefined,
	): SpeechBackendConfig {
		const enabledBackends = config.backends.filter((backend) => backend.enabled);
		if (explicitBackendId !== undefined && explicitBackendId.trim().length > 0) {
			const hit = enabledBackends.find((backend) => backend.id === explicitBackendId.trim());
			if (hit === undefined) {
				throw new Error(`TTS backend "${explicitBackendId}" is not configured or enabled`);
			}
			return hit;
		}
		if (profile?.preferredBackendId !== undefined) {
			const hit = enabledBackends.find((backend) => backend.id === profile.preferredBackendId);
			if (hit !== undefined) return hit;
		}
		if (profile !== undefined) {
			const bindingBackendId =
				(profile.preferredDriver === "indextts"
					? profile.providerBindings.indextts?.backendId
					: profile.preferredDriver === "gpt-sovits"
						? profile.providerBindings.gptSovits?.backendId
						: profile.preferredDriver === "fish-audio"
							? profile.providerBindings.fishAudio?.backendId
							: profile.providerBindings.openai?.backendId) ?? undefined;
			if (bindingBackendId !== undefined) {
				const hit = enabledBackends.find((backend) => backend.id === bindingBackendId);
				if (hit !== undefined) return hit;
			}
			if (profile.preferredDriver !== undefined) {
				const byDriver = enabledBackends.find(
					(backend) => backend.driver === profile.preferredDriver,
				);
				if (byDriver !== undefined) return byDriver;
			}
		}
		const defaultHit = enabledBackends.find((backend) => backend.id === config.defaultBackendId);
		if (defaultHit !== undefined) return defaultHit;
		const hostFallback = enabledBackends.find((backend) => backend.id === HOST_MODELS_BACKEND_ID);
		if (hostFallback !== undefined) return hostFallback;
		if (enabledBackends[0] !== undefined) return enabledBackends[0];
		throw new Error("No TTS backend is enabled in speech-generation settings");
	}

	async #hydrateClip(
		clip: VoiceReferenceClip,
		backend: SpeechBackendConfig,
		config: SpeechGenerationConfig,
		stagedCleanup: Array<() => Promise<void>>,
	): Promise<ResolvedReferenceAudio> {
		const media = this.#context.media!;
		const record =
			(await media.findById(clip.mediaId)) ??
			(clip.sha256 === undefined ? undefined : await media.findBySha(clip.sha256));
		if (record === undefined) {
			throw new Error(`Reference audio media "${clip.mediaId}" was not found in MediaService`);
		}
		const bytes = await media.readBytes(record.id);
		const mimeType = record.mimeType || clip.mimeType || "audio/wav";
		const signedUrl = this.#refIngress.issueSignedUrl({
			mediaId: record.id,
			mimeType,
			ttlSeconds: config.refUrlTtlSeconds,
		});
		let staged: PluginStagedMediaFile | undefined;
		if (backend.sharedRefMode === "local-stage" && media.stageToTempFile !== undefined) {
			staged = await media.stageToTempFile(record.id);
			stagedCleanup.push(() => staged!.cleanup());
		}
		return {
			bytes,
			clip,
			mimeType,
			sha256: record.sha256,
			...(signedUrl === undefined ? {} : { signedUrl }),
			...(staged === undefined ? {} : { stagedPath: staged.filePath }),
		};
	}
}
