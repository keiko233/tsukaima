import { describe, expect, test } from "bun:test";
import { MODEL_CAPABILITIES } from "@tsukaima/sdk";
import {
	createAiProviderModel,
	discoverAiProviderModels,
} from "../src/services/ai-provider-discovery.ts";
import { aiProviderModelCapabilities } from "../src/services/ai-provider-registry.ts";

function fixtureFetch(payload: unknown): typeof globalThis.fetch {
	return (async () => Response.json(payload)) as unknown as typeof globalThis.fetch;
}

describe("live-only model role isolation", () => {
	test("a live-only model never advertises audio.tts or audio.transcribe", () => {
		const live = createAiProviderModel("acme-live-1", {
			capabilities: [MODEL_CAPABILITIES.liveInteractive],
			supportsAudioOutput: true,
			supportsTranscribe: true,
			supportsTts: false,
		});

		const capabilities = aiProviderModelCapabilities(live);
		expect(capabilities).toContain(MODEL_CAPABILITIES.liveInteractive);
		expect(capabilities).not.toContain(MODEL_CAPABILITIES.audioTts);
		expect(capabilities).not.toContain(MODEL_CAPABILITIES.audioTranscribe);
	});

	test("existing tts and stt models keep their audio roles", () => {
		const tts = createAiProviderModel("acme-tts-1", { supportsTts: true });
		expect(aiProviderModelCapabilities(tts)).toContain(MODEL_CAPABILITIES.audioTts);

		const stt = createAiProviderModel("acme-whisper-1", { supportsTranscribe: true });
		expect(aiProviderModelCapabilities(stt)).toContain(MODEL_CAPABILITIES.audioTranscribe);
	});

	test("discovery does not mark live- audio models as tts or transcribe", async () => {
		const result = await discoverAiProviderModels({
			apiKey: "synthetic-key",
			baseUrl: "https://compat.invalid",
			fetch: fixtureFetch({
				data: [
					{ id: "gpt-4o-live-preview", type: "audio" },
					{ id: "whisper-1", type: "audio" },
				],
			}),
			kind: "openai-compatible",
		});

		const live = result.models.find((model) => model.id === "gpt-4o-live-preview");
		expect(live?.supportsTts).toBe(false);
		expect(live?.supportsTranscribe).toBe(false);
		expect(aiProviderModelCapabilities(live!)).not.toContain(MODEL_CAPABILITIES.audioTts);
		expect(aiProviderModelCapabilities(live!)).not.toContain(MODEL_CAPABILITIES.audioTranscribe);

		const stt = result.models.find((model) => model.id === "whisper-1");
		expect(stt?.supportsTranscribe).toBe(true);
	});
});
