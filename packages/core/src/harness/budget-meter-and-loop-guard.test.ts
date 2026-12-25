import { describe, expect, test } from "bun:test";
import {
	MonotonicLoopGuard,
	RuntimeBudgetMeter,
	type ModelTierPricing,
} from "./budget-meter-and-loop-guard.ts";

describe("MeterRouter budget meter & IAL-Scan monotonic loop guard", () => {
	const tiers: readonly ModelTierPricing[] = [
		{
			id: "fast-mini",
			inputCostPerMillionUsd: 0.15,
			maxContextTokens: 128_000,
			outputCostPerMillionUsd: 0.6,
			priorityRank: 1,
		},
		{
			id: "strong-pro",
			inputCostPerMillionUsd: 3.0,
			maxContextTokens: 200_000,
			outputCostPerMillionUsd: 15.0,
			priorityRank: 2,
		},
	];

	test("prunes unaffordable strong tier and factors downstream reader cost into max_tokens", () => {
		const meter = new RuntimeBudgetMeter({
			downstreamInputCostPerMillionUsd: 1.0,
			minReserveUsd: 0.001,
			totalBudgetUsd: 0.01,
		});

		const initial = meter.quoteDispatch(tiers, 2_000, 1);
		expect(initial.affordableTiers.map((t) => t.id)).toEqual(["strong-pro", "fast-mini"]);
		// strong-pro: available = 0.01 - 0.006 - 0.001 = 0.003; marginal = (15 + 1)/1e6 = 1.6e-5 -> floor(187.5) = 187
		expect(initial.maxCompletionTokensByTier["strong-pro"]).toBe(187);

		// Spend $0.0075 on strong-pro
		meter.recordBilledUsage(tiers[1]!, {
			inputTokens: 1_500,
			outputTokens: 200,
			tierId: "strong-pro",
		});
		expect(meter.remainingBudgetUsd).toBeCloseTo(0.0025, 6);

		// Now strong-pro cannot afford 2,000 input tokens ($0.006), only fast-mini remains
		const degraded = meter.quoteDispatch(tiers, 2_000, 0);
		expect(degraded.affordableTiers.map((t) => t.id)).toEqual(["fast-mini"]);
		expect(degraded.maxCompletionTokensByTier["fast-mini"]).toBeGreaterThan(1_000);
	});

	test("blocks infinite semantic repeat loops and enforces monotonic child bounds", () => {
		const guard = new MonotonicLoopGuard({
			deadlineMs: 10_000,
			maxRepeatFingerprint: 2,
			maxToolCalls: 5,
			maxTurns: 3,
		});

		expect(guard.consumeTurn(1_000).allowed).toBe(true);
		expect(guard.consumeToolCall("search:q=foo", 1_100).allowed).toBe(true);
		expect(guard.consumeToolCall("search:q=foo", 1_200).allowed).toBe(true);
		const repeatStop = guard.consumeToolCall("search:q=foo", 1_300);
		expect(repeatStop).toEqual({ allowed: false, reason: "semantic_repeat_loop" });

		const child = guard.deriveChildBounds({
			maxToolCalls: 10,
			maxTurns: 10,
			nowMs: 2_000,
			timeoutMs: 20_000,
		});
		expect(child.maxTurns).toBe(2);
		expect(child.maxToolCalls).toBe(3);
		expect(child.deadlineMs).toBe(10_000);

		expect(guard.consumeTurn(10_000)).toEqual({ allowed: false, reason: "deadline_exceeded" });
	});
});
