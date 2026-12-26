import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { conversations } from "@tsukaima/db";
import { aiProviderModelSchema, type MachineTokenCreated } from "@tsukaima/contracts";
import { MODEL_CAPABILITIES } from "@tsukaima/sdk";
import {
	ONEBOT_AUDIO_TRANSCRIBE_BINDING,
	ONEBOT_CHANNEL_KIND,
} from "@tsukaima-plugin/onebot-napcat";
import { fetchOneBotInboundMedia } from "../../../plugins/onebot-napcat/src/protocol/inbound-media.ts";
import { createApp } from "../src/app.ts";
import { sniffMimeForKind } from "../src/services/media-service.ts";
import { PluginModelBroker } from "../src/services/plugin-model-broker.ts";
import {
	audioFileNameForMimeType,
	synthesizeOpenAiSpeech,
	transcribeOpenAiAudio,
} from "../src/services/ai-provider-audio.ts";
import { createLocalChat, listMessagePage, sendMessage } from "../src/services/webui.ts";

const tempDirs: string[] = [];

async function withServerLifecycle(
	run: (lifecycle: ReturnType<typeof createApp>["lifecycle"]) => Promise<void>,
): Promise<void> {
	const dataDir = await fs.mkdtemp(join(tmpdir(), "tsukaima-speech-e2e-"));
	tempDirs.push(dataDir);
	const created = createApp({
		TSUKAIMA_DATA_DIR: dataDir,
		TSUKAIMA_PORT: "7420",
		TSUKAIMA_WEB_ORIGIN: "http://127.0.0.1:7421",
	});
	await created.lifecycle.start();
	try {
		await run(created.lifecycle);
	} finally {
		await created.lifecycle.stop();
	}
}

async function durableIdFor(
	lifecycle: ReturnType<typeof createApp>["lifecycle"],
	sessionId: string,
): Promise<string> {
	const [row] =
		(await lifecycle.domainDatabase
			?.select({ durableConversationId: conversations.durableConversationId })
			.from(conversations)
			.where(eq(conversations.id, sessionId))
			.limit(1)) ?? [];
	if (row?.durableConversationId === undefined) {
		throw new Error("Missing durableConversationId");
	}
	return row.durableConversationId;
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { force: true, recursive: true })));
});

