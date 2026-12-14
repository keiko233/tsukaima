import type {
	SpeechLanguage,
	SpeechOutputFormat,
	VoiceProfile,
	VoiceReferenceClip,
} from "@tsukaima/contracts";
import type { SpeechBackendConfig, SpeechGenerationConfig } from "../config.ts";
import type { VoiceProfileStore } from "../profile-store.ts";
import type { ReferenceAudioIngress } from "../ref-ingress.ts";

export type SpeechFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface ResolvedReferenceAudio {
	readonly bytes: Uint8Array;
	readonly clip: VoiceReferenceClip;
	readonly mimeType: string;
	readonly sha256?: string | undefined;
	readonly signedUrl?: string | undefined;
	readonly stagedPath?: string | undefined;
}

export interface SpeechDriverSynthesizeInput {
	readonly backend: SpeechBackendConfig;
	readonly config: SpeechGenerationConfig;
	readonly emotion?: string | undefined;
	readonly emotionRef?: ResolvedReferenceAudio | undefined;
	readonly fetchImpl: SpeechFetch;
	readonly format: SpeechOutputFormat;
	readonly language: SpeechLanguage;
	readonly modelId?: string | undefined;
	readonly primaryRef?: ResolvedReferenceAudio | undefined;
	readonly profile?: VoiceProfile | undefined;
	readonly providerId?: string | undefined;
	readonly refIngress: ReferenceAudioIngress;
	readonly signal?: AbortSignal | undefined;
	readonly speed: number;
	readonly store: VoiceProfileStore;
	readonly text: string;
	readonly voice?: string | undefined;
}

export interface SpeechDriverOutput {
	readonly audio: Uint8Array;
	readonly durationMs?: number | undefined;
	readonly mimeType: string;
	readonly modelId: string;
	readonly providerId: string;
}

export interface SpeechBackendDriver {
	readonly kind: SpeechBackendConfig["driver"];
	readonly supportsInlineTags: boolean;
	synthesize(input: SpeechDriverSynthesizeInput): Promise<SpeechDriverOutput>;
}

export const MIME_BY_SPEECH_FORMAT: Readonly<Record<SpeechOutputFormat, string>> = {
	aac: "audio/aac",
	mp3: "audio/mpeg",
	ogg: "audio/ogg",
	opus: "audio/opus",
	wav: "audio/wav",
};

/** Fair FIFO mutex used to serialize stateful remote weight switches (e.g. GPT-SoVITS). */
export class AsyncMutex {
	#locked = false;
	readonly #queue: Array<() => void> = [];

	async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
		await this.#acquire();
		try {
			return await fn();
		} finally {
			this.#release();
		}
	}

	async #acquire(): Promise<void> {
		if (!this.#locked) {
			this.#locked = true;
			return;
		}
		await new Promise<void>((resolve) => {
			this.#queue.push(resolve);
		});
	}

	#release(): void {
		const next = this.#queue.shift();
		if (next !== undefined) {
			next();
			return;
		}
		this.#locked = false;
	}
}

/** Estimate WAV PCM duration from standard RIFF header when available. */
export function estimateAudioDurationMs(bytes: Uint8Array, mimeType: string): number | undefined {
	if (
		(mimeType.includes("wav") ||
			(bytes.byteLength >= 44 &&
				bytes[0] === 0x52 &&
				bytes[1] === 0x49 &&
				bytes[2] === 0x46 &&
				bytes[3] === 0x46)) &&
		bytes.byteLength >= 44
	) {
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const byteRate = view.getUint32(28, true);
		const dataBytes = Math.max(0, bytes.byteLength - 44);
		if (byteRate > 0 && dataBytes > 0) {
			return Math.max(100, Math.round((dataBytes / byteRate) * 1_000));
		}
	}
	return undefined;
}

export function withTimeoutSignal(
	timeoutMs: number,
	upstream?: AbortSignal,
): { readonly cleanup: () => void; readonly signal: AbortSignal } {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new Error("TTS backend timeout")), timeoutMs);
	const onUpstreamAbort = () => controller.abort(upstream?.reason);
	if (upstream?.aborted === true) {
		controller.abort(upstream.reason);
	} else {
		upstream?.addEventListener("abort", onUpstreamAbort, { once: true });
	}
	return {
		cleanup: () => {
			clearTimeout(timer);
			upstream?.removeEventListener("abort", onUpstreamAbort);
		},
		signal: controller.signal,
	};
}
