import { describe, expect, test } from "bun:test";
import {
	LocalModelRegistry,
	MODEL_CAPABILITIES,
	resolveToolName,
	type PluginSpeechSynthesizeRequest,
} from "./index.ts";

describe("speech synthesis capability port", () => {
	test("routes synthesizeSpeech to the first configured audio.tts provider and resolves modelId", async () => {
		const calls: PluginSpeechSynthesizeRequest[] = [];
		const models = new LocalModelRegistry();
		models.registerProvider({
			createPort: () => ({ modelId: "chat-1", models: {}, providerId: "chat-only" }),
			id: "chat-only",
			listModels: () => [{ capabilities: [MODEL_CAPABILITIES.basicChat], id: "chat-1" }],
		});
		models.registerProvider({
			createPort: () => ({ modelId: "tts-hd", models: {}, providerId: "voice-main" }),
			id: "voice-main",
			listModels: () => [
				{
					capabilities: [MODEL_CAPABILITIES.audioTts],
					id: "tts-hd",
					output: ["audio"],
				},
			],
			synthesizeSpeech: async (req) => {
				calls.push(req);
				return {
					audio: new Uint8Array([0x49, 0x44, 0x33, 0x04]),
					mimeType: "audio/mpeg",
					modelId: req.modelId ?? "tts-hd",
					providerId: "voice-main",
				};
			},
		});

		const result = await models.synthesizeSpeech({
			format: "mp3",
			speed: 1.1,
			text: "Good morning!",
			voice: "alloy",
		});
		expect(result.providerId).toBe("voice-main");
		expect(result.modelId).toBe("tts-hd");
		expect(result.mimeType).toBe("audio/mpeg");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.modelId).toBe("tts-hd");
	});

	test("supports object-shaped speechSynthesize port, referenceAudios, and abort checks", async () => {
		const models = new LocalModelRegistry();
		let seenRefCount = 0;
		models.registerProvider({
			createPort: () => ({ modelId: "cosyvoice-2", models: {}, providerId: "siliconflow" }),
			id: "siliconflow",
			listModels: () => [{ capabilities: [MODEL_CAPABILITIES.audioTts], id: "cosyvoice-2" }],
			speechSynthesize: {
				synthesizeSpeech: (req) => {
					seenRefCount = req.referenceAudios?.length ?? 0;
					return {
						audio: new Uint8Array([1, 2, 3]),
						mimeType: "audio/wav",
						modelId: req.modelId ?? "cosyvoice-2",
						providerId: "siliconflow",
					};
				},
			},
		});

		const res = await models.synthesizeSpeech({
			modelId: "cosyvoice-2",
			providerId: "siliconflow",
			referenceAudios: [
				{
					audio: new Uint8Array([9, 9, 9]),
					mimeType: "audio/wav",
					promptText: "Reference sample line.",
				},
			],
			text: "Zero-shot voice cloning test.",
		});
		expect(res.providerId).toBe("siliconflow");
		expect(seenRefCount).toBe(1);

		const aborted = new AbortController();
		aborted.abort();
		await expect(
			models.synthesizeSpeech({ signal: aborted.signal, text: "Should abort" }),
		).rejects.toThrow("aborted");
	});

	test("resolves speech-generation provider-safe tool names back to canonical tool id", () => {
		expect(resolveToolName("speech-generation_generate_speech")).toBe(
			"speech-generation.generate_speech",
		);
	});
});