describe("ai-provider-audio STT filename detection and OpenAI/SiliconFlow TTS", () => {
	test("maps MIME types and magic bytes to concrete multipart filenames for strict STT servers", async () => {
		const wavHeader = new Uint8Array([
			0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
		]);
		expect(audioFileNameForMimeType("application/octet-stream", wavHeader)).toEqual({
			fileName: "audio.wav",
			mimeType: "audio/wav",
		});
		expect(audioFileNameForMimeType("audio/ogg; codecs=opus", new Uint8Array([1, 2]))).toEqual({
			fileName: "audio.ogg",
			mimeType: "audio/ogg",
		});

		let uploadedFileName = "";
		const sttResult = await transcribeOpenAiAudio({
			apiKey: "synthetic-key",
			baseUrl: "https://stt.example.test/v1",
			capabilitiesOf: () => [MODEL_CAPABILITIES.audioTranscribe],
			configured: true,
			enabledModels: [
				aiProviderModelSchema.parse({
					capabilities: [MODEL_CAPABILITIES.audioTranscribe],
					enabled: true,
					id: "whisper-large-v3",
					supportsTranscribe: true,
				}),
			],
			fetchImpl: async (_url, init) => {
				const form = init?.body as FormData;
				const file = form.get("file") as File;
				uploadedFileName = file.name;
				return new Response(JSON.stringify({ language: "zh", text: "测试语音转文字" }), {
					headers: { "content-type": "application/json" },
					status: 200,
				});
			},
			headers: {},
			kind: "openai-compatible",
			providerId: "openai-compatible:stt",
			request: {
				audio: wavHeader,
				mimeType: "application/octet-stream",
			},
		});
		expect(uploadedFileName).toBe("audio.wav");
		expect(sttResult.text).toBe("测试语音转文字");
	});

	test("rejects wildcard audio/* MIME, honors explicit STT modelId, and supports Gemini transcription", async () => {
		expect(audioFileNameForMimeType("audio/*", new Uint8Array([0x00, 0x01]))).toEqual({
			fileName: "audio.mp3",
			mimeType: "audio/mpeg",
		});
		expect(
			audioFileNameForMimeType("audio/*", new Uint8Array([0x23, 0x21, 0x41, 0x4d, 0x52, 0x0a])),
		).toEqual({
			fileName: "audio.amr",
			mimeType: "audio/amr",
		});
		expect(sniffMimeForKind("audio", new Uint8Array([0x49, 0x44, 0x33, 0x04]))).toBe("audio/mpeg");
		expect(sniffMimeForKind("audio", new Uint8Array([0x23, 0x21, 0x41, 0x4d, 0x52, 0x0a]))).toBe(
			"audio/amr",
		);

		let requestedModel = "";
		const explicitResult = await transcribeOpenAiAudio({
			apiKey: "synthetic-key",
			baseUrl: "https://stt.example.test/v1",
			capabilitiesOf: () => [MODEL_CAPABILITIES.basicChat],
			configured: true,
			enabledModels: [
				aiProviderModelSchema.parse({
					enabled: true,
					id: "FunAudioLLM/SenseVoiceSmall",
				}),
			],
			fetchImpl: async (_url, init) => {
				const form = init?.body as FormData;
				requestedModel = String(form.get("model"));
				return new Response(JSON.stringify({ text: "显式语音模型生效" }), {
					headers: { "content-type": "application/json" },
					status: 200,
				});
			},
			headers: {},
			kind: "openai-compatible",
			providerId: "openai-compatible:sf",
			request: {
				audio: new Uint8Array([0x49, 0x44, 0x33, 0x04]),
				mimeType: "audio/*",
				modelId: "FunAudioLLM/SenseVoiceSmall",
			},
		});
		expect(requestedModel).toBe("FunAudioLLM/SenseVoiceSmall");
		expect(explicitResult.text).toBe("显式语音模型生效");

		let geminiUrl = "";
		let geminiApiKey = "";
		let geminiMime = "";
		const geminiResult = await transcribeOpenAiAudio({
			apiKey: "gemini-key",
			baseUrl: "https://generativelanguage.googleapis.com",
			capabilitiesOf: () => [MODEL_CAPABILITIES.audioInput],
			configured: true,
			enabledModels: [
				aiProviderModelSchema.parse({
					enabled: true,
					id: "gemini-2.5-flash",
				}),
			],
			fetchImpl: async (url, init) => {
				geminiUrl = String(url);
				geminiApiKey = new Headers(init?.headers).get("x-goog-api-key") ?? "";
				const body = JSON.parse(String(init?.body)) as {
					contents: Array<{ parts: Array<{ inlineData?: { mimeType?: string } }> }>;
				};
				geminiMime = body.contents[0]?.parts[1]?.inlineData?.mimeType ?? "";
				return new Response(
					JSON.stringify({
						candidates: [{ content: { parts: [{ text: "Gemini 语音识别结果" }] } }],
					}),
					{ headers: { "content-type": "application/json" }, status: 200 },
				);
			},
			headers: {},
			kind: "gemini",
			providerId: "gemini:main",
			request: {
				audio: new Uint8Array([0x49, 0x44, 0x33, 0x04]),
				mimeType: "audio/*",
				modelId: "gemini-2.5-flash",
			},
		});
		expect(geminiUrl).toBe(
			"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
		);
		expect(geminiApiKey).toBe("gemini-key");
		expect(geminiMime).toBe("audio/mpeg");
		expect(geminiResult.text).toBe("Gemini 语音识别结果");

		const broker = new PluginModelBroker();
		let calledProvider = "";
		broker.registerProvider("test", {
			createPort: () => {
				throw new Error("not used");
			},
			id: "provider-a",
			listModels: async () => [],
			transcribeAudio: async () => {
				calledProvider = "provider-a";
				return { modelId: "m1", providerId: "provider-a", text: "from-a" };
			},
		});
		broker.registerProvider("test", {
			createPort: () => {
				throw new Error("not used");
			},
			id: "provider-b",
			listModels: async () => [],
			transcribeAudio: async () => {
				calledProvider = "provider-b";
				return { modelId: "m2", providerId: "provider-b", text: "from-b" };
			},
		});
		const brokerPort = broker.forPlugin("test");
		const routed = await brokerPort.transcribeAudio({
			audio: new Uint8Array([1, 2, 3]),
			modelId: "m2",
			providerId: "provider-b",
		});
		expect(calledProvider).toBe("provider-b");
		expect(routed.text).toBe("from-b");
	});

	test("synthesizes speech via /audio/speech with standard voice and SiliconFlow zero-shot references", async () => {
		let capturedBody: Record<string, unknown> = {};
		const result = await synthesizeOpenAiSpeech({
			apiKey: "synthetic-key",
			baseUrl: "https://tts.example.test/v1",
			capabilitiesOf: () => [MODEL_CAPABILITIES.audioTts],
			configured: true,
			enabledModels: [
				aiProviderModelSchema.parse({
					capabilities: [MODEL_CAPABILITIES.audioTts],
					enabled: true,
					id: "FunAudioLLM/CosyVoice2-0.5B",
					supportsTts: true,
				}),
			],
			fetchImpl: async (_url, init) => {
				capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
				return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00]), {
					headers: { "content-type": "audio/mpeg" },
					status: 200,
				});
			},
			headers: {},
			kind: "openai-compatible",
			providerId: "openai-compatible:sf",
			request: {
				format: "mp3",
				referenceAudios: [
					{
						audio: new Uint8Array([1, 2, 3, 4]),
						mimeType: "audio/wav",
						promptText: "参考音频文本",
					},
				],
				speed: 1.05,
				text: "你好世界",
			},
		});
		expect(result.mimeType).toBe("audio/mpeg");
		expect(capturedBody.voice).toBe("");
		expect(Array.isArray(capturedBody.references)).toBe(true);
	});
});

