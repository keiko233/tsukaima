import { describe, expect, test } from "bun:test";
import { ModelUsageLedger } from "@tsukaima/core";
import { aggregateRoleUsage } from "../src/rpc/model-routing-view.ts";

describe("aggregateRoleUsage", () => {
	test("sums optional duration and cost fields when records carry them", () => {
		const ledger = new ModelUsageLedger();
		ledger.recordUsage({
			audioSeconds: 12.5,
			audioVideoSeconds: 3,
			cachedInputTokens: 40,
			capability: "audio.live_interactive",
			costUsd: 0.25,
			inputTokens: 100,
			modelId: "gemini-live-1",
			outputTokens: 20,
			providerId: "gemini",
			thoughtTokens: 7,
		});
		ledger.recordUsage({
			audioSeconds: 7.5,
			cachedInputTokens: 10,
			capability: "audio.live_interactive",
			costUsd: 0.5,
			inputTokens: 50,
			modelId: "gemini-live-1",
			outputTokens: 5,
			providerId: "gemini",
			thoughtTokens: 3,
		});
		const aggregate = aggregateRoleUsage(
			ledger.records.filter((record) => record.capability === "audio.live_interactive"),
		);
		expect(aggregate).toEqual({
			audioSeconds: 20,
			audioVideoSeconds: 3,
			cachedInputTokens: 50,
			calls: 2,
			costUsd: 0.75,
			inputTokens: 150,
			outputTokens: 25,
			thoughtTokens: 10,
		});
	});

	test("omits optional fields entirely when no record carries them", () => {
		const ledger = new ModelUsageLedger();
		ledger.recordUsage({
			capability: "audio.tts",
			inputTokens: 10,
			modelId: "tts-1",
			outputTokens: 4,
			providerId: "provider-a",
		});
		const aggregate = aggregateRoleUsage(ledger.records);
		expect(aggregate).toEqual({ calls: 1, inputTokens: 10, outputTokens: 4 });
		expect("costUsd" in aggregate).toBe(false);
		expect("thoughtTokens" in aggregate).toBe(false);
		expect("audioSeconds" in aggregate).toBe(false);
	});

	test("counts records without an explicit count as one call each", () => {
		const ledger = new ModelUsageLedger();
		ledger.recordUsage({ capability: "embedding", modelId: "embed-1", providerId: "provider-a" });
		ledger.recordUsage({
			capability: "embedding",
			count: 3,
			modelId: "embed-1",
			providerId: "provider-a",
		});
		expect(aggregateRoleUsage(ledger.records).calls).toBe(4);
	});
});
