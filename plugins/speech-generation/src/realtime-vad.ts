export interface RealtimeVadEvents {
	readonly onSpeechEnd: (pcm16: Int16Array, durationMs: number) => void;
	readonly onSpeechStart: (rms: number) => void;
}

export interface RealtimeVadOptions {
	/** Maximum single utterance duration before forced commit (default `30` s). */
	readonly maxUtteranceSeconds?: number | undefined;
	/** Consecutive active frames required before triggering speech start (default `3`). */
	readonly onsetFrames?: number | undefined;
	/** Rolling pre-roll duration preserved before speech onset (default `240` ms). */
	readonly preRollMs?: number | undefined;
	/** Input PCM sample rate in Hz (default `16_000`). */
	readonly sampleRate?: number | undefined;
	/** Silence duration required before committing an active utterance (default `550` ms). */
	readonly silenceHoldMs?: number | undefined;
	/** Normalized `[0..1]` RMS threshold for speech detection (default `0.018`). */
	readonly threshold?: number | undefined;
}

export function computeInt16Rms(samples: Int16Array): number {
	if (samples.length === 0) return 0;
	let sumSq = 0;
	for (let i = 0; i < samples.length; i += 1) {
		const norm = (samples[i] ?? 0) / 32768;
		sumSq += norm * norm;
	}
	return Math.sqrt(sumSq / samples.length);
}

function concatInt16Chunks(chunks: readonly Int16Array[]): Int16Array {
	let total = 0;
	for (const chunk of chunks) total += chunk.length;
	const merged = new Int16Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.length;
	}
	return merged;
}

/**
 * Deterministic server-side Energy/RMS Voice Activity Detector over 16-bit signed LE mono PCM.
 *
 * Slices arbitrary WebSocket binary frame sizes into fixed 20 ms analysis windows, keeps a pre-roll
 * ring buffer so leading consonants are never clipped, and fires `onSpeechStart` immediately on
 * speech onset so the gateway can execute `< 50 ms` barge-in cancellation.
 */
export class RealtimePcmVad {
	readonly #events: RealtimeVadEvents;
	readonly #frameSamples: number;
	readonly #maxUtteranceSamples: number;
	readonly #onsetFrames: number;
	readonly #preRollMaxFrames: number;
	readonly #sampleRate: number;
	readonly #silenceHoldFrames: number;
	readonly #threshold: number;

	#activeChunks: Int16Array[] = [];
	#activeSamples = 0;
	#consecutiveSpeechFrames = 0;
	#consecutiveSilenceFrames = 0;
	#leftoverBytes = new Uint8Array(0);
	#pendingFrame: Int16Array;
	#pendingOffset = 0;
	#preRollQueue: Int16Array[] = [];
	#speaking = false;

	constructor(events: RealtimeVadEvents, options?: RealtimeVadOptions) {
		this.#events = events;
		this.#sampleRate = Math.max(8_000, Math.min(48_000, Math.trunc(options?.sampleRate ?? 16_000)));
		this.#frameSamples = Math.max(160, Math.round(this.#sampleRate * 0.02)); // 20 ms window
		this.#threshold = Math.max(0.002, Math.min(0.5, options?.threshold ?? 0.018));
		this.#onsetFrames = Math.max(1, Math.min(25, Math.trunc(options?.onsetFrames ?? 3)));
		const preRollMs = Math.max(0, Math.min(1_000, options?.preRollMs ?? 240));
		this.#preRollMaxFrames = Math.max(1, Math.round(preRollMs / 20));
		const silenceHoldMs = Math.max(100, Math.min(5_000, options?.silenceHoldMs ?? 550));
		this.#silenceHoldFrames = Math.max(1, Math.round(silenceHoldMs / 20));
		const maxSec = Math.max(2, Math.min(120, options?.maxUtteranceSeconds ?? 30));
		this.#maxUtteranceSamples = this.#sampleRate * maxSec;
		this.#pendingFrame = new Int16Array(this.#frameSamples);
	}

	get sampleRate(): number {
		return this.#sampleRate;
	}

	get speaking(): boolean {
		return this.#speaking;
	}