describe("OneBot get_record audio fetch, policy-routed STT, and 4-tier Persona voice cascade", () => {
	test("fetches inbound OneBot audio via get_record mp3->wav->get_file fallback", async () => {
		const calls: Array<{ action: string; params: Record<string, unknown> }> = [];
		const expectedBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3]);
		const bytes = await fetchOneBotInboundMedia({
			maxBytes: 1024 * 1024,
			part: { channelRef: "record-silk-1", type: "audio" },
			readAction: async (action, params) => {
				calls.push({ action, params });
				if (action === "get_record" && params.out_format === "mp3") {
					throw new Error("mp3 encoder unavailable");
				}
				if (action === "get_record" && params.out_format === "wav") {
					return { base64: Buffer.from(expectedBytes).toString("base64") };
				}
				return {};
			},
			streamAction: async () => {
				throw new Error("audio must not use the file stream");
			},
			timeoutMs: 5_000,
		});
		expect(bytes).toEqual(expectedBytes);
		expect(calls.slice(0, 3).map((c) => `${c.action}:${String(c.params.out_format)}`)).toEqual([
			"get_record:mp3",
			"get_record:mp3",
			"get_record:wav",
		]);
	});

	test("routes ONEBOT_AUDIO_TRANSCRIBE_BINDING by policy and cascades Persona -> conversation -> tool voices", async () =>
		await withServerLifecycle(async (lifecycle) => {
			const triedSttProviders: string[] = [];
			lifecycle.pluginHost.registerModelProvider("test-stt-a", {
				createPort: () => ({ modelId: "stt-a", models: {}, providerId: "stt-a-provider" }),
				id: "stt-a-provider",
				listModels: () => [{ capabilities: [MODEL_CAPABILITIES.audioTranscribe], id: "stt-a" }],
				transcribeAudio: async () => {
					triedSttProviders.push("stt-a-provider");
					return { modelId: "stt-a", providerId: "stt-a-provider", text: "from-a" };
				},
			});
			lifecycle.pluginHost.registerModelProvider("test-stt-b", {
				createPort: () => ({ modelId: "stt-b", models: {}, providerId: "stt-b-provider" }),
				id: "stt-b-provider",
				listModels: () => [{ capabilities: [MODEL_CAPABILITIES.audioTranscribe], id: "stt-b" }],
				transcribeAudio: async () => {
					triedSttProviders.push("stt-b-provider");
					return {
						modelId: "stt-b",
						providerId: "stt-b-provider",
						text: "policy-routed-transcript",
					};
				},
			});

			const ttsCalls: Array<{ text: string; voice?: string | undefined }> = [];
			lifecycle.pluginHost.registerModelProvider("test-tts", {
				createPort: () => ({ modelId: "tts-1", models: {}, providerId: "tts-provider" }),
				id: "tts-provider",
				listModels: () => [{ capabilities: [MODEL_CAPABILITIES.audioTts], id: "tts-1" }],
				synthesizeSpeech: async (req) => {
					ttsCalls.push({ text: req.text, voice: req.voice });
					return {
						audio: new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x01]),
						durationMs: 1_200,
						mimeType: "audio/mpeg",
						modelId: req.modelId ?? "tts-1",
						providerId: "tts-provider",
					};
				},
			});

			// Configure routing policy preferring stt-b-provider over stt-a-provider
			lifecycle.routingPolicies = [
				{
					capability: MODEL_CAPABILITIES.audioTranscribe,
					fallbacks: [{ modelId: "stt-a", providerId: "stt-a-provider" }],
					primary: { modelId: "stt-b", providerId: "stt-b-provider" },
				},
			];

			// Register fake OneBot channel implementing fetchMedia for inbound audio
			const disposeChannel = lifecycle.channels.register({
				capabilities: () => ["send"] as const,
				diagnostics: () => ({
					configured: true,
					connected: true,
					restartRequired: false,
					state: "connected" as const,
				}),
				fetchMedia: async (part) =>
					part.type === "audio" ? new Uint8Array([0x49, 0x44, 0x33, 9, 9]) : undefined,
				id: "onebot-test",
				kind: ONEBOT_CHANNEL_KIND,
				onEnvelope: () => {},
				send: async () => ({ platformMessageId: "out-1" }),
				start: async () => {},
				stop: async () => {},
			});

			try {
				const onebotCtx = lifecycle.pluginHost.context("onebot-napcat");
				const transcribe = onebotCtx?.dependencies?.get<
					(input: { readonly channelRef?: string }) => Promise<string | undefined>
				>(ONEBOT_AUDIO_TRANSCRIBE_BINDING);
				expect(transcribe).toBeDefined();

				const transcript = await transcribe!({ channelRef: "qq-voice-ref-1" });
				expect(transcript).toBe("policy-routed-transcript");
				expect(triedSttProviders).toEqual(["stt-b-provider"]);

				// Create 3 VoiceProfiles ("persona-voice", "conv-voice", "tool-voice")
				for (const [id, openAiVoice] of [
					["persona-voice", "nova"],
					["conv-voice", "shimmer"],
					["tool-voice", "echo"],
				] as const) {
					await lifecycle.pluginHost.invokeRpc("speech-generation.profiles.upsert", {
						id,
						name: id,
						preferredDriver: "model-registry",
						providerBindings: { openai: { voice: openAiVoice } },
					});
				}

				// Create & globally bind a Persona carrying voiceProfileId = "persona-voice"
				const persona = await lifecycle.conversationPolicy.upsertPersona({
					id: "persona-kuro",
					name: "Kuro",
					prompt: "You are Kuro.",
					summary: "Voice-bound test persona",
					voice: {
						autoReplyMode: "mirror-audio",
						defaultEmotion: "calm",
						speed: 1.1,
						voiceProfileId: "persona-voice",
					},
				});
				expect(persona.voice?.voiceProfileId).toBe("persona-voice");
				await lifecycle.conversationPolicy.bindPersona({
					personaId: persona.id,
					scope: "global",
				});

				// Create a local WebUI conversation session and look up its durableConversationId
				const created = await createLocalChat(lifecycle, {
					sessionTitle: "Voice Session",
					title: "Voice Chat",
				});
				const durableId = await durableIdFor(lifecycle, created.sessionId);

				// Tier 3: Active Persona voice binding ("persona-voice" -> "nova") + deliver to chat
				const tier3 = await lifecycle.pluginHost.invokeTool(
					"speech-generation.generate_speech",
					{ deliver: true, text: "Hello from Persona voice!" },
					{ conversationId: durableId },
				);
				expect(tier3.ok).toBe(true);
				if (tier3.ok) {
					const payload = JSON.parse((tier3.result.content[0] as { text: string }).text) as Record<
						string,
						unknown
					>;
					expect(payload.profileId).toBe("persona-voice");
					expect(payload.source).toBe("persona-binding");
					expect(payload.delivered).toBe(true);
				}
				expect(ttsCalls.at(-1)?.voice).toBe("nova");

				const page = await listMessagePage(lifecycle, { sessionId: created.sessionId });
				expect(page.messages.some((msg) => msg.parts.some((p) => p.type === "audio"))).toBe(true);

				// Tier 2: Conversation voice override bound by sessionId ("conv-voice" -> "shimmer")
				await lifecycle.pluginHost.invokeRpc("speech-generation.bindings.setConversation", {
					conversationId: created.sessionId,
					voiceProfileId: "conv-voice",
				});
				const tier2 = await lifecycle.pluginHost.invokeTool(
					"speech-generation.generate_speech",
					{ deliver: false, text: "Hello from conversation override!" },
					{ conversationId: durableId },
				);
				expect(tier2.ok).toBe(true);
				if (tier2.ok) {
					const payload = JSON.parse((tier2.result.content[0] as { text: string }).text) as Record<
						string,
						unknown
					>;
					expect(payload.profileId).toBe("conv-voice");
					expect(payload.source).toBe("conversation-binding");
				}
				expect(ttsCalls.at(-1)?.voice).toBe("shimmer");

				// Tier 1: Explicit tool parameter ("tool-voice" -> "echo")
				const tier1 = await lifecycle.pluginHost.invokeTool(
					"speech-generation.generate_speech",
					{
						deliver: false,
						text: "Hello from explicit tool override!",
						voiceProfileId: "tool-voice",
					},
					{ conversationId: durableId },
				);
				expect(tier1.ok).toBe(true);
				if (tier1.ok) {
					const payload = JSON.parse((tier1.result.content[0] as { text: string }).text) as Record<
						string,
						unknown
					>;
					expect(payload.profileId).toBe("tool-voice");
					expect(payload.source).toBe("tool-override");
				}
				expect(ttsCalls.at(-1)?.voice).toBe("echo");

				// Verify usage ledger recorded both audio.transcribe and audio.tts with kind="audio"
				const audioRecords = lifecycle.modelUsageLedger.records.filter((u) => u.kind === "audio");
				expect(audioRecords.map((r) => r.capability)).toContain("audio.transcribe");
				expect(audioRecords.map((r) => r.capability)).toContain("audio.tts");
			} finally {
				disposeChannel();
			}
		}));

	test("transcribes WebUI recorded audio via speech-generation.transcribe and mirrors Persona voice on audio MessageParts", async () =>
		await withServerLifecycle(async (lifecycle) => {
			lifecycle.pluginHost.registerModelProvider("webui-stt", {
				createPort: () => ({ modelId: "whisper-web", models: {}, providerId: "webui-stt" }),
				id: "webui-stt",
				listModels: () => [
					{ capabilities: [MODEL_CAPABILITIES.audioTranscribe], id: "whisper-web" },
				],
				transcribeAudio: async () => ({
					language: "zh",
					modelId: "whisper-web",
					providerId: "webui-stt",
					text: "请用语音回答我",
				}),
			});

			const ttsVoices: string[] = [];
			lifecycle.pluginHost.registerModelProvider("webui-tts", {
				createPort: () => ({ modelId: "tts-web", models: {}, providerId: "webui-tts" }),
				id: "webui-tts",
				listModels: () => [{ capabilities: [MODEL_CAPABILITIES.audioTts], id: "tts-web" }],
				synthesizeSpeech: async (req) => {
					ttsVoices.push(req.voice ?? "default");
					return {
						audio: new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x09]),
						durationMs: 950,
						mimeType: "audio/mpeg",
						modelId: "tts-web",
						providerId: "webui-tts",
					};
				},
			});

			await lifecycle.pluginHost.invokeRpc("speech-generation.profiles.upsert", {
				id: "mirror-persona-voice",
				name: "Mirror Voice",
				providerBindings: { openai: { voice: "coral" } },
			});

			const persona = await lifecycle.conversationPolicy.upsertPersona({
				name: "MirrorPersona",
				prompt: "You speak warmly.",
				summary: "Mirror voice persona",
				voice: { autoReplyMode: "mirror-audio", voiceProfileId: "mirror-persona-voice" },
			});
			const created = await createLocalChat(lifecycle, {
				sessionTitle: "Voice Session",
				title: "Voice WebUI Chat",
			});
			await lifecycle.conversationPolicy.bindPersona({
				conversationId: created.sessionId,
				personaId: persona.id,
				scope: "conversation",
			});

			const transcribed = (await lifecycle.pluginHost.invokeRpc("speech-generation.transcribe", {
				base64: `data:audio/webm;base64,${Buffer.from("fake-webm-voice").toString("base64")}`,
				durationMs: 1_800,
				mimeType: "audio/webm",
				storeMedia: true,
			})) as {
				readonly mediaId: string;
				readonly mimeType: string;
				readonly sha256: string;
				readonly text: string;
				readonly transcribed: boolean;
			};
			expect(transcribed.transcribed).toBe(true);
			expect(transcribed.text).toBe("请用语音回答我");
			expect(transcribed.mediaId.length).toBeGreaterThan(0);

			const sent = await sendMessage(lifecycle, {
				parts: [
					{
						durationMs: 1_800,
						mediaId: transcribed.mediaId,
						mimeType: transcribed.mimeType,
						sha256: transcribed.sha256,
						transcript: transcribed.text,
						transcriptStatus: "ok",
						type: "audio",
					},
				],
				sessionId: created.sessionId,
				target: "tsukaima",
				text: transcribed.text,
			});
			expect(sent.parts[0]?.type).toBe("audio");

			// Wait for deterministic fake model reply + after.reply mirror-audio hook to deliver outbound audio bubble
			let outboundAudioFound = false;
			for (let attempt = 0; attempt < 30; attempt += 1) {
				const page = await listMessagePage(lifecycle, { sessionId: created.sessionId });
				outboundAudioFound = page.messages.some(
					(msg) =>
						msg.direction === "outbound" &&
						msg.parts.some((part) => part.type === "audio" && typeof part.mediaId === "string"),
				);
				if (outboundAudioFound) break;
				await Bun.sleep(40);
			}
			expect(outboundAudioFound).toBe(true);
			expect(ttsVoices).toContain("coral");
		}));

	test("streams full-duplex VAD -> STT -> Persona-voice sentence TTS over /ws/plugins/speech-generation/stream with scoped machine tokens", async () => {
		const dataDir = await fs.mkdtemp(join(tmpdir(), "tsukaima-speech-ws-"));
		tempDirs.push(dataDir);
		const { app, auth, lifecycle } = createApp({
			TSUKAIMA_ADMIN_PASSWORD: "example-admin-password-5678",
			TSUKAIMA_ADMIN_USERNAME: "admin",
			TSUKAIMA_AUTH_SECRET: "example-auth-secret-placeholder-for-speech-ws-01",
			TSUKAIMA_DATA_DIR: dataDir,
		});
		app.listen({ hostname: "127.0.0.1", port: 0 });
		const port = app.server?.port;
		if (port === undefined) throw new Error("expected Elysia listener port");
		const baseHttp = `http://127.0.0.1:${port}`;
		const baseWs = `ws://127.0.0.1:${port}`;
		lifecycle.pluginHost.ingress.setPublicBaseUrl(baseHttp);

		await lifecycle.start();
		await auth.ensureInitialized();

		try {
			const synthesizedVoices: string[] = [];
			lifecycle.pluginHost.registerModelProvider("duplex-prov", {
				complete: async (req) => {
					const reply = "收到你的实时语音啦！这是第二句流式回复。";
					req.onTextDelta?.("收到你的实时语音啦！");
					req.onTextDelta?.("这是第二句流式回复。");
					return { modelId: "duplex-chat", providerId: "duplex-prov", text: reply };
				},
				createPort: () => ({ modelId: "duplex-chat", models: {}, providerId: "duplex-prov" }),
				id: "duplex-prov",
				listModels: () => [
					{ capabilities: [MODEL_CAPABILITIES.basicChat], id: "duplex-chat" },
					{ capabilities: [MODEL_CAPABILITIES.audioTranscribe], id: "duplex-stt" },
					{ capabilities: [MODEL_CAPABILITIES.audioTts], id: "duplex-tts" },
				],
				synthesizeSpeech: async (req) => {
					synthesizedVoices.push(req.voice ?? "default");
					return {
						audio: new Uint8Array([0x49, 0x44, 0x33, synthesizedVoices.length]),
						durationMs: 360,
						mimeType: "audio/mpeg",
						modelId: "duplex-tts",
						providerId: "duplex-prov",
					};
				},
				transcribeAudio: async () => ({
					language: "zh",
					modelId: "duplex-stt",
					providerId: "duplex-prov",
					text: "呼叫白面鸮",
				}),
			});

			lifecycle.routingPolicies = [
				{
					capability: MODEL_CAPABILITIES.basicChat,
					fallbacks: [],
					primary: { modelId: "duplex-chat", providerId: "duplex-prov" },
				},
				{
					capability: MODEL_CAPABILITIES.audioTranscribe,
					fallbacks: [],
					primary: { modelId: "duplex-stt", providerId: "duplex-prov" },
				},
				{
					capability: MODEL_CAPABILITIES.audioTts,
					fallbacks: [],
					primary: { modelId: "duplex-tts", providerId: "duplex-prov" },
				},
			];

			await lifecycle.pluginHost.invokeRpc("speech-generation.profiles.upsert", {
				id: "ptilopsis-voice",
				name: "Ptilopsis",
				providerBindings: { openai: { voice: "sage" } },
			});
			const persona = await lifecycle.conversationPolicy.upsertPersona({
				name: "Ptilopsis",
				prompt: "You are Ptilopsis.",
				summary: "Duplex test persona",
				voice: { voiceProfileId: "ptilopsis-voice" },
			});
			const chat = await createLocalChat(lifecycle, {
				sessionTitle: "Duplex Call",
				title: "Duplex Voice Chat",
			});
			await lifecycle.conversationPolicy.bindPersona({
				conversationId: chat.sessionId,
				personaId: persona.id,
				scope: "conversation",
			});

			// Issue scoped machine token for ingress:speech-generation
			const issued = (await lifecycle.pluginHost.invokeRpc("speech-generation.tokens.issue", {
				expiresInDays: 30,
				name: "Desktop Voice Overlay",
			})) as MachineTokenCreated;
			expect(issued.secret.startsWith("tsk_m_")).toBe(true);
			expect(issued.token.scopes).toEqual(["ingress:speech-generation"]);

			// Foreign-scoped machine token is rejected on WebSocket upgrade
			const foreign = await auth.machineTokens.create({
				name: "Foreign Token",
				scopes: ["ingress:mcp"],
			});
			const rejected = await new Promise<boolean>((resolve) => {
				const badWs = new WebSocket(
					`${baseWs}/ws/plugins/speech-generation/stream?access_token=${encodeURIComponent(foreign.secret)}`,
				);
				badWs.addEventListener("open", () => {
					badWs.close();
					resolve(false);
				});
				badWs.addEventListener("error", () => resolve(true));
				badWs.addEventListener("close", () => resolve(true));
			});
			expect(rejected).toBe(true);

			// Connect authenticated WebSocket client and run full PCM VAD -> STT -> multi-sentence TTS loop
			const jsonEvents: Array<Record<string, unknown>> = [];
			const binaryChunks: Uint8Array[] = [];

			const ws = new WebSocket(
				`${baseWs}/ws/plugins/speech-generation/stream?access_token=${encodeURIComponent(issued.secret)}`,
			);
			ws.binaryType = "arraybuffer";

			await new Promise<void>((resolve, reject) => {
				ws.addEventListener("open", () => resolve(), { once: true });
				ws.addEventListener("error", () => reject(new Error("ws open failed")), { once: true });
			});

			ws.addEventListener("message", (ev) => {
				if (ev.data instanceof ArrayBuffer) {
					binaryChunks.push(new Uint8Array(ev.data));
					return;
				}
				if (typeof ev.data === "string") {
					jsonEvents.push(JSON.parse(ev.data) as Record<string, unknown>);
				}
			});

			ws.send(
				JSON.stringify({
					conversationId: chat.sessionId,
					sampleRate: 16_000,
					silenceHoldMs: 120,
					type: "session.start",
					vadThreshold: 0.03,
				}),
			);

			for (let i = 0; i < 40 && !jsonEvents.some((e) => e.type === "session.ready"); i += 1) {
				await Bun.sleep(15);
			}
			const ready = jsonEvents.find((e) => e.type === "session.ready");
			expect(ready).toBeDefined();
			expect(ready?.voiceProfileId).toBe("ptilopsis-voice");
			expect(ready?.personaName).toBe("Ptilopsis");

			// Stream 6 frames (120 ms) of 440 Hz tone PCM followed by 8 frames (160 ms) of silence
			const tone = new Int16Array(320);
			for (let i = 0; i < 320; i += 1) {
				tone[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 16_000) * 14_000);
			}
			const silence = new Int16Array(320);
			for (let i = 0; i < 6; i += 1) {
				ws.send(new Uint8Array(tone.buffer));
			}
			for (let i = 0; i < 8; i += 1) {
				ws.send(new Uint8Array(silence.buffer));
			}

			for (let i = 0; i < 60 && !jsonEvents.some((e) => e.type === "turn.complete"); i += 1) {
				await Bun.sleep(20);
			}

			expect(jsonEvents.some((e) => e.type === "vad.speech_start")).toBe(true);
			expect(jsonEvents.some((e) => e.type === "vad.speech_end")).toBe(true);
			expect(jsonEvents.some((e) => e.type === "stt.transcript" && e.text === "呼叫白面鸮")).toBe(
				true,
			);
			expect(jsonEvents.some((e) => e.type === "turn.complete")).toBe(true);
			expect(binaryChunks.length).toBe(2);
			expect(synthesizedVoices).toEqual(["sage", "sage"]);

			ws.send(JSON.stringify({ type: "session.stop" }));
			ws.close();

			const revoked = (await lifecycle.pluginHost.invokeRpc("speech-generation.tokens.revoke", {
				tokenId: issued.token.id,
			})) as { revoked: boolean };
			expect(revoked.revoked).toBe(true);
		} finally {
			await lifecycle.stop();
			await app.stop(true);
		}
	});
});
