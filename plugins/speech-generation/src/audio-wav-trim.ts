export interface WavDecodedAudio {
	readonly channels: readonly Float32Array[];
	readonly durationSec: number;
	readonly sampleRate: number;
}

export interface SlicedAudioClip {
	readonly channels: readonly Float32Array[];
	readonly durationMs: number;
	readonly endSec: number;
	readonly sampleRate: number;
	readonly startSec: number;
}

function clampSample(sample: number): number {
	if (!Number.isFinite(sample)) return 0;
	if (sample >= 1) return 1;
	if (sample <= -1) return -1;
	return sample;
}

function writeAscii(view: DataView, offset: number, text: string): void {
	for (let i = 0; i < text.length; i += 1) {
		view.setUint8(offset + i, text.charCodeAt(i) & 0xff);
	}
}

/** Encode raw Int16 PCM samples into a canonical 44-byte RIFF/WAVE container (`audio/wav`). */
export function encodeInt16PcmToWav(
	samples: Int16Array,
	sampleRate: number,
	numChannels = 1,
): Uint8Array {
	const safeChannels = Math.max(1, Math.min(2, Math.trunc(numChannels)));
	const safeRate = Math.max(8_000, Math.min(192_000, Math.trunc(sampleRate)));
	const bytesPerSample = 2;
	const dataByteLength = samples.length * bytesPerSample;
	const buffer = new ArrayBuffer(44 + dataByteLength);
	const view = new DataView(buffer);

	writeAscii(view, 0, "RIFF");
	view.setUint32(4, 36 + dataByteLength, true);
	writeAscii(view, 8, "WAVE");
	writeAscii(view, 12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, safeChannels, true);
	view.setUint32(24, safeRate, true);
	view.setUint32(28, safeRate * safeChannels * bytesPerSample, true);
	view.setUint16(32, safeChannels * bytesPerSample, true);
	view.setUint16(34, 16, true);
	writeAscii(view, 36, "data");
	view.setUint32(40, dataByteLength, true);

	for (let i = 0; i < samples.length; i += 1) {
		view.setInt16(44 + i * 2, samples[i] ?? 0, true);
	}
	return new Uint8Array(buffer);
}

/** Encode 1 or 2 Float32 PCM channels (`[-1, 1]`) into interleaved 16-bit RIFF/WAVE bytes. */
export function encodeAudioChannelsToWav(input: {
	readonly channels: readonly Float32Array[];
	readonly sampleRate: number;
}): Uint8Array {
	const numChannels = Math.max(1, Math.min(2, input.channels.length));
	const frameCount = input.channels[0]?.length ?? 0;
	const interleaved = new Int16Array(frameCount * numChannels);
	for (let frame = 0; frame < frameCount; frame += 1) {
		for (let ch = 0; ch < numChannels; ch += 1) {
			const raw = clampSample(input.channels[ch]?.[frame] ?? 0);
			interleaved[frame * numChannels + ch] =
				raw < 0 ? Math.round(raw * 0x8000) : Math.round(raw * 0x7fff);
		}
	}
	return encodeInt16PcmToWav(interleaved, input.sampleRate, numChannels);
}

/** Slice decoded audio channels between `[startSec, endSec]` with duration safety clamping. */
export function sliceChannelSamples(input: {
	readonly channels: readonly Float32Array[];
	readonly endSec: number;
	readonly maxDurationSec?: number | undefined;
	readonly minDurationSec?: number | undefined;
	readonly sampleRate: number;
	readonly startSec: number;
}): SlicedAudioClip {
	const safeRate = Math.max(1, Math.trunc(input.sampleRate));
	const totalFrames = input.channels[0]?.length ?? 0;
	const totalSec = totalFrames / safeRate;
	const minDur = Math.max(0.1, input.minDurationSec ?? 0.5);
	const maxDur = Math.max(minDur, input.maxDurationSec ?? 30);

	const clampedStart = Math.max(
		0,
		Math.min(totalSec, Number.isFinite(input.startSec) ? input.startSec : 0),
	);
	const rawEnd = Number.isFinite(input.endSec) ? input.endSec : totalSec;
	const minEnd = Math.min(totalSec, clampedStart + minDur);
	const maxEnd = Math.min(totalSec, clampedStart + maxDur);
	const clampedEnd = Math.max(minEnd, Math.min(maxEnd, rawEnd));

	const startFrame = Math.max(0, Math.min(totalFrames, Math.floor(clampedStart * safeRate)));
	const endFrame = Math.max(startFrame, Math.min(totalFrames, Math.ceil(clampedEnd * safeRate)));
	const sliced = input.channels.map((channel) => channel.slice(startFrame, endFrame));
	const frameCount = endFrame - startFrame;

	return {
		channels: sliced,
		durationMs: Math.round((frameCount / safeRate) * 1_000),
		endSec: Number((endFrame / safeRate).toFixed(3)),
		sampleRate: safeRate,
		startSec: Number((startFrame / safeRate).toFixed(3)),
	};
}

