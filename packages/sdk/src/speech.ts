import type { PersonaVoiceBinding, SpeechOutputFormat } from "@tsukaima/contracts";
import { MODEL_CAPABILITIES } from "./model-capabilities.ts";
import type { PluginModelDescriptor, PluginModelProvider } from "./types.ts";

/** Zero-shot speaker or emotion reference clip passed to a speech synthesis provider. */
export interface PluginSpeechReferenceAudio {
	readonly audio: Uint8Array;
	readonly language?: string | undefined;
	readonly mimeType: string;
	readonly promptText?: string | undefined;
	readonly sha256?: string | undefined;
}

/** Canonical text-to-speech synthesis request routed through `PluginModelRegistry`. */
export interface PluginSpeechSynthesizeRequest {
	/** Optional emotion label (e.g. `happy`, `sad`, `whisper`). */
	readonly emotion?: string | undefined;
	/** Optional dedicated emotion reference clip for decoupled engines such as IndexTTS-2. */
	readonly emotionReferenceAudio?: PluginSpeechReferenceAudio | undefined;
	/** Preferred output container/codec (`mp3` by default on OpenAI-compatible APIs). */
	readonly format?: SpeechOutputFormat | undefined;
	/** Free-form prosody/style instructions (used by `gpt-4o-mini-tts` and instruction-aware models). */
	readonly instructions?: string | undefined;
	/** Target spoken language hint (`auto`, `zh`, `en`, `ja`, `yue`, `ko`). */
	readonly language?: string | undefined;
	/** Target model identifier on the provider. */
	readonly modelId?: string | undefined;
	/** Target provider identifier. */
	readonly providerId?: string | undefined;
	/** Zero-shot speaker reference audio clips (used by SiliconFlow, IndexTTS, GPT-SoVITS, Fish Audio). */
	readonly referenceAudios?: readonly PluginSpeechReferenceAudio[] | undefined;
	readonly signal?: AbortSignal | undefined;
	/** Speaking rate multiplier (`1.0` = normal). */
	readonly speed?: number | undefined;
	/** Sanitized spoken script to synthesize. */
	readonly text: string;
	/** Provider-specific preset voice name or uploaded voice URI (`alloy`, `anna`, `speech:...`). */
	readonly voice?: string | undefined;
}

export interface PluginSpeechSynthesizeResult {
	readonly audio: Uint8Array;
	readonly durationMs?: number | undefined;
	readonly mimeType: string;
	readonly modelId: string;
	readonly providerId: string;
	readonly sampleRate?: number | undefined;
}

export interface PluginSpeechSynthesizePort {
	synthesizeSpeech(
		request: PluginSpeechSynthesizeRequest,
	): Promise<PluginSpeechSynthesizeResult> | PluginSpeechSynthesizeResult;
}

/** Host dependency binding key exposing active Persona voice settings per conversation. */
export const PERSONA_VOICE_RESOLVER_BINDING = "speech-generation.personaVoiceResolver" as const;

export interface PluginResolvedPersonaVoice {
	readonly personaId: string;
	readonly personaName: string;
	readonly personaPrompt?: string | undefined;
	readonly voice?: PersonaVoiceBinding | undefined;
}

export interface PluginPersonaVoiceResolverPort {
	resolveForConversation(conversationId: string): Promise<PluginResolvedPersonaVoice | undefined>;
}

interface SpeechSynthesizeTarget {
	readonly modelId?: string;
	readonly provider: PluginModelProvider;
}

function implementsSpeechSynthesis(provider: PluginModelProvider): boolean {
	return provider.synthesizeSpeech !== undefined || provider.speechSynthesize !== undefined;
}

async function safeListSpeechModels(
	provider: PluginModelProvider,
): Promise<readonly PluginModelDescriptor[]> {
	try {
		return (await provider.listModels?.()) ?? [];
	} catch {
		return [];
	}
}

async function resolveSpeechSynthesizeTarget(
	providers: ReadonlyMap<string, PluginModelProvider>,
	request: PluginSpeechSynthesizeRequest,
): Promise<SpeechSynthesizeTarget> {
	if (request.providerId !== undefined) {
		const provider = providers.get(request.providerId);
		if (provider === undefined) {
			throw new Error(`Model provider ${request.providerId} is not registered`);
		}
		if ((await provider.isConfigured?.()) === false) {
			throw new Error(`Model provider ${request.providerId} is not configured`);
		}
		if (!implementsSpeechSynthesis(provider)) {
			throw new Error(`Model provider ${request.providerId} does not support speech synthesis`);
		}
		if (provider.listModels === undefined) {
			return {
				...(request.modelId === undefined ? {} : { modelId: request.modelId }),
				provider,
			};
		}
		const descriptors = await safeListSpeechModels(provider);
		if (request.modelId !== undefined) {
			const matched = descriptors.find((descriptor) => descriptor.id === request.modelId);
			if (matched === undefined) {
				throw new Error(
					`Model ${request.modelId} is not enabled on provider ${request.providerId}`,
				);
			}
			return { modelId: matched.id, provider };
		}
		const matched = descriptors.find((descriptor) =>
			descriptor.capabilities.includes(MODEL_CAPABILITIES.audioTts),
		);
		return { ...(matched === undefined ? {} : { modelId: matched.id }), provider };
	}

	const configured: PluginModelProvider[] = [];
	for (const provider of providers.values()) {
		if (!implementsSpeechSynthesis(provider)) continue;
		try {
			if ((await provider.isConfigured?.()) === false) continue;
		} catch {
			continue;
		}
		configured.push(provider);
	}

	if (request.modelId !== undefined) {
		for (const provider of configured) {
			const descriptors = await safeListSpeechModels(provider);
			const matched = descriptors.find((descriptor) => descriptor.id === request.modelId);
			if (matched !== undefined) return { modelId: matched.id, provider };
		}
		const fallback = configured.find((provider) => provider.listModels === undefined);
		if (fallback !== undefined) return { modelId: request.modelId, provider: fallback };
		throw new Error(
			`Model ${request.modelId} is not available from any configured speech-synthesis provider`,
		);
	}

	for (const provider of configured) {
		if (provider.listModels === undefined) continue;
		const descriptors = await safeListSpeechModels(provider);
		const matched = descriptors.find((descriptor) =>
			descriptor.capabilities.includes(MODEL_CAPABILITIES.audioTts),
		);
		if (matched !== undefined) return { modelId: matched.id, provider };
	}

	const fallback = configured[0];
	if (fallback === undefined) {
		throw new Error("No configured model provider can synthesize speech");
	}
	return { provider: fallback };
}

/** Runs speech synthesis through a registered provider implementing `synthesizeSpeech`. */
export async function synthesizeSpeechPluginModel(
	providers: ReadonlyMap<string, PluginModelProvider>,
	request: PluginSpeechSynthesizeRequest,
): Promise<PluginSpeechSynthesizeResult> {
	if (request.signal?.aborted === true) {
		throw new Error("Speech synthesis request aborted");
	}
	const { modelId, provider } = await resolveSpeechSynthesizeTarget(providers, request);
	const resolvedRequest: PluginSpeechSynthesizeRequest = {
		...request,
		providerId: provider.id,
		...(modelId === undefined ? {} : { modelId }),
	};
	if (provider.synthesizeSpeech !== undefined) {
		return await provider.synthesizeSpeech(resolvedRequest);
	}
	if (provider.speechSynthesize !== undefined) {
		return await provider.speechSynthesize.synthesizeSpeech(resolvedRequest);
	}
	throw new Error(`Model provider ${provider.id} does not support speech synthesis`);
}
