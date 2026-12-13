import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import {
	createPluginContext,
	LocalIngressBridge,
	LocalModelRegistry,
	LocalStorageBridge,
	type PluginDatabaseApi,
	type PluginMediaApi,
	type PluginMediaRecord,
} from "@tsukaima/sdk";
import { clearGptSovitsWeightCache, resolveGptSovitsPromptLang } from "./drivers/gpt-sovits.ts";
import {
	parseSpeechGenerationConfig,
	prepareSpeechScript,
	ReferenceAudioIngress,
	SPEECH_GENERATION_PLUGIN_ID,
	SPEECH_REF_INGRESS_SUBPATH,
	speechGenerationManifest,
	SpeechSynthesizerService,
	VoiceProfileStore,
} from "./index.ts";

function createSqlitePluginDb(): {
	readonly close: () => void;
	readonly db: PluginDatabaseApi;
	readonly raw: Database;
} {
	const raw = new Database(":memory:");
	const files = readdirSync(new URL("../migrations", import.meta.url))
		.filter((name) => name.endsWith(".sql") && !name.endsWith(".down.sql"))
		.toSorted();
	for (const file of files) {
		raw.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
	}
	const db: PluginDatabaseApi = {
		exec: async (sql) => {
			raw.exec(sql);
		},
		prefix: "plugin_speech_generation_",
		query: async <T = unknown>(sql: string, params: readonly unknown[] = []) => {
			const stmt = raw.query(sql);
			return stmt.all(...(params as never[])) as T[];
		},
	};
	return {
		close: () => raw.close(),
		db,
		raw,
	};
}

function createInMemoryMedia(): {
	readonly media: PluginMediaApi;
	readonly records: Map<string, { bytes: Uint8Array; record: PluginMediaRecord }>;
} {
	const records = new Map<string, { bytes: Uint8Array; record: PluginMediaRecord }>();
	let seq = 1;
	const media: PluginMediaApi = {
		findById: async (id) => records.get(id)?.record,
		findBySha: async (sha) =>
			[...records.values()].find((entry) => entry.record.sha256 === sha)?.record,
		readBytes: async (idOrSha) => {
			const direct = records.get(idOrSha);
			if (direct !== undefined) return direct.bytes;
			const bySha = [...records.values()].find((entry) => entry.record.sha256 === idOrSha);
			if (bySha !== undefined) return bySha.bytes;
			throw new Error(`Media ${idOrSha} not found`);
		},
		store: async (input) => {
			const sha256 = createHash("sha256").update(input.bytes).digest("hex");
			const id = `media_${seq++}`;
			const record: PluginMediaRecord = {
				createdAt: new Date().toISOString(),
				expiresAt: null,
				height: null,
				durationMs: input.durationMs ?? null,
				id,
				kind: input.kind,
				mimeType: input.mimeType ?? "audio/wav",
				sha256,
				sizeBytes: input.bytes.byteLength,
				source: input.source ?? "generated",
				width: null,
			};
			records.set(id, { bytes: new Uint8Array(input.bytes), record });
			return record;
		},
	};
	return { media, records };
}

function makeFakeWavBytes(): Uint8Array {
	const header = new Uint8Array(64);
	const view = new DataView(header.buffer);
	// "RIFF" + size + "WAVE"
	header.set([0x52, 0x49, 0x46, 0x46], 0);
	view.setUint32(4, 56, true);
	header.set([0x57, 0x41, 0x56, 0x45], 8);
	// byteRate = 32000 (16kHz 16-bit mono) -> 20 data bytes => ~100ms clamped floor
	view.setUint32(28, 32_000, true);
	return header;
}