/** Pure-TypeScript RIFF/WAVE PCM16 & Float32 parser for headless/fallback decoding. */
export function parseWavBytes(bytes: Uint8Array): WavDecodedAudio | undefined {
	if (bytes.byteLength < 44) return undefined;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const riff = String.fromCharCode(
		view.getUint8(0),
		view.getUint8(1),
		view.getUint8(2),
		view.getUint8(3),
	);
	const wave = String.fromCharCode(
		view.getUint8(8),
		view.getUint8(9),
		view.getUint8(10),
		view.getUint8(11),
	);
	if (riff !== "RIFF" || wave !== "WAVE") return undefined;

	let audioFormat = 0;
	let numChannels = 0;
	let sampleRate = 0;
	let bitsPerSample = 0;
	let dataOffset = -1;
	let dataLength = 0;

	let offset = 12;
	while (offset + 8 <= bytes.byteLength) {
		const id = String.fromCharCode(
			view.getUint8(offset),
			view.getUint8(offset + 1),
			view.getUint8(offset + 2),
			view.getUint8(offset + 3),
		);
		const size = view.getUint32(offset + 4, true);
		const body = offset + 8;
		if (id === "fmt " && body + 16 <= bytes.byteLength) {
			audioFormat = view.getUint16(body, true);
			numChannels = view.getUint16(body + 2, true);
			sampleRate = view.getUint32(body + 4, true);
			bitsPerSample = view.getUint16(body + 14, true);
		} else if (id === "data") {
			dataOffset = body;
			dataLength = Math.min(size, bytes.byteLength - body);
			break;
		}
		offset = body + size + (size % 2);
	}

	if (
		dataOffset < 0 ||
		numChannels < 1 ||
		numChannels > 8 ||
		sampleRate < 1_000 ||
		(audioFormat !== 1 && audioFormat !== 3)
	) {
		return undefined;
	}
	const bytesPerSample = bitsPerSample / 8;
	if ((audioFormat === 1 && bitsPerSample !== 16) || (audioFormat === 3 && bitsPerSample !== 32)) {
		return undefined;
	}
	const frameCount = Math.floor(dataLength / (numChannels * bytesPerSample));
	const channels = Array.from(
		{ length: Math.min(2, numChannels) },
		() => new Float32Array(frameCount),
	);

	for (let frame = 0; frame < frameCount; frame += 1) {
		for (let ch = 0; ch < channels.length; ch += 1) {
			const pos = dataOffset + (frame * numChannels + ch) * bytesPerSample;
			const value =
				audioFormat === 3 ? view.getFloat32(pos, true) : view.getInt16(pos, true) / 0x8000;
			channels[ch]![frame] = clampSample(value);
		}
	}
	return {
		channels,
		durationSec: frameCount / sampleRate,
		sampleRate,
	};
}

/** Downsample a channel into `buckets` normalized `[0..1]` peak bars for waveform visualization. */
export function computeWaveformPeaks(
	channel: Float32Array | undefined,
	buckets = 48,
): readonly number[] {
	const count = Math.max(4, Math.min(256, Math.trunc(buckets)));
	if (channel === undefined || channel.length === 0) {
		return Array.from({ length: count }, () => 0);
	}
	const peaks = Array.from({ length: count }, () => 0);
	const step = channel.length / count;
	let globalPeak = 0;
	for (let i = 0; i < count; i += 1) {
		const from = Math.floor(i * step);
		const to = Math.max(from + 1, Math.min(channel.length, Math.floor((i + 1) * step)));
		let max = 0;
		for (let j = from; j < to; j += 1) {
			const abs = Math.abs(channel[j] ?? 0);
			if (abs > max) max = abs;
		}
		peaks[i] = max;
		if (max > globalPeak) globalPeak = max;
	}
	if (globalPeak <= 0) return peaks;
	return peaks.map((peak) => Number((peak / globalPeak).toFixed(3)));
}
