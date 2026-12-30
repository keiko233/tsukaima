export function computeFloat32Rms(samples: Float32Array): number {
	if (samples.length === 0) return 0;
	let sumSq = 0;
	for (let i = 0; i < samples.length; i += 1) {
		const v = samples[i] ?? 0;
		sumSq += v * v;
	}
	return Math.sqrt(sumSq / samples.length);
}

/**
 * Box-filter resamples mono Float32 WebAudio frames (typically 44.1 kHz or 48 kHz) down to
 * signed 16-bit little-endian PCM at `targetSampleRate` (default 16 kHz).
 */
export function downsampleFloat32ToInt16Pcm(
	input: Float32Array,
	sourceSampleRate: number,
	targetSampleRate = 16_000,
): Int16Array<ArrayBuffer> {
	if (input.length === 0) return new Int16Array(0);
	if (sourceSampleRate <= targetSampleRate) {
		const direct = new Int16Array(input.length);
		for (let i = 0; i < input.length; i += 1) {
			const clamped = Math.max(-1, Math.min(1, input[i] ?? 0));
			direct[i] = clamped < 0 ? Math.round(clamped * 32_768) : Math.round(clamped * 32_767);
		}
		return direct;
	}

	const ratio = sourceSampleRate / targetSampleRate;
	const outLength = Math.max(1, Math.round(input.length / ratio));
	const output = new Int16Array(outLength);
	let offsetIn = 0;

	for (let offsetOut = 0; offsetOut < outLength; offsetOut += 1) {
		const nextOffsetIn = Math.min(input.length, Math.round((offsetOut + 1) * ratio));
		let acc = 0;
		let count = 0;
		for (let i = offsetIn; i < nextOffsetIn; i += 1) {
			acc += input[i] ?? 0;
			count += 1;
		}
		const avg = count > 0 ? acc / count : (input[Math.min(offsetIn, input.length - 1)] ?? 0);
		const clamped = Math.max(-1, Math.min(1, avg));
		output[offsetOut] = clamped < 0 ? Math.round(clamped * 32_768) : Math.round(clamped * 32_767);
		offsetIn = nextOffsetIn;
	}

	return output;
}

export interface SentenceAudioClipHandle {
	play: () => Promise<void>;
	stop: () => void;
}

export type SentenceAudioPlayerFactory = (
	bytes: Uint8Array,
	mimeType: string,
	onEnded: () => void,
) => SentenceAudioClipHandle;

function defaultBrowserPlayerFactory(
	bytes: Uint8Array,
	mimeType: string,
	onEnded: () => void,
): SentenceAudioClipHandle {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	const blob = new Blob([copy], { type: mimeType || "audio/mpeg" });
	const objectUrl = URL.createObjectURL(blob);
	const audio = new Audio(objectUrl);
	let cleaned = false;
	const cleanup = () => {
		if (cleaned) return;
		cleaned = true;
		URL.revokeObjectURL(objectUrl);
	};
	const finish = () => {
		cleanup();
		onEnded();
	};
	audio.addEventListener("ended", finish, { once: true });
	audio.addEventListener("error", finish, { once: true });
	return {
		play: async () => {
			try {
				await audio.play();
			} catch {
				finish();
			}
		},
		stop: () => {
			audio.pause();
			audio.src = "";
			cleanup();
		},
	};
}

/**
 * Plays streamed sentence-level TTS audio chunks sequentially and supports instant (< 5 ms)
 * barge-in flushing when the user starts speaking or taps Interrupt.
 */
export class SentenceAudioQueue {
	readonly #createPlayer: SentenceAudioPlayerFactory;
	readonly #onPlayingChange: ((playing: boolean) => void) | undefined;
	readonly #pending: Array<{ readonly bytes: Uint8Array; readonly mimeType: string }> = [];
	#active: SentenceAudioClipHandle | undefined;
	#disposed = false;

	constructor(options?: {
		readonly createPlayer?: SentenceAudioPlayerFactory;
		readonly onPlayingChange?: (playing: boolean) => void;
	}) {
		this.#createPlayer = options?.createPlayer ?? defaultBrowserPlayerFactory;
		this.#onPlayingChange = options?.onPlayingChange;
	}

	get playing(): boolean {
		return this.#active !== undefined || this.#pending.length > 0;
	}

	enqueue(bytes: Uint8Array, mimeType: string): void {
		if (this.#disposed || bytes.byteLength === 0) return;
		this.#pending.push({ bytes, mimeType });
		if (this.#active === undefined) {
			this.#playNext();
		}
	}

	clear(): void {
		this.#pending.length = 0;
		if (this.#active !== undefined) {
			const current = this.#active;
			this.#active = undefined;
			current.stop();
			this.#onPlayingChange?.(false);
		}
	}

	dispose(): void {
		this.#disposed = true;
		this.clear();
	}

	#playNext(): void {
		if (this.#disposed) return;
		const next = this.#pending.shift();
		if (next === undefined) {
			this.#active = undefined;
			this.#onPlayingChange?.(false);
			return;
		}
		const handle = this.#createPlayer(next.bytes, next.mimeType, () => {
			if (this.#active === handle) {
				this.#active = undefined;
				this.#playNext();
			}
		});
		this.#active = handle;
		this.#onPlayingChange?.(true);
		void handle.play();
	}
}

export interface MicPcmStreamController {
	readonly stop: () => void;
}

export async function startMicPcmStream(options: {
	readonly isMuted: () => boolean;
	readonly onLevel?: (rms: number) => void;
	readonly onPcmChunk: (pcmBytes: Uint8Array<ArrayBuffer>) => void;
	readonly targetSampleRate?: number;
}): Promise<MicPcmStreamController> {
	if (
		typeof navigator === "undefined" ||
		navigator.mediaDevices === undefined ||
		typeof navigator.mediaDevices.getUserMedia !== "function"
	) {
		throw new Error("Microphone capture is unavailable in this browser");
	}
	const stream = await navigator.mediaDevices.getUserMedia({
		audio: {
			autoGainControl: true,
			channelCount: 1,
			echoCancellation: true,
			noiseSuppression: true,
		},
	});
	const AudioCtx =
		globalThis.AudioContext ??
		(globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
	if (AudioCtx === undefined) {
		for (const track of stream.getTracks()) track.stop();
		throw new Error("WebAudio AudioContext is unavailable");
	}

	const ctx = new AudioCtx();
	const source = ctx.createMediaStreamSource(stream);
	const processor = ctx.createScriptProcessor(2048, 1, 1);
	const silentGain = ctx.createGain();
	silentGain.gain.value = 0;
	const targetRate = options.targetSampleRate ?? 16_000;

	processor.onaudioprocess = (event: AudioProcessingEvent) => {
		if (options.isMuted()) {
			options.onLevel?.(0);
			return;
		}
		const channelData = event.inputBuffer.getChannelData(0);
		options.onLevel?.(computeFloat32Rms(channelData));
		const pcm16 = downsampleFloat32ToInt16Pcm(channelData, ctx.sampleRate, targetRate);
		if (pcm16.byteLength > 0) {
			options.onPcmChunk(new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength));
		}
	};

	source.connect(processor);
	processor.connect(silentGain);
	silentGain.connect(ctx.destination);

	let stopped = false;
	return {
		stop: () => {
			if (stopped) return;
			stopped = true;
			processor.onaudioprocess = null;
			try {
				source.disconnect();
				processor.disconnect();
				silentGain.disconnect();
			} catch {}
			for (const track of stream.getTracks()) track.stop();
			void ctx.close().catch(() => {});
		},
	};
}