describe("speech-generation manifest, migrations, and VoiceProfileStore", () => {
	test("packaged tsukaima.plugin.json matches runtime manifest and rollbacks cleanly", () => {
		const packaged = JSON.parse(
			readFileSync(new URL("../tsukaima.plugin.json", import.meta.url), "utf8"),
		);
		expect(packaged.name).toBe(SPEECH_GENERATION_PLUGIN_ID);
		expect(packaged.permissions).toEqual(speechGenerationManifest.permissions);

		const { raw, close } = createSqlitePluginDb();
		try {
			const downFiles = readdirSync(new URL("../migrations", import.meta.url))
				.filter((name) => name.endsWith(".down.sql"))
				.toSorted()
				.toReversed();
			for (const file of downFiles) {
				raw.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
			}
			const remaining = raw
				.query(
					"SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'plugin_speech_generation_%'",
				)
				.all();
			expect(remaining).toEqual([]);
		} finally {
			close();
		}
	});

	test("persists VoiceProfiles, conversation bindings, and sha256 remote voice cache in SQLite", async () => {
		const { db, close } = createSqlitePluginDb();
		try {
			const store = new VoiceProfileStore({ database: db });
			const saved = await store.upsertProfile({
				defaultSpeed: 1.1,
				description: "Calm assistant voice",
				emotionRefs: {
					happy: {
						language: "zh",
						mediaId: "media_emo_happy",
						promptText: "今天真是太开心啦！",
					},
				},
				id: "sakura-v1",
				name: "Sakura",
				preferredDriver: "indextts",
				primaryRef: {
					language: "zh",
					mediaId: "media_ref_1",
					promptText: "你好，我是你的专属助手。",
				},
			});
			expect(saved.id).toBe("sakura-v1");
			expect((await store.listProfiles()).map((p) => p.id)).toEqual(["sakura-v1"]);

			await store.setConversationBinding({
				autoReplyMode: "mirror-audio",
				conversationId: "conv-1",
				voiceProfileId: "sakura-v1",
			});
			expect((await store.getConversationBinding("conv-1"))?.autoReplyMode).toBe("mirror-audio");

			const fakeSha = "a".repeat(64);
			await store.setCachedRemoteVoiceId("fish-cloud", fakeSha, "fish_ref_abc");
			expect(await store.getCachedRemoteVoiceId("fish-cloud", fakeSha)).toBe("fish_ref_abc");

			expect(await store.deleteProfile("sakura-v1")).toBe(true);
			expect(await store.getConversationBinding("conv-1")).toBeUndefined();
		} finally {
			close();
		}
	});
});

describe("prepareSpeechScript deterministic sanitizer & emotion compiler", () => {
	test("strips think tags, fenced code, URLs, Markdown, and RP stage cues while inferring emotion", () => {
		const res = prepareSpeechScript({
			maxChars: 600,
			supportsInlineTags: false,
			text: `<think>internal plan</think>
（轻声）**你好呀**！详情请看 [官方文档](https://example.com/docs) 或 https://example.com/raw 。
\`\`\`ts
const x = 1;
\`\`\`
*sighs* 我先帮你检查一下 \`config.json\`。`,
		});
		expect(res.skipped).toBe(false);
		if (!res.skipped) {
			expect(res.emotion).toBe("whisper");
			expect(res.text).toBe("你好呀！详情请看 官方文档 或 。 我先帮你检查一下 config.json。");
			expect(res.text).not.toContain("https://");
			expect(res.text).not.toContain("const x");
		}
	});

	test("compiles [bracket] tags for Fish Audio and strips them for non-tagged engines", () => {
		const fish = prepareSpeechScript({
			explicitEmotion: "melancholic",
			maxChars: 400,
			supportsInlineTags: true,
			text: "今天下雨了呢。",
		});
		expect(fish).toEqual({
			emotion: "melancholic",
			skipped: false,
			text: "[sigh] 今天下雨了呢。",
		});

		const plain = prepareSpeechScript({
			maxChars: 400,
			supportsInlineTags: false,
			text: "[laughing] 哈哈哈太好玩了！",
		});
		expect(plain).toEqual({
			emotion: "happy",
			skipped: false,
			text: "哈哈哈太好玩了！",
		});
	});

	test("skips code-heavy and oversized messages in auto-reply mode", () => {
		const codeHeavy = prepareSpeechScript({
			isAutoReply: true,
			maxChars: 600,
			supportsInlineTags: false,
			text: "Here:\n```ts\nexport function veryLongCodeBlock() { return [1, 2, 3, 4, 5]; }\n```",
		});
		expect(codeHeavy).toEqual({ reason: "code_heavy", skipped: true });

		const tooLong = prepareSpeechScript({
			isAutoReply: true,
			maxChars: 20,
			supportsInlineTags: false,
			text: "This spoken sentence is definitely longer than twenty characters.",
		});
		expect(tooLong).toEqual({ reason: "too_long", skipped: true });
	});
});

