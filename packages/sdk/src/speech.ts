import type { PersonaVoiceBinding } from "@tsukaima/contracts";
import { MODEL_CAPABILITIES } from "./model-capabilities.ts";
import type { PluginModelDescriptor, PluginModelProvider } from "./types.ts";

import type {
	PluginSpeechSynthesizeRequest,
	PluginSpeechSynthesizeResult,
} from "./speech-types.ts";

export type {
	PluginSpeechReferenceAudio,
	PluginSpeechSynthesizePort,
	PluginSpeechSynthesizeRequest,
	PluginSpeechSynthesizeResult,
} from "./speech-types.ts";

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
