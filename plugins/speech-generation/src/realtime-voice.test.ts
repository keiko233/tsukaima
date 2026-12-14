import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	LocalIngressBridge,
	LocalModelRegistry,
	MODEL_CAPABILITIES,
	type PluginContext,
	type PluginIngressPrincipal,
	type PluginIngressSocket,
	type PluginMediaRecord,
	type PluginMediaStoreInput,
} from "@tsukaima/sdk";
import { parseSpeechGenerationConfig } from "./config.ts";
import { SPEECH_GENERATION_PLUGIN_ID, SPEECH_STREAM_INGRESS_SUBPATH } from "./manifest.ts";
import { VoiceProfileStore } from "./profile-store.ts";
import { RealtimeVoiceStreamGateway } from "./realtime-stream.ts";
import { RealtimePcmVad } from "./realtime-vad.ts";
import { ReferenceAudioIngress } from "./ref-ingress.ts";
import { IncrementalSentenceSplitter } from "./sentence-splitter.ts";
import { SpeechSynthesizerService } from "./service.ts";
import { SpeechTranscribeService } from "./transcribe.ts";

describe("IncrementalSentenceSplitter", () => {
	test("strips fragmented <think> blocks, protects decimals, coalesces short interjections, and soft-splits long clauses", () => {
		const splitter = new IncrementalSentenceSplitter({ minChars: 6, softSplitChars: 24 });
		const deltas = [
			"<thi",
			"nk>internal reasoning 1.23! do not speak</th",
			"ink>嗯！",
			"今天圆周率大约是 3.14，",
			"我们一起测试全双工语音流。",
			"这是一段非常长而且没有句号的子句用来测试逗号软切分，后半句会在结束时冲刷出来",
		];

		const emitted: string[] = [];
		for (const delta of deltas) {
			emitted.push(...splitter.push(delta));
		}
		emitted.push(...splitter.flush());

		expect(emitted).toEqual([
			"嗯！今天圆周率大约是 3.14，我们一起测试全双工语音流。",
			"这是一段非常长而且没有句号的子句用来测试逗号软切分，",
			"后半句会在结束时冲刷出来",
		]);
	});
});

function makePcm16Bytes(samples: Int16Array): Uint8Array {
	const out = new Uint8Array(samples.length * 2);
	const view = new DataView(out.buffer);
	for (let i = 0; i < samples.length; i += 1) {
		view.setInt16(i * 2, samples[i] ?? 0, true);
	}
	return out;
}

describe("RealtimePcmVad", () => {
	test("preserves pre-roll frames, detects speech onset across odd-byte chunks, and commits after silence hold", () => {
		const starts: number[] = [];
		const utterances: Array<{ durationMs: number; samples: number }> = [];
		const sampleRate = 16_000;
		const frameSamples = 320; // 20 ms at 16 kHz

		const vad = new RealtimePcmVad(
			{
				onSpeechEnd: (pcm16, durationMs) => {
					utterances.push({ durationMs, samples: pcm16.length });
				},
				onSpeechStart: (rms) => {
					starts.push(rms);
				},
			},
			{
				onsetFrames: 3,
				preRollMs: 60, // 3 frames
				sampleRate,
				silenceHoldMs: 120, // 6 frames
				threshold: 0.03,
			},
		);

		const silenceFrame = new Int16Array(frameSamples);
		const toneFrame = new Int16Array(frameSamples);
		for (let i = 0; i < frameSamples; i += 1) {
			toneFrame[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12_000);
		}

		// 5 frames of leading silence (last 3 kept in pre-roll)
		for (let i = 0; i < 5; i += 1) {
			vad.pushPcmBytes(makePcm16Bytes(silenceFrame));
		}
		expect(starts.length).toBe(0);

		// Stream 6 active frames fragmented across odd byte boundaries
		const activeStream = new Uint8Array(6 * frameSamples * 2);
		for (let i = 0; i < 6; i += 1) {
			activeStream.set(makePcm16Bytes(toneFrame), i * frameSamples * 2);
		}
		for (let offset = 0; offset < activeStream.byteLength; offset += 137) {
			vad.pushPcmBytes(
				activeStream.subarray(offset, Math.min(activeStream.byteLength, offset + 137)),
			);
		}
		expect(starts.length).toBe(1);
		expect(vad.speaking).toBe(true);

		// 6 frames of trailing silence triggers utterance commit
		for (let i = 0; i < 6; i += 1) {
			vad.pushPcmBytes(makePcm16Bytes(silenceFrame));
		}
		expect(vad.speaking).toBe(false);
		expect(utterances.length).toBe(1);
		// 3 pre-roll frames (incl. onset frames) + remaining active + 6 silence hold frames
		expect(utterances[0]!.samples).toBeGreaterThanOrEqual(12 * frameSamples);
		expect(utterances[0]!.durationMs).toBeGreaterThanOrEqual(240);
	});
});