	pushPcmBytes(bytes: Uint8Array): void {
		if (bytes.byteLength === 0) return;
		let combined = bytes;
		if (this.#leftoverBytes.byteLength > 0) {
			const merged = new Uint8Array(this.#leftoverBytes.byteLength + bytes.byteLength);
			merged.set(this.#leftoverBytes, 0);
			merged.set(bytes, this.#leftoverBytes.byteLength);
			combined = merged;
		}
		const evenLength = combined.byteLength - (combined.byteLength % 2);
		this.#leftoverBytes =
			evenLength < combined.byteLength ? combined.slice(evenLength) : new Uint8Array(0);
		if (evenLength === 0) return;

		const view = new DataView(combined.buffer, combined.byteOffset, evenLength);
		const sampleCount = evenLength / 2;
		for (let i = 0; i < sampleCount; i += 1) {
			this.#pendingFrame[this.#pendingOffset] = view.getInt16(i * 2, true);
			this.#pendingOffset += 1;
			if (this.#pendingOffset >= this.#frameSamples) {
				const frame = this.#pendingFrame.slice();
				this.#pendingOffset = 0;
				this.#processFrame(frame);
			}
		}
	}

	/** Commit any in-progress or buffered speech immediately (e.g. client `vad.speech_end`). */
	flushUtterance(): boolean {
		if (this.#pendingOffset > 0 && this.#speaking) {
			const tail = this.#pendingFrame.slice(0, this.#pendingOffset);
			this.#activeChunks.push(tail);
			this.#activeSamples += tail.length;
			this.#pendingOffset = 0;
		}
		if (!this.#speaking || this.#activeSamples === 0) {
			this.#consecutiveSpeechFrames = 0;
			this.#consecutiveSilenceFrames = 0;
			this.#speaking = false;
			this.#activeChunks = [];
			this.#activeSamples = 0;
			return false;
		}
		const committed = concatInt16Chunks(this.#activeChunks);
		const durationMs = Math.max(1, Math.round((committed.length / this.#sampleRate) * 1_000));
		this.#speaking = false;
		this.#consecutiveSpeechFrames = 0;
		this.#consecutiveSilenceFrames = 0;
		this.#activeChunks = [];
		this.#activeSamples = 0;
		this.#preRollQueue = [];
		this.#events.onSpeechEnd(committed, durationMs);
		return true;
	}

	reset(): void {
		this.#activeChunks = [];
		this.#activeSamples = 0;
		this.#consecutiveSpeechFrames = 0;
		this.#consecutiveSilenceFrames = 0;
		this.#leftoverBytes = new Uint8Array(0);
		this.#pendingOffset = 0;
		this.#preRollQueue = [];
		this.#speaking = false;
	}

	#processFrame(frame: Int16Array): void {
		const rms = computeInt16Rms(frame);
		if (!this.#speaking) {
			this.#preRollQueue.push(frame);
			if (this.#preRollQueue.length > this.#preRollMaxFrames) {
				this.#preRollQueue.shift();
			}
			if (rms >= this.#threshold) {
				this.#consecutiveSpeechFrames += 1;
				if (this.#consecutiveSpeechFrames >= this.#onsetFrames) {
					this.#speaking = true;
					this.#consecutiveSilenceFrames = 0;
					this.#activeChunks = [...this.#preRollQueue];
					this.#activeSamples = this.#activeChunks.reduce((acc, item) => acc + item.length, 0);
					this.#preRollQueue = [];
					this.#events.onSpeechStart(rms);
				}
			} else {
				this.#consecutiveSpeechFrames = 0;
			}
			return;
		}

		this.#activeChunks.push(frame);
		this.#activeSamples += frame.length;

		if (this.#activeSamples >= this.#maxUtteranceSamples) {
			this.flushUtterance();
			return;
		}

		if (rms < this.#threshold * 0.7) {
			this.#consecutiveSilenceFrames += 1;
			if (this.#consecutiveSilenceFrames >= this.#silenceHoldFrames) {
				this.flushUtterance();
			}
		} else {
			this.#consecutiveSilenceFrames = 0;
		}
	}
}
