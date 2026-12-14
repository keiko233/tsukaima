import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	LocalModelRegistry,
	MEDIA_ROUTING_POLICIES_BINDING,
	MEDIA_USAGE_RECORDER_BINDING,
	MODEL_CAPABILITIES,
	type PluginContext,
	type PluginMediaRecord,
	type PluginMediaStoreInput,
	type PluginMediaUsagePort,
	type PluginRoutingPoliciesPort,
} from "@tsukaima/sdk";
import {
	computeWaveformPeaks,
	encodeAudioChannelsToWav,
	encodeInt16PcmToWav,
	parseWavBytes,
	sliceChannelSamples,
} from "./audio-wav-trim.ts";
import { decodeBase64AudioPayload, SpeechTranscribeService } from "./transcribe.ts";

describe("audio-wav-trim pure TypeScript RIFF/WAVE codec and slicer", () => {
	test("round-trips Float32 and Int16 PCM through WAV and slices frame-accurately", () => {
		const sampleRate = 16_000;
		const totalSamples = sampleRate * 4; // 4.0s
		const ch0 = new Float32Array(totalSamples);
		for (let i = 0; i < totalSamples; i += 1) {
			ch0[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.5;
		}

		const wav = encodeAudioChannelsToWav({ channels: [ch0], sampleRate });
		expect(wav.byteLength).toBe(44 + totalSamples * 2);

		const parsed = parseWavBytes(wav);
		expect(parsed).toBeDefined();
		expect(parsed!.sampleRate).toBe(sampleRate);
		expect(parsed!.channels.length).toBe(1);
		expect(Math.abs(parsed!.durationSec - 4)).toBeLessThan(0.001);

		const sliced = sliceChannelSamples({
			channels: parsed!.channels,
			endSec: 3.25,
			sampleRate,
			startSec: 1.0,
		});
		expect(sliced.startSec).toBe(1);
		expect(sliced.endSec).toBe(3.25);
		expect(sliced.durationMs).toBe(2_250);
		expect(sliced.channels[0]!.length).toBe(sampleRate * 2.25);

		const peaks = computeWaveformPeaks(sliced.channels[0], 16);
		expect(peaks.length).toBe(16);
		expect(peaks.every((p) => p >= 0.9 && p <= 1)).toBe(true);

		const pcm16 = new Int16Array([0, 16384, -16384, 32767]);
		const pcmWav = encodeInt16PcmToWav(pcm16, 24_000, 1);
		const reparsed = parseWavBytes(pcmWav);
		expect(reparsed?.sampleRate).toBe(24_000);
		expect(reparsed?.channels[0]?.length).toBe(4);
	});
});

function createFakeTranscribeContext(options: {
	readonly policies?: ReturnType<PluginRoutingPoliciesPort["list"]>;
	readonly usageSink?: Array<{ capability: string; modelId: string; providerId: string }>;
}) {
	const models = new LocalModelRegistry();
	const mediaStore = new Map<string, { bytes: Uint8Array; record: PluginMediaRecord }>();
	const deps = new Map<string, unknown>();
	if (options.policies !== undefined) {
		deps.set(MEDIA_ROUTING_POLICIES_BINDING, {
			list: () => options.policies!,
		} satisfies PluginRoutingPoliciesPort);
	}
	if (options.usageSink !== undefined) {
		deps.set(MEDIA_USAGE_RECORDER_BINDING, {
			record: (entry) => {
				options.usageSink!.push({
					capability: entry.capability,
					modelId: entry.modelId,
					providerId: entry.providerId,
				});
			},
		} satisfies PluginMediaUsagePort);
	}
	const context = {
		dependencies: {
			get: <T>(key: string) => deps.get(key) as T | undefined,
		},
		media: {
			findById: async (id: string) => mediaStore.get(id)?.record,
			findBySha: async () => undefined,
			readBytes: async (id: string) => {
				const found = mediaStore.get(id);
				if (!found) throw new Error("missing");
				return found.bytes;
			},
			store: async (input: PluginMediaStoreInput) => {
				const sha256 = createHash("sha256").update(input.bytes).digest("hex");
				const id = `media_${mediaStore.size + 1}`;
				const record: PluginMediaRecord = {
					createdAt: new Date().toISOString(),
					durationMs: input.durationMs ?? null,
					expiresAt: null,
					height: null,
					id,
					kind: input.kind,
					mimeType: input.mimeType ?? "audio/webm",
					sha256,
					sizeBytes: input.bytes.byteLength,
					source: input.source ?? "webui",
					width: null,
				};
				mediaStore.set(id, { bytes: input.bytes, record });
				return record;
			},
		},
		models,
	} as unknown as PluginContext;
	return { context, mediaStore, models };
}

describe("SpeechTranscribeService policy routing and MediaService storage", () => {
	test("routes STT primary -> fallback, stores WebUI audio media, and records usage", async () => {
		const usageSink: Array<{ capability: string; modelId: string; providerId: string }> = [];
		const calls: string[] = [];
		const { context, mediaStore, models } = createFakeTranscribeContext({
			policies: [
				{
					capability: MODEL_CAPABILITIES.audioTranscribe,
					fallbacks: [{ modelId: "whisper-large-v3", providerId: "fallback-stt" }],
					primary: { modelId: "broken-stt", providerId: "primary-stt" },
				},
			],
			usageSink,
		});

		models.registerProvider({
			createPort: () => ({ modelId: "broken-stt", models: {}, providerId: "primary-stt" }),
			id: "primary-stt",
			listModels: () => [{ capabilities: [MODEL_CAPABILITIES.audioTranscribe], id: "broken-stt" }],
			transcribeAudio: async () => {
				calls.push("primary-stt");
				throw new Error("upstream 503");
			},
		});
		models.registerProvider({
			createPort: () => ({ modelId: "whisper-large-v3", models: {}, providerId: "fallback-stt" }),
			id: "fallback-stt",
			listModels: () => [
				{ capabilities: [MODEL_CAPABILITIES.audioTranscribe], id: "whisper-large-v3" },
			],
			transcribeAudio: async (req) => {
				calls.push(`fallback-stt:${req.modelId}:${req.mimeType}`);
				return {
					language: "zh",
					modelId: req.modelId ?? "whisper-large-v3",
					providerId: "fallback-stt",
					text: "  早上好，给我讲个睡前故事吧  ",
				};
			},
		});

		const service = new SpeechTranscribeService({ context });
		const decoded = decodeBase64AudioPayload(
			`data:audio/webm;base64,${Buffer.from("webm-opus-bytes").toString("base64")}`,
		);
		expect(decoded.detectedMime).toBe("audio/webm");

		const outcome = await service.transcribe({
			audio: decoded.bytes,
			durationMs: 3_420,
			fileName: "mic.webm",
			mimeType: decoded.detectedMime,
			storeMedia: true,
		});

		expect(calls).toEqual(["primary-stt", "fallback-stt:whisper-large-v3:audio/webm"]);
		expect(outcome.transcribed).toBe(true);
		expect(outcome.text).toBe("早上好，给我讲个睡前故事吧");
		expect(outcome.language).toBe("zh");
		expect(outcome.media?.id).toBe("media_1");
		expect(outcome.media?.durationMs).toBe(3_420);
		expect(mediaStore.size).toBe(1);
		expect(usageSink).toEqual([
			{
				capability: "audio.transcribe",
				modelId: "whisper-large-v3",
				providerId: "fallback-stt",
			},
		]);
	});

	test("preserves stored media when allowUnconfigured=true and no STT provider exists", async () => {
		const { context } = createFakeTranscribeContext({});
		const service = new SpeechTranscribeService({ context });
		const audio = new Uint8Array([1, 2, 3, 4, 5]);

		await expect(service.transcribe({ audio })).rejects.toThrow("audio.transcribe");

		const graceful = await service.transcribe({
			allowUnconfigured: true,
			audio,
			durationMs: 1_200,
			mimeType: "audio/ogg",
			storeMedia: true,
		});
		expect(graceful.transcribed).toBe(false);
		expect(graceful.text).toBe("");
		expect(graceful.media?.id).toBe("media_1");
		expect(graceful.media?.mimeType).toBe("audio/ogg");
	});
});
