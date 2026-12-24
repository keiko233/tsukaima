import { describe, expect, test } from "bun:test";
import {
	GoalCompensationRegistry,
	GoalCompensationStack,
	computeDualControlPassAtK,
	evaluateDualControlTaskSet,
	evaluateGoalBudget,
	formatGoalBudgetTrackerTag,
} from "../src/services/goals/goal-budget-and-saga.ts";
import { goalBudgetPromptLines } from "../src/services/goals/goal-notebook-prompt.ts";

describe("BATS goal budget tracker", () => {
	test("classifies abundant, balanced, conserving, and terminal regimes accurately", () => {
		const baseBudget = {
			maxActions: 20,
			maxModelTurns: 10,
			maxWallTimeMs: 100_000,
		};

		expect(
			evaluateGoalBudget({
				budget: baseBudget,
				usage: { actions: 2, modelTurns: 1, wallTimeMs: 10_000 },
			}).regime,
		).toBe("abundant");

		expect(
			evaluateGoalBudget({
				budget: baseBudget,
				usage: { actions: 10, modelTurns: 5, wallTimeMs: 40_000 },
			}).regime,
		).toBe("balanced");

		expect(
			evaluateGoalBudget({
				budget: baseBudget,
				usage: { actions: 16, modelTurns: 6, wallTimeMs: 50_000 },
			}).regime,
		).toBe("conserving");

		expect(
			evaluateGoalBudget({
				budget: baseBudget,
				usage: { actions: 20, modelTurns: 6, wallTimeMs: 50_000 },
			}).regime,
		).toBe("terminal");

		expect(
			evaluateGoalBudget({
				budget: { ...baseBudget, maxCostUsd: 1.0 },
				maxTokens: 10_000,
				estimatedTokensUsed: 8_000,
				usage: { actions: 1, estimatedCostUsd: 0.1, modelTurns: 1, wallTimeMs: 1_000 },
			}).regime,
		).toBe("conserving");
	});

	test("formatGoalBudgetTrackerTag is deterministic and wired through goalBudgetPromptLines", () => {
		const snapshot = {
			budget: { maxActions: 10, maxModelTurns: 8, maxWallTimeMs: 60_000, maxCostUsd: 2.5 },
			estimatedTokensUsed: 3_000,
			maxTokens: 10_000,
			usage: { actions: 8, estimatedCostUsd: 1.25, modelTurns: 4, wallTimeMs: 20_000 },
		};
		const tag1 = formatGoalBudgetTrackerTag(snapshot);
		const tag2 = formatGoalBudgetTrackerTag(snapshot);
		expect(tag1).toBe(tag2);
		expect(tag1).toContain('<goal-budget-tracker regime="conserving"');
		expect(tag1).toContain('actions-remaining="2/10"');
		expect(tag1).toContain('tokens-remaining="7000/10000"');
		expect(tag1).toContain('cost-usd-remaining="1.2500/2.5000"');
		expect(goalBudgetPromptLines(undefined)).toEqual([]);
		expect(goalBudgetPromptLines(snapshot)).toEqual([tag1]);
	});
});

