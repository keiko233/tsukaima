import { describe, expect, test } from "bun:test";
import type { ModelTierPricing } from "@tsukaima/core";
import {
	createGoalBudgetMeter,
	createGoalLoopGuard,
	quoteGoalModelDispatch,
	type GoalBudgetSnapshot,
} from "./goal-budget-and-saga.ts";

const TIERS: readonly ModelTierPricing[] = [
	{
		id: "frontier",
		inputCostPerMillionUsd: 10,
		maxContextTokens: 128_000,
		minCompletionTokens: 256,
		outputCostPerMillionUsd: 30,
		priorityRank: 2,
	},
	{
		id: "fast",
		inputCostPerMillionUsd: 0.25,
		maxContextTokens: 128_000,
		minCompletionTokens: 64,
		outputCostPerMillionUsd: 1,
		priorityRank: 1,
	},
];

describe("goal-budget-and-saga ADR 0016 meter and loop guard wiring", () => {
	const snapshot: GoalBudgetSnapshot = {
		budget: {
			maxActions: 10,
			maxCostUsd: 0.05,
			maxModelTurns: 6,
			maxWallTimeMs: 60_000,
		},
		usage: {
			actions: 7,
			estimatedCostUsd: 0.045,
			modelTurns: 4,
			wallTimeMs: 40_000,
		},
	};

	test("quoteGoalModelDispatch prunes unaffordable tiers and enforces hard completion caps", () => {
		const quote = quoteGoalModelDispatch(snapshot, TIERS, 2_000, {
			downstreamInputCostPerMillionUsd: 0.25,
			downstreamReaderCount: 2,
			minReserveUsd: 0.001,
		});
		expect(quote).toBeDefined();
		expect(quote!.remainingBudgetUsd).toBeCloseTo(0.005, 6);
		expect(quote!.affordableTiers.map((t) => t.id)).toEqual(["fast"]);
		expect(quote!.maxCompletionTokensByTier.fast).toBeGreaterThan(1_000);
		expect(quote!.maxCompletionTokensByTier.frontier).toBeUndefined();
	});

	test("createGoalBudgetMeter returns undefined when maxCostUsd is unset", () => {
		const noUsd: GoalBudgetSnapshot = {
			budget: { maxActions: 5, maxModelTurns: 5, maxWallTimeMs: 10_000 },
			usage: { actions: 1, modelTurns: 1, wallTimeMs: 1_000 },
		};
		expect(createGoalBudgetMeter(noUsd)).toBeUndefined();
	});

	test("createGoalLoopGuard enforces remaining actions, turns, and wall-clock deadline monotonically", () => {
		const guard = createGoalLoopGuard(snapshot, 100_000, 2);
		expect(guard.consumeTurn(105_000).allowed).toBe(true);
		expect(guard.consumeTurn(110_000).allowed).toBe(true);
		const thirdTurn = guard.consumeTurn(115_000);
		expect(thirdTurn.allowed).toBe(false);
		if (!thirdTurn.allowed) expect(thirdTurn.reason).toBe("turn_budget_exhausted");

		const child = guard.deriveChildBounds({ maxToolCalls: 10, nowMs: 115_000, timeoutMs: 30_000 });
		expect(child.maxToolCalls).toBe(3);
		expect(child.deadlineMs).toBe(120_000);
	});
});