describe("ReferenceAudioIngress signed reference audio streaming", () => {
	test("serves HMAC-signed reference clips and rejects expired or tampered tokens", async () => {
		const { media } = createInMemoryMedia();
		const stored = await media.store({
			bytes: makeFakeWavBytes(),
			kind: "audio",
			mimeType: "audio/wav",
			source: "webui",
		});
		let nowMs = 1_700_000_000_000;
		const ingress = new LocalIngressBridge({
			baseUrl: "http://127.0.0.1:7420",
			grantedPermissions: ["ingress.http", "ingress.public"],
			pluginId: SPEECH_GENERATION_PLUGIN_ID,
		});
		const refServer = new ReferenceAudioIngress({
			ingress,
			media,
			now: () => nowMs,
		});
		refServer.mount();

		const url = refServer.issueSignedUrl({
			mediaId: stored.id,
			mimeType: "audio/wav",
			ttlSeconds: 30,
		});
		expect(url).toContain(`/api/plugins/speech-generation${SPEECH_REF_INGRESS_SUBPATH}?token=`);

		const route = ingress.matchHttp(SPEECH_REF_INGRESS_SUBPATH);
		expect(route).toBeDefined();

		const okRes = await route!.options.handler(new Request(url!), {
			pluginId: SPEECH_GENERATION_PLUGIN_ID,
			principal: { actorId: "anon", kind: "anonymous", scopes: [] },
			subpath: SPEECH_REF_INGRESS_SUBPATH,
		});
		expect(okRes.status).toBe(200);
		expect(okRes.headers.get("content-type")).toBe("audio/wav");
		expect((await okRes.arrayBuffer()).byteLength).toBe(64);

		// Tampered token -> 403
		const badRes = await route!.options.handler(new Request(`${url!}tamper`), {
			pluginId: SPEECH_GENERATION_PLUGIN_ID,
			principal: { actorId: "anon", kind: "anonymous", scopes: [] },
			subpath: SPEECH_REF_INGRESS_SUBPATH,
		});
		expect(badRes.status).toBe(403);

		// Expired token -> 403
		nowMs += 31_000;
		const expiredRes = await route!.options.handler(new Request(url!), {
			pluginId: SPEECH_GENERATION_PLUGIN_ID,
			principal: { actorId: "anon", kind: "anonymous", scopes: [] },
			subpath: SPEECH_REF_INGRESS_SUBPATH,
		});
		expect(expiredRes.status).toBe(403);
	});
});

