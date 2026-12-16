import type { SpeechOutputFormat } from "@tsukaima/contracts";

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
