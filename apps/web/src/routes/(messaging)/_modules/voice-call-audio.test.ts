import { describe, expect, test } from "bun:test";
import {
	SentenceAudioQueue,
	computeFloat32Rms,
	downsampleFloat32ToInt16Pcm,
} from "./voice-call-audio";

describe("voice-call-audio resampler and interruptible SentenceAudioQueue", () => {
	test("downsamples 48 kHz Float32 audio to 16 kHz signed Int16 PCM and computes RMS", () => {
		const input = new Float32Array(480); // 10 ms at 48 kHz -> 160 samples at 16 kHz
		for (let i = 0; i < input.length; i += 1) {
			input[i] = Math.sin((2 * Math.PI * 400 * i) / 48_000) * 0.5;
		}
		expect(computeFloat32Rms(input)).toBeGreaterThan(0.3);

		const pcm16 = downsampleFloat32ToInt16Pcm(input, 48_000, 16_000);
		expect(pcm16.length).toBe(160);
		expect(pcm16.some((sample) => sample > 10_000)).toBe(true);
		expect(pcm16.some((sample) => sample < -10_000)).toBe(true);
	});

	test("plays queued sentence clips sequentially and flushes active + pending clips on barge-in clear()", () => {
		const events: string[] = [];
		const activeEndCallbacks: Array<() => void> = [];
		const states: boolean[] = [];

		const queue = new SentenceAudioQueue({
			createPlayer: (bytes, mimeType, onEnded) => {
				const tag = `${mimeType}:${bytes[0]}`;
				return {
					play: async () => {
						events.push(`play:${tag}`);
						activeEndCallbacks.push(onEnded);
					},
					stop: () => {
						events.push(`stop:${tag}`);
					},
				};
			},
			onPlayingChange: (playing) => {
				states.push(playing);
			},
		});

		queue.enqueue(new Uint8Array([1]), "audio/mpeg");
		queue.enqueue(new Uint8Array([2]), "audio/mpeg");
		queue.enqueue(new Uint8Array([3]), "audio/mpeg");

		expect(queue.playing).toBe(true);
		expect(events).toEqual(["play:audio/mpeg:1"]);

		// Completing sentence 1 automatically starts sentence 2
		activeEndCallbacks.shift()?.();
		expect(events).toEqual(["play:audio/mpeg:1", "play:audio/mpeg:2"]);

		// Barge-in clear() stops sentence 2 immediately and drops sentence 3
		queue.clear();
		expect(queue.playing).toBe(false);
		expect(events).toEqual(["play:audio/mpeg:1", "play:audio/mpeg:2", "stop:audio/mpeg:2"]);
		expect(states.at(-1)).toBe(false);
	});
});