describe("multi-backend TTS drivers (SiliconFlow, IndexTTS-2/2.5, GPT-SoVITS, Fish Audio)", () => {
	test("dispatches SiliconFlow zero-shot, IndexTTS-2.5 qwen_emo fallback, GPT-SoVITS weight mutex, and Fish Audio s3-pro", async () => {
		clearGptSovitsWeightCache();
		const { db, close } = createSqlitePluginDb();
		try {
			const { media } = createInMemoryMedia();
			const primaryClip = await media.store({
				bytes: makeFakeWavBytes(),
				kind: "audio",
				mimeType: "audio/wav",
				source: "webui",
			});
			const happyClip = await media.store({
				bytes: makeFakeWavBytes(),
				kind: "audio",
				mimeType: "audio/wav",
				source: "webui",
			});

			const ingress = new LocalIngressBridge({
				baseUrl: "http://10.0.0.2:7420",
				grantedPermissions: ["ingress.http", "ingress.public"],
				pluginId: SPEECH_GENERATION_PLUGIN_ID,
			});
			const refIngress = new ReferenceAudioIngress({ ingress, media });
			refIngress.mount();

			const config = parseSpeechGenerationConfig({
				backends: [
					{
						baseUrl: "https://api.siliconflow.cn/v1",
						defaultModel: "FunAudioLLM/CosyVoice2-0.5B",
						dialect: "siliconflow",
						driver: "openai-compatible",
						enabled: true,
						id: "sf",
						name: "SiliconFlow",
						timeoutMs: 10_000,
					},
					{
						baseUrl: "http://127.0.0.1:8000",
						driver: "indextts",
						enabled: true,
						id: "idx",
						name: "IndexTTS-2.5",
						sharedRefMode: "ingress-url",
						timeoutMs: 10_000,
					},
					{
						baseUrl: "http://127.0.0.1:9880",
						driver: "gpt-sovits",
						enabled: true,
						id: "sovits",
						name: "GPT-SoVITS",
						sharedRefMode: "ingress-url",
						timeoutMs: 10_000,
					},
					{
						baseUrl: "https://api.fish.audio",
						driver: "fish-audio",
						enabled: true,
						fishModel: "s3-pro",
						id: "fish",
						name: "Fish Audio",
						timeoutMs: 10_000,
					},
				],
				enabled: true,
				fishAudioApiKey: "test-synthetic-fish-key",
				openaiSpeechApiKey: "test-synthetic-sf-key",
			});

			const store = new VoiceProfileStore({ database: db });
			await store.upsertProfile({
				defaultSpeed: 1.25,
				emotionRefs: {
					happy: {
						language: "auto",
						mediaId: happyClip.id,
						promptText: "嬉しいな！",
					},
				},
				id: "heroine",
				name: "Heroine",
				primaryRef: {
					language: "zh",
					mediaId: primaryClip.id,
					promptText: "普通的平静参考台词。",
				},
				providerBindings: {
					gptSovits: {
						gptWeightsPath: "GPT_weights_v2/heroine.ckpt",
						sovitsWeightsPath: "SoVITS_weights_v2/heroine.pth",
					},
					indextts: {
						emoAlpha: 0.7,
						useEmoText: true,
					},
				},
			});

			const requests: Array<{
				readonly body: unknown;
				readonly headers: Record<string, string>;
				readonly method: string;
				readonly url: string;
			}> = [];
			let indexTtsAttempt = 0;
			let sovitsOrder: string[] = [];

			const fakeFetch = async (
				rawUrl: string | URL | Request,
				init?: RequestInit,
			): Promise<Response> => {
				const url = typeof rawUrl === "string" ? rawUrl : rawUrl.toString();
				const method = init?.method ?? "GET";
				const headers = Object.fromEntries(new Headers(init?.headers).entries());
				const body =
					typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
				requests.push({ body, headers, method, url });

				if (url.startsWith("http://127.0.0.1:8000/tts")) {
					indexTtsAttempt += 1;
					if (indexTtsAttempt === 1) {
						return new Response(
							JSON.stringify({ detail: "RuntimeError: use_qwen_emo is not enabled" }),
							{ status: 400 },
						);
					}
					return new Response(makeFakeWavBytes(), {
						headers: { "content-type": "audio/wav" },
						status: 200,
					});
				}
				if (url.includes("127.0.0.1:9880/set_gpt_weights")) {
					sovitsOrder.push(`gpt:${new URL(url).searchParams.get("weights_path")}`);
					await new Promise((r) => setTimeout(r, 10));
					return new Response("ok", { status: 200 });
				}
				if (url.includes("127.0.0.1:9880/set_sovits_weights")) {
					sovitsOrder.push(`sovits:${new URL(url).searchParams.get("weights_path")}`);
					return new Response("ok", { status: 200 });
				}
				if (url.includes("127.0.0.1:9880/tts")) {
					sovitsOrder.push(`tts:${(body as { text: string }).text}`);
					return new Response(makeFakeWavBytes(), {
						headers: { "content-type": "audio/wav" },
						status: 200,
					});
				}
				return new Response(makeFakeWavBytes(), {
					headers: { "content-type": "audio/mpeg" },
					status: 200,
				});
			};

			const context = createPluginContext({
				grantedPermissions: speechGenerationManifest.permissions,
				ingress,
				manifest: speechGenerationManifest,
				media,
				models: new LocalModelRegistry(),
				pluginId: SPEECH_GENERATION_PLUGIN_ID,
				storage: new LocalStorageBridge(),
			});
			const synthesizer = new SpeechSynthesizerService({
				context,
				fetchImpl: fakeFetch,
				getConfig: () => config,
				refIngress,
				store,
			});

			// 1. SiliconFlow zero-shot references[]
			const sfOut = await synthesizer.synthesize({
				backendId: "sf",
				text: "SiliconFlow zero-shot line.",
				voiceProfileId: "heroine",
			});
			expect(sfOut.skipped).toBe(false);
			const sfReq = requests.find((r) => r.url.includes("siliconflow.cn/v1/audio/speech"));
			expect(sfReq).toBeDefined();
			expect((sfReq!.body as { voice: string }).voice).toBe("");
			expect(
				(sfReq!.body as { references: Array<{ audio: string; text: string }> }).references[0]?.text,
			).toBe("普通的平静参考台词。");

			// 2. IndexTTS-2.5 with sad emotion (no emotionRef -> tries use_emo_text -> 400 fallback -> 8D emo_vector!)
			const idxOut = await synthesizer.synthesize({
				backendId: "idx",
				emotion: "sad",
				text: "真是让人伤心的一天。",
				voiceProfileId: "heroine",
			});
			expect(idxOut.skipped).toBe(false);
			const idxReqs = requests.filter((r) => r.url === "http://127.0.0.1:8000/tts");
			expect(idxReqs).toHaveLength(2);
			expect((idxReqs[0]!.body as { use_emo_text: boolean }).use_emo_text).toBe(true);
			expect((idxReqs[1]!.body as { use_emo_text: boolean }).use_emo_text).toBe(false);
			expect((idxReqs[1]!.body as { duration_factor: number }).duration_factor).toBe(0.8);
			expect((idxReqs[1]!.body as { emo_vector: number[] }).emo_vector).toEqual([
				0, 0, 0.85, 0, 0, 0.2, 0, 0,
			]);

			// 3. GPT-SoVITS api_v2: happy emotion switches to happyClip ("嬉しいな！" -> prompt_lang: "ja") + mutex serializes weights
			expect(resolveGptSovitsPromptLang("auto", "嬉しいな！")).toBe("ja");
			await store.upsertProfile({
				id: "second-char",
				name: "Second",
				primaryRef: {
					language: "en",
					mediaId: primaryClip.id,
					promptText: "Calm reference sentence.",
				},
				providerBindings: {
					gptSovits: {
						gptWeightsPath: "GPT_weights_v2/second.ckpt",
						sovitsWeightsPath: "SoVITS_weights_v2/second.pth",
					},
				},
			});
			sovitsOrder = [];
			await Promise.all([
				synthesizer.synthesize({
					backendId: "sovits",
					emotion: "happy",
					text: "First utterance",
					voiceProfileId: "heroine",
				}),
				synthesizer.synthesize({
					backendId: "sovits",
					text: "Second utterance",
					voiceProfileId: "second-char",
				}),
			]);
			const heroineSeq = [
				"gpt:GPT_weights_v2/heroine.ckpt",
				"sovits:SoVITS_weights_v2/heroine.pth",
				"tts:First utterance",
			];
			const secondSeq = [
				"gpt:GPT_weights_v2/second.ckpt",
				"sovits:SoVITS_weights_v2/second.pth",
				"tts:Second utterance",
			];
			expect(
				JSON.stringify(sovitsOrder) === JSON.stringify([...heroineSeq, ...secondSeq]) ||
					JSON.stringify(sovitsOrder) === JSON.stringify([...secondSeq, ...heroineSeq]),
			).toBe(true);
			const firstSovitsPost = requests.find(
				(r) =>
					r.url === "http://127.0.0.1:9880/tts" &&
					(r.body as { text: string }).text === "First utterance",
			);
			expect((firstSovitsPost!.body as { prompt_lang: string }).prompt_lang).toBe("ja");
			expect((firstSovitsPost!.body as { ref_audio_path: string }).ref_audio_path).toContain(
				"http://10.0.0.2:7420/api/plugins/speech-generation/refs/clip.wav?token=",
			);

			// 4. Fish Audio s3-pro: model header + [happy] inline tag + cached reference_id
			await store.setCachedRemoteVoiceId("fish", happyClip.sha256, "fish_cached_voice_99");
			const fishOut = await synthesizer.synthesize({
				backendId: "fish",
				emotion: "happy",
				text: "Fish Audio synthesis check!",
				voiceProfileId: "heroine",
			});
			expect(fishOut.skipped).toBe(false);
			const fishReq = requests.find((r) => r.url === "https://api.fish.audio/v1/tts");
			expect(fishReq?.headers.model).toBe("s3-pro");
			expect((fishReq!.body as { reference_id: string }).reference_id).toBe("fish_cached_voice_99");
			expect((fishReq!.body as { text: string }).text).toBe("[happy] Fish Audio synthesis check!");
		} finally {
			close();
		}
	});
});
