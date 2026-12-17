import { describe, expect, test } from "bun:test";
import { MODEL_CAPABILITIES } from "@tsukaima/sdk";
import { discoverAiProviderModels } from "../src/services/ai-provider-discovery.ts";
import { discoverGeminiModels } from "../src/services/ai-provider-live-catalog.ts";

function geminiFixtureFetch(payload: unknown): typeof globalThis.fetch {
	return (async () =>
		new Response(JSON.stringify(payload), {
			headers: { "content-type": "application/json" },
			status: 200,
		})) as unknown as typeof globalThis.fetch;
}

const baseOptions = {
	apiKey: "synthetic-key",
	baseUrl: "https://gemini.invalid",
	startedAt: 0,
};

describe("discoverGeminiModels live catalog", () => {
	test("seeds gemini-live-duplex-1 and gemini-live-1 with realtime fields", async () => {
		const result = await discoverGeminiModels({
			...baseOptions,
			fetch: geminiFixtureFetch({
				models: [
					{
						name: "models/gemini-2.5-flash",
						supportedGenerationMethods: ["generateContent"],
					},
				],
			}),
		});

		const duplex = result.models.find((model) => model.id === "gemini-live-duplex-1");
		expect(duplex).toBeDefined();
		expect(duplex?.modelType).toBe("audio");
		expect(duplex?.contextWindow).toBe(64_000);
		expect(duplex?.maxOutputTokens).toBe(64_000);
		expect(duplex?.supportsTts).toBe(false);
		expect(duplex?.supportsTranscribe).toBe(false);
		expect(duplex?.supportsSidechat).toBe(false);
		expect(duplex?.defaultReasoningLevel).toBe("medium");
		expect(duplex?.reasoningLevels).toEqual(["low", "medium", "high"]);
		expect(duplex?.capabilities).toEqual([
			MODEL_CAPABILITIES.liveInteractive,
			MODEL_CAPABILITIES.liveDuplex,
		]);

		const live = result.models.find((model) => model.id === "gemini-live-1");
		expect(live).toBeDefined();
		expect(live?.modelType).toBe("audio");
		expect(live?.contextWindow).toBe(64_000);
		expect(live?.maxOutputTokens).toBe(64_000);
		expect(live?.supportsTts).toBe(false);
		expect(live?.supportsTranscribe).toBe(false);
		expect(live?.supportsSidechat).toBe(false);
		expect(live?.defaultReasoningLevel).toBe("low");
		expect(live?.reasoningLevels).toEqual(["minimal", "low", "medium", "high"]);
		expect(live?.capabilities).toEqual([MODEL_CAPABILITIES.liveInteractive]);

		expect(result.models.some((model) => model.id === "gemini-2.5-flash")).toBe(true);
	});

	test("seeds live models even when the endpoint returns no records", async () => {
		const result = await discoverGeminiModels({
			...baseOptions,
			fetch: geminiFixtureFetch({ models: [] }),
		});

		expect(result.models.map((model) => model.id).toSorted()).toEqual([
			"gemini-live-1",
			"gemini-live-duplex-1",
		]);
	});

	test("enriches an upstream gemini-live-1 record without duplicating it", async () => {
		const result = await discoverGeminiModels({
			...baseOptions,
			fetch: geminiFixtureFetch({
				models: [
					{
						inputTokenLimit: 8_192,
						name: "models/gemini-live-1",
						outputTokenLimit: 4_096,
						supportedGenerationMethods: ["generateContent"],
					},
				],
			}),
		});

		const live = result.models.filter((model) => model.id === "gemini-live-1");
		expect(live).toHaveLength(1);
		expect(live[0]?.modelType).toBe("audio");
		expect(live[0]?.contextWindow).toBe(64_000);
		expect(live[0]?.maxOutputTokens).toBe(64_000);
		expect(live[0]?.supportsSidechat).toBe(false);
		expect(live[0]?.capabilities).toEqual([MODEL_CAPABILITIES.liveInteractive]);
	});

	test("discoverAiProviderModels surfaces seeded live models for gemini profiles", async () => {
		const result = await discoverAiProviderModels({
			apiKey: "synthetic-key",
			baseUrl: "https://gemini.invalid",
			fetch: geminiFixtureFetch({ models: [] }),
			kind: "gemini",
		});

		const ids = result.models.map((model) => model.id);
		expect(ids).toContain("gemini-live-duplex-1");
		expect(ids).toContain("gemini-live-1");
	});
});