function createGatewayHarness(options: {
	readonly onComplete: (req: {
		readonly onTextDelta?: ((delta: string) => void) | undefined;
		readonly signal?: AbortSignal | undefined;
	}) => Promise<string>;
	readonly onSynthesize: (text: string, signal: AbortSignal | undefined) => Promise<Uint8Array>;
}) {
	const models = new LocalModelRegistry();
	models.registerProvider({
		complete: async (req) => {
			const text = await options.onComplete({
				onTextDelta: req.onTextDelta,
				signal: req.signal,
			});
			return { modelId: "rt-chat", providerId: "rt-prov", text };
		},
		createPort: () => ({ modelId: "rt-chat", models: {}, providerId: "rt-prov" }),
		id: "rt-prov",
		listModels: () => [
			{ capabilities: [MODEL_CAPABILITIES.basicChat], id: "rt-chat" },
			{ capabilities: [MODEL_CAPABILITIES.audioTranscribe], id: "rt-stt" },
			{ capabilities: [MODEL_CAPABILITIES.audioTts], id: "rt-tts" },
		],
		synthesizeSpeech: async (req) => {
			const audio = await options.onSynthesize(req.text, req.signal);
			return {
				audio,
				durationMs: 420,
				mimeType: "audio/mpeg",
				modelId: "rt-tts",
				providerId: "rt-prov",
			};
		},
		transcribeAudio: async () => ({
			language: "zh",
			modelId: "rt-stt",
			providerId: "rt-prov",
			text: "你好世界",
		}),
	});

	const kv = new Map<string, unknown>();
	const mediaMap = new Map<string, { bytes: Uint8Array; record: PluginMediaRecord }>();
	const ingress = new LocalIngressBridge({
		baseUrl: () => "http://127.0.0.1:7420",
		grantedPermissions: ["ingress.http", "ingress.public", "ingress.ws", "ingress.tokens"],
		pluginId: SPEECH_GENERATION_PLUGIN_ID,
	});

	const context = {
		ingress,
		media: {
			findById: async (id: string) => mediaMap.get(id)?.record,
			findBySha: async () => undefined,
			readBytes: async (id: string) => mediaMap.get(id)!.bytes,
			store: async (input: PluginMediaStoreInput) => {
				const id = `m_${mediaMap.size + 1}`;
				const record: PluginMediaRecord = {
					createdAt: new Date().toISOString(),
					durationMs: input.durationMs ?? null,
					expiresAt: null,
					height: null,
					id,
					kind: input.kind,
					mimeType: input.mimeType ?? "audio/mpeg",
					sha256: createHash("sha256").update(input.bytes).digest("hex"),
					sizeBytes: input.bytes.byteLength,
					source: input.source ?? "generated",
					width: null,
				};
				mediaMap.set(id, { bytes: input.bytes, record });
				return record;
			},
		},
		models,
		storage: {
			delete: async (k: string) => {
				kv.delete(k);
			},
			get: async <T>(k: string) => kv.get(k) as T | undefined,
			set: async (k: string, v: unknown) => {
				kv.set(k, v);
			},
		},
	} as unknown as PluginContext;

	const config = parseSpeechGenerationConfig({});
	const getConfig = () => config;
	const profileStore = new VoiceProfileStore({ storage: context.storage });
	const refIngress = new ReferenceAudioIngress({
		ingress,
		media: context.media!,
	});
	const synthesizer = new SpeechSynthesizerService({
		context,
		getConfig,
		refIngress,
		store: profileStore,
	});
	const transcriber = new SpeechTranscribeService({ context });
	const gateway = new RealtimeVoiceStreamGateway({
		context,
		getConfig,
		ingress,
		synthesizer,
		transcriber,
	});
	gateway.mount();

	const route = ingress.matchWebSocket(SPEECH_STREAM_INGRESS_SUBPATH);
	if (route === undefined) throw new Error("expected mounted /stream ws route");
	const principal: PluginIngressPrincipal = {
		actorId: "admin:test",
		kind: "admin-session",
		scopes: ["*"],
	};
	const sent: Array<string | Uint8Array> = [];
	const socket: PluginIngressSocket<unknown> = {
		close: () => {},
		id: "ws_test_1",
		principal,
		requestUrl: "http://127.0.0.1:7420/ws/plugins/speech-generation/stream",
		send: (data) => {
			sent.push(data);
		},
		state: route.options.createInitialState?.(principal),
		subpath: SPEECH_STREAM_INGRESS_SUBPATH,
	};

	return { gateway, route, sent, socket };
}

