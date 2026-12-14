import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { conversations } from "@tsukaima/db";
import { aiProviderModelSchema } from "@tsukaima/contracts";
import { MODEL_CAPABILITIES } from "@tsukaima/sdk";
import {
	ONEBOT_AUDIO_TRANSCRIBE_BINDING,
	ONEBOT_CHANNEL_KIND,
} from "@tsukaima-plugin/onebot-napcat";
import { fetchOneBotInboundMedia } from "../../../plugins/onebot-napcat/src/protocol/inbound-media.ts";
import { createApp } from "../src/app.ts";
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
});