describe("RAC deterministic LIFO saga compensation", () => {
	test("unwinds registered compensators in strict LIFO order with idempotency deduplication", async () => {
		const log: string[] = [];
		const registry = new GoalCompensationRegistry(4);
		registry.register("create_file", (args) => {
			const path = (args as { path: string }).path;
			return {
				compensatorName: "delete_file",
				execute: async () => {
					log.push(`undo:${path}`);
				},
				idempotencyKey: `file:${path}`,
			};
		});

		const stack = new GoalCompensationStack({ maxSteps: 10, registry });
		expect(stack.record("create_file", { path: "/tmp/a" }, { ok: true })).toBe(true);
		expect(stack.record("create_file", { path: "/tmp/a" }, { ok: true })).toBe(false);
		expect(stack.record("create_file", { path: "/tmp/b" }, { ok: true })).toBe(true);
		expect(stack.record("unregistered_tool", {}, {})).toBe(false);
		expect(stack.size).toBe(2);

		const report = await stack.unwindLifo();
		expect(log).toEqual(["undo:/tmp/b", "undo:/tmp/a"]);
		expect(report.compensatedCount).toBe(2);
		expect(report.failedCount).toBe(0);
		expect(report.skippedIrreversibleCount).toBe(0);
		expect(report.requiresOperatorAttention).toBe(false);
		expect(stack.size).toBe(0);
	});

	test("marks requiresOperatorAttention when a step is irreversible or compensation fails", async () => {
		const stack = new GoalCompensationStack();
		stack.push("step_ok", {
			compensatorName: "undo_ok",
			execute: async () => {},
			idempotencyKey: "k1",
		});
		stack.push("step_irrev", {
			compensatorName: "cannot_undo_send",
			execute: async () => {
				throw new Error("should not execute");
			},
			idempotencyKey: "k2",
			irreversible: true,
		});
		stack.push("step_fail", {
			compensatorName: "undo_fail",
			execute: async () => {
				throw new Error("disk busy");
			},
			idempotencyKey: "k3",
		});

		const report = await stack.unwindLifo();
		expect(report.totalSteps).toBe(3);
		expect(report.compensatedCount).toBe(1);
		expect(report.skippedIrreversibleCount).toBe(1);
		expect(report.failedCount).toBe(1);
		expect(report.requiresOperatorAttention).toBe(true);
		expect(report.outcomes[0]?.status).toBe("compensation_failed");
		expect(report.outcomes[0]?.error).toBe("disk busy");
		expect(report.outcomes[1]?.status).toBe("skipped_irreversible");
		expect(report.outcomes[2]?.status).toBe("compensated");
	});

	test("enforces bounded capacity for registry and stack", () => {
		const registry = new GoalCompensationRegistry(2);
		registry.register("t1", () => undefined);
		registry.register("t2", () => undefined);
		registry.register("t3", () => undefined);
		expect(registry.size).toBe(2);
		expect(registry.has("t1")).toBe(false);
		expect(registry.has("t3")).toBe(true);

		const stack = new GoalCompensationStack({ maxSteps: 2 });
		stack.push("s1", { compensatorName: "u1", execute: async () => {}, idempotencyKey: "1" });
		stack.push("s2", { compensatorName: "u2", execute: async () => {}, idempotencyKey: "2" });
		stack.push("s3", { compensatorName: "u3", execute: async () => {}, idempotencyKey: "3" });
		expect(stack.size).toBe(2);
	});
});

describe("τ²-Bench dual-control pass^k estimator", () => {
	test("computes exact unbiased combinatorial pass^k values and avoids IEEE-754 overflow at large n", () => {
		expect(computeDualControlPassAtK({ correctTrials: 3, k: 2, totalTrials: 5 })).toBeCloseTo(
			3 / 10,
			10,
		);
		expect(computeDualControlPassAtK({ correctTrials: 1, k: 2, totalTrials: 5 })).toBe(0);
		expect(computeDualControlPassAtK({ correctTrials: 5, k: 5, totalTrials: 5 })).toBe(1);
		expect(computeDualControlPassAtK({ correctTrials: 2, k: 0, totalTrials: 5 })).toBe(1);

		// Large n=1100, k=550 where C(1100, 550) > Number.MAX_VALUE must NOT produce NaN!
		const largeAllCorrect = computeDualControlPassAtK({
			correctTrials: 1_100,
			k: 550,
			totalTrials: 1_100,
		});
		expect(largeAllCorrect).toBe(1);
		const largePartial = computeDualControlPassAtK({
			correctTrials: 1_099,
			k: 550,
			totalTrials: 1_100,
		});
		expect(Number.isFinite(largePartial)).toBe(true);
		expect(largePartial).toBeCloseTo(550 / 1_100, 10);

		expect(() => computeDualControlPassAtK({ correctTrials: 6, k: 2, totalTrials: 5 })).toThrow(
			RangeError,
		);
		expect(() =>
			computeDualControlPassAtK({ correctTrials: Number.NaN, k: 1, totalTrials: 5 }),
		).toThrow(RangeError);
	});

	test("evaluateDualControlTaskSet aggregates macro pass^k and state divergence rate", () => {
		const summary = evaluateDualControlTaskSet({
			k: 2,
			tasks: [
				{ correctTrials: 4, stateDivergentTrials: 1, taskId: "task-a", totalTrials: 4 },
				{ correctTrials: 0, stateDivergentTrials: 3, taskId: "task-b", totalTrials: 4 },
			],
		});
		expect(summary.meanPassAtK).toBeCloseTo(0.5, 10);
		expect(summary.stateDivergenceRate).toBeCloseTo(0.5, 10);
		expect(summary.perTask).toHaveLength(2);
	});
});