describe("RealtimeVoiceStreamGateway", () => {
	test("pipelines streaming LLM sentences into sequential TTS binary frames and aborts immediately on barge-in", async () => {
		let synthCount = 0;
		const { route, sent, socket } = createGatewayHarness({
			onComplete: async ({ onTextDelta }) => {
				const s1 = "第一句语音已经准备好了。";
				const s2 = "第二句紧接着流式下发！";
				onTextDelta?.(s1);
				onTextDelta?.(s2);
				return s1 + s2;
			},
			onSynthesize: async (_text, signal) => {
				synthCount += 1;
				if (synthCount === 3) {
					// Simulate slow synthesis on second turn so barge-in aborts mid-flight
					await new Promise<void>((resolve, reject) => {
						const timer = setTimeout(resolve, 250);
						signal?.addEventListener(
							"abort",
							() => {
								clearTimeout(timer);
								reject(new Error("aborted"));
							},
							{ once: true },
						);
					});
				}
				return new Uint8Array([0x49, 0x44, 0x33, synthCount]);
			},
		});

		await route.options.message(
			socket,
			JSON.stringify({ sampleRate: 16_000, type: "session.start" }),
		);
		await route.options.message(
			socket,
			JSON.stringify({ text: "测试流式分句", type: "text.turn" }),
		);

		// Wait for turn.complete of turn 1
		for (let i = 0; i < 40; i += 1) {
			if (
				sent.some((frame) => typeof frame === "string" && frame.includes('"type":"turn.complete"'))
			) {
				break;
			}
			await Bun.sleep(15);
		}

		const binaryFramesTurn1 = sent.filter((f): f is Uint8Array => f instanceof Uint8Array);
		expect(binaryFramesTurn1.length).toBe(2);
		expect(binaryFramesTurn1[0]?.[3]).toBe(1);
		expect(binaryFramesTurn1[1]?.[3]).toBe(2);

		// Turn 2: trigger slow synthesis, then send vad.speech_start barge-in within 20 ms
		sent.length = 0;
		await route.options.message(
			socket,
			JSON.stringify({ text: "开始慢速播报", type: "text.turn" }),
		);
		await Bun.sleep(20);
		const t0 = performance.now();
		await route.options.message(socket, JSON.stringify({ type: "vad.speech_start" }));
		const elapsedMs = performance.now() - t0;
		expect(elapsedMs).toBeLessThan(50);

		await Bun.sleep(80);
		const jsonFramesTurn2 = sent
			.filter((f): f is string => typeof f === "string")
			.map((f) => JSON.parse(f) as { reason?: string; type: string });
		expect(
			jsonFramesTurn2.some((f) => f.type === "tts.interrupted" && f.reason === "barge-in"),
		).toBe(true);
		// Zero stale binary audio frames emitted after barge-in!
		expect(sent.some((f) => f instanceof Uint8Array)).toBe(false);
	});
});
