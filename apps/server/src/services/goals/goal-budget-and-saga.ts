import type { GoalBudget, GoalUsage } from "@tsukaima/contracts";
import {
	MonotonicLoopGuard,
	RuntimeBudgetMeter,
	type DispatchQuote,
	type ModelTierPricing,
} from "@tsukaima/core";

export const DEFAULT_MAX_COMPENSATION_REGISTRY_SIZE = 128;
export const DEFAULT_MAX_COMPENSATION_STACK_SIZE = 256;

export type GoalBudgetRegime = "abundant" | "balanced" | "conserving" | "terminal";

export interface GoalBudgetSnapshot {
	readonly budget: Pick<GoalBudget, "maxActions" | "maxModelTurns" | "maxWallTimeMs"> & {
		readonly maxCostUsd?: number | undefined;
	};
	readonly elapsedWallTimeMs?: number | undefined;
	readonly estimatedTokensUsed?: number | undefined;
	readonly maxTokens?: number | undefined;
	readonly usage: Pick<GoalUsage, "actions" | "modelTurns" | "wallTimeMs"> & {
		readonly estimatedCostUsd?: number | undefined;
	};
}

export interface GoalBudgetEvaluation {
	readonly actionsRemaining: number;
	readonly costRemainingUsd: number | undefined;
	readonly minRemainingRatio: number;
	readonly regime: GoalBudgetRegime;
	readonly tokensRemaining: number | undefined;
	readonly turnsRemaining: number;
	readonly wallTimeRemainingMs: number;
}

function escapeXmlAttr(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}

function clampRatio(remaining: number, max: number): number {
	if (max <= 0) return 0;
	if (remaining <= 0) return 0;
	return Math.min(1, remaining / max);
}

/**
 * Evaluates remaining Goal budgets and returns the tightest remaining ratio and regime.
 */
export function evaluateGoalBudget(snapshot: GoalBudgetSnapshot): GoalBudgetEvaluation {
	const actionsRemaining = Math.max(0, snapshot.budget.maxActions - snapshot.usage.actions);
	const turnsRemaining = Math.max(0, snapshot.budget.maxModelTurns - snapshot.usage.modelTurns);
	const wallUsed = Math.max(0, snapshot.elapsedWallTimeMs ?? snapshot.usage.wallTimeMs);
	const wallTimeRemainingMs = Math.max(0, snapshot.budget.maxWallTimeMs - wallUsed);

	const ratios: number[] = [
		clampRatio(actionsRemaining, snapshot.budget.maxActions),
		clampRatio(turnsRemaining, snapshot.budget.maxModelTurns),
		clampRatio(wallTimeRemainingMs, snapshot.budget.maxWallTimeMs),
	];

	let costRemainingUsd: number | undefined;
	if (snapshot.budget.maxCostUsd !== undefined && snapshot.budget.maxCostUsd > 0) {
		const usedCost = Math.max(0, snapshot.usage.estimatedCostUsd ?? 0);
		costRemainingUsd = Math.max(0, snapshot.budget.maxCostUsd - usedCost);
		ratios.push(clampRatio(costRemainingUsd, snapshot.budget.maxCostUsd));
	}

	let tokensRemaining: number | undefined;
	if (snapshot.maxTokens !== undefined && snapshot.maxTokens > 0) {
		const usedTokens = Math.max(0, snapshot.estimatedTokensUsed ?? 0);
		tokensRemaining = Math.max(0, snapshot.maxTokens - usedTokens);
		ratios.push(clampRatio(tokensRemaining, snapshot.maxTokens));
	}

	const minRemainingRatio = Math.min(...ratios);
	const regime: GoalBudgetRegime =
		minRemainingRatio <= 0
			? "terminal"
			: minRemainingRatio <= 0.25
				? "conserving"
				: minRemainingRatio <= 0.6
					? "balanced"
					: "abundant";

	return {
		actionsRemaining,
		costRemainingUsd,
		minRemainingRatio,
		regime,
		tokensRemaining,
		turnsRemaining,
		wallTimeRemainingMs,
	};
}

function regimeDiscipline(regime: GoalBudgetRegime): string {
	switch (regime) {
		case "abundant":
			return "Proceed normally: gather evidence, act deliberately, and verify outcomes.";
		case "balanced":
			return "Stay focused: batch related checks and avoid redundant exploration.";
		case "conserving":
			return "Conserve budget (<=25% remaining): prioritize synthesis and verification over broad exploration; finalize if core objective is met.";
		case "terminal":
			return "Budget exhausted: perform zero speculative calls; summarize verified state and emit GOAL_DONE: or GOAL_ATTENTION: immediately.";
	}
}

/**
 * Pure deterministic BATS `<goal-budget-tracker>` tag formatter. Contains zero timestamps
 * so repeated renders within identical usage states stay prefix-cache stable.
 */
export function formatGoalBudgetTrackerTag(snapshot: GoalBudgetSnapshot): string {
	const evalResult = evaluateGoalBudget(snapshot);
	const wallUsed = Math.max(0, Math.trunc(snapshot.elapsedWallTimeMs ?? snapshot.usage.wallTimeMs));
	const pct = Math.round(evalResult.minRemainingRatio * 100);
	const attrs: string[] = [
		`regime="${escapeXmlAttr(evalResult.regime)}"`,
		`min-remaining-pct="${pct}"`,
		`actions-remaining="${evalResult.actionsRemaining}/${snapshot.budget.maxActions}"`,
		`turns-remaining="${evalResult.turnsRemaining}/${snapshot.budget.maxModelTurns}"`,
		`wall-ms-remaining="${evalResult.wallTimeRemainingMs}/${snapshot.budget.maxWallTimeMs}"`,
	];
	if (evalResult.tokensRemaining !== undefined && snapshot.maxTokens !== undefined) {
		attrs.push(`tokens-remaining="${evalResult.tokensRemaining}/${snapshot.maxTokens}"`);
	}
	if (evalResult.costRemainingUsd !== undefined && snapshot.budget.maxCostUsd !== undefined) {
		attrs.push(
			`cost-usd-remaining="${evalResult.costRemainingUsd.toFixed(4)}/${snapshot.budget.maxCostUsd.toFixed(4)}"`,
		);
	}
	const detailParts = [
		`actions=${evalResult.actionsRemaining}/${snapshot.budget.maxActions}`,
		`turns=${evalResult.turnsRemaining}/${snapshot.budget.maxModelTurns}`,
		`wallMs=${evalResult.wallTimeRemainingMs}/${snapshot.budget.maxWallTimeMs} (used=${wallUsed})`,
	];
	if (evalResult.tokensRemaining !== undefined && snapshot.maxTokens !== undefined) {
		detailParts.push(`tokens=${evalResult.tokensRemaining}/${snapshot.maxTokens}`);
	}
	if (evalResult.costRemainingUsd !== undefined && snapshot.budget.maxCostUsd !== undefined) {
		detailParts.push(
			`costUsd=${evalResult.costRemainingUsd.toFixed(4)}/${snapshot.budget.maxCostUsd.toFixed(4)}`,
		);
	}
	return [
		`<goal-budget-tracker ${attrs.join(" ")}>`,
		`Remaining: ${detailParts.join(", ")}`,
		`Discipline: ${regimeDiscipline(evalResult.regime)}`,
		"</goal-budget-tracker>",
	].join("\n");
}

export interface CompensationStep {
	readonly compensatorName: string;
	readonly execute: () => Promise<void>;
	readonly idempotencyKey: string;
	readonly irreversible?: boolean | undefined;
}

export type CompensationFactory = (args: unknown, result: unknown) => CompensationStep | undefined;

export type CompensationOutcomeStatus =
	| "compensated"
	| "skipped_irreversible"
	| "compensation_failed";

export interface CompensationOutcome {
	readonly compensatorName: string;
	readonly error?: string | undefined;
	readonly idempotencyKey: string;
	readonly status: CompensationOutcomeStatus;
	readonly toolName: string;
}

export interface SagaUnwindReport {
	readonly compensatedCount: number;
	readonly failedCount: number;
	readonly outcomes: readonly CompensationOutcome[];
	readonly requiresOperatorAttention: boolean;
	readonly skippedIrreversibleCount: number;
	readonly totalSteps: number;
}

/**
 * Bounded static registry mapping tool names to deterministic compensation factories.
 * Compensations never invoke an LLM to invent rollback logic.
 */
export class GoalCompensationRegistry {
	readonly #factories = new Map<string, CompensationFactory>();
	readonly #maxEntries: number;

	constructor(maxEntries: number = DEFAULT_MAX_COMPENSATION_REGISTRY_SIZE) {
		this.#maxEntries = Math.max(1, Math.trunc(maxEntries));
	}

	get size(): number {
		return this.#factories.size;
	}

	has(toolName: string): boolean {
		return this.#factories.has(toolName);
	}

	register(toolName: string, factory: CompensationFactory): void {
		if (this.#factories.has(toolName)) {
			this.#factories.delete(toolName);
		} else if (this.#factories.size >= this.#maxEntries) {
			const oldest = this.#factories.keys().next().value;
			if (oldest !== undefined) {
				this.#factories.delete(oldest);
			}
		}
		this.#factories.set(toolName, factory);
	}

	resolve(toolName: string, args: unknown, result: unknown): CompensationStep | undefined {
		const factory = this.#factories.get(toolName);
		return factory === undefined ? undefined : factory(args, result);
	}

	unregister(toolName: string): boolean {
		return this.#factories.delete(toolName);
	}
}

interface RecordedSagaEntry {
	readonly step: CompensationStep;
	readonly toolName: string;
}

/**
 * Bounded LIFO saga compensation stack for a single Goal execution.
 * `unwindLifo()` executes registered compensations strictly in reverse order on failure.
 */
export class GoalCompensationStack {
	readonly #entries: RecordedSagaEntry[] = [];
	readonly #maxSteps: number;
	readonly #seenKeys = new Set<string>();
	readonly #registry: GoalCompensationRegistry | undefined;

	constructor(options?: {
		readonly maxSteps?: number | undefined;
		readonly registry?: GoalCompensationRegistry | undefined;
	}) {
		this.#maxSteps = Math.max(
			1,
			Math.trunc(options?.maxSteps ?? DEFAULT_MAX_COMPENSATION_STACK_SIZE),
		);
		this.#registry = options?.registry;
	}

	get size(): number {
		return this.#entries.length;
	}

	push(toolName: string, step: CompensationStep): boolean {
		if (this.#seenKeys.has(step.idempotencyKey)) {
			return false;
		}
		if (this.#entries.length >= this.#maxSteps) {
			const evicted = this.#entries.shift();
			if (evicted !== undefined) {
				this.#seenKeys.delete(evicted.step.idempotencyKey);
			}
		}
		this.#seenKeys.add(step.idempotencyKey);
		this.#entries.push({ step, toolName });
		return true;
	}

	record(toolName: string, args: unknown, result: unknown): boolean {
		if (this.#registry === undefined) return false;
		const step = this.#registry.resolve(toolName, args, result);
		if (step === undefined) return false;
		return this.push(toolName, step);
	}

	async unwindLifo(): Promise<SagaUnwindReport> {
		const snapshot = this.#entries.toReversed();
		this.#entries.length = 0;
		this.#seenKeys.clear();

		const outcomes: CompensationOutcome[] = [];
		let compensatedCount = 0;
		let failedCount = 0;
		let skippedIrreversibleCount = 0;

		for (const entry of snapshot) {
			const { step, toolName } = entry;
			if (step.irreversible === true) {
				skippedIrreversibleCount += 1;
				outcomes.push({
					compensatorName: step.compensatorName,
					idempotencyKey: step.idempotencyKey,
					status: "skipped_irreversible",
					toolName,
				});
				continue;
			}
			try {
				await step.execute();
				compensatedCount += 1;
				outcomes.push({
					compensatorName: step.compensatorName,
					idempotencyKey: step.idempotencyKey,
					status: "compensated",
					toolName,
				});
			} catch (error) {
				failedCount += 1;
				outcomes.push({
					compensatorName: step.compensatorName,
					error: error instanceof Error ? error.message : String(error),
					idempotencyKey: step.idempotencyKey,
					status: "compensation_failed",
					toolName,
				});
			}
		}

		return {
			compensatedCount,
			failedCount,
			outcomes,
			requiresOperatorAttention: failedCount > 0 || skippedIrreversibleCount > 0,
			skippedIrreversibleCount,
			totalSteps: snapshot.length,
		};
	}
}

/**
 * Overflow-free unbiased combinatorial τ²-Bench estimator:
 * `pass^k = C(c, k) / C(n, k) = prod_{i=0}^{k-1} ((c - i) / (n - i))`.
 * Each factor lies in `(0, 1]`, preventing IEEE-754 intermediate `Infinity / Infinity = NaN` overflow.
 */
export function computeDualControlPassAtK(input: {
	readonly correctTrials: number;
	readonly k: number;
	readonly totalTrials: number;
}): number {
	if (
		!Number.isFinite(input.totalTrials) ||
		!Number.isFinite(input.correctTrials) ||
		!Number.isFinite(input.k)
	) {
		throw new RangeError("Trial counts and k must be finite numbers.");
	}
	const n = Math.trunc(input.totalTrials);
	const c = Math.trunc(input.correctTrials);
	const k = Math.trunc(input.k);
	if (n < 0 || c < 0 || k < 0) {
		throw new RangeError("Trial counts and k must be non-negative integers.");
	}
	if (c > n) {
		throw new RangeError("correctTrials cannot exceed totalTrials.");
	}
	if (k === 0) return 1;
	if (k > n) {
		throw new RangeError("k cannot exceed totalTrials.");
	}
	if (c < k) return 0;
	let prob = 1;
	for (let i = 0; i < k; i += 1) {
		prob *= (c - i) / (n - i);
	}
	return Math.min(1, Math.max(0, prob));
}

export interface DualControlTaskResult {
	readonly correctTrials: number;
	readonly stateDivergentTrials: number;
	readonly taskId: string;
	readonly totalTrials: number;
}

export interface DualControlEvaluationSummary {
	readonly k: number;
	readonly meanPassAtK: number;
	readonly perTask: readonly {
		readonly passAtK: number;
		readonly stateDivergenceRate: number;
		readonly taskId: string;
	}[];
	readonly stateDivergenceRate: number;
}

/**
 * Macro-averages τ²-Bench `pass^k` across tasks and computes dual-control state divergence.
 */
export function evaluateDualControlTaskSet(input: {
	readonly k: number;
	readonly tasks: readonly DualControlTaskResult[];
}): DualControlEvaluationSummary {
	if (input.tasks.length === 0) {
		return {
			k: input.k,
			meanPassAtK: 0,
			perTask: [],
			stateDivergenceRate: 0,
		};
	}

	let sumPassAtK = 0;
	let totalDivergent = 0;
	let totalTrials = 0;
	const perTask = input.tasks.map((task) => {
		const passAtK = computeDualControlPassAtK({
			correctTrials: task.correctTrials,
			k: input.k,
			totalTrials: task.totalTrials,
		});
		const divergenceRate = task.totalTrials > 0 ? task.stateDivergentTrials / task.totalTrials : 0;
		sumPassAtK += passAtK;
		totalDivergent += task.stateDivergentTrials;
		totalTrials += task.totalTrials;
		return {
			passAtK,
			stateDivergenceRate: divergenceRate,
			taskId: task.taskId,
		};
	});

	return {
		k: input.k,
		meanPassAtK: sumPassAtK / input.tasks.length,
		perTask,
		stateDivergenceRate: totalTrials > 0 ? totalDivergent / totalTrials : 0,
	};
}

export interface GoalMeterOptions {
	readonly downstreamInputCostPerMillionUsd?: number | undefined;
	readonly downstreamReaderCount?: number | undefined;
	readonly minReserveUsd?: number | undefined;
}

/**
 * Creates an ADR 0016 MeterRouter runtime budget meter anchored to the remaining USD budget
 * of a Goal snapshot. Returns `undefined` when no USD ceiling is configured.
 */
export function createGoalBudgetMeter(
	snapshot: GoalBudgetSnapshot,
	options: Omit<GoalMeterOptions, "downstreamReaderCount"> = {},
): RuntimeBudgetMeter | undefined {
	const evaluation = evaluateGoalBudget(snapshot);
	if (evaluation.costRemainingUsd === undefined) return undefined;
	return new RuntimeBudgetMeter({
		downstreamInputCostPerMillionUsd: options.downstreamInputCostPerMillionUsd,
		minReserveUsd: options.minReserveUsd,
		totalBudgetUsd: evaluation.costRemainingUsd,
	});
}

/**
 * Creates an ADR 0016 IAL-Scan monotonic outer loop guard bound to a Goal snapshot's
 * remaining actions, turns, and wall-clock budget.
 */
export function createGoalLoopGuard(
	snapshot: GoalBudgetSnapshot,
	nowMs = Date.now(),
	maxRepeatFingerprint = 3,
): MonotonicLoopGuard {
	const evaluation = evaluateGoalBudget(snapshot);
	return new MonotonicLoopGuard({
		deadlineMs: nowMs + evaluation.wallTimeRemainingMs,
		maxRepeatFingerprint,
		maxToolCalls: evaluation.actionsRemaining,
		maxTurns: evaluation.turnsRemaining,
	});
}

/**
 * Quotes affordable model tiers and downstream-aware hard `max_tokens` completion caps
 * for a Goal turn before dispatch.
 */
export function quoteGoalModelDispatch(
	snapshot: GoalBudgetSnapshot,
	tiers: readonly ModelTierPricing[],
	estimatedInputTokens: number,
	options: GoalMeterOptions = {},
): DispatchQuote | undefined {
	const meter = createGoalBudgetMeter(snapshot, options);
	if (meter === undefined) return undefined;
	return meter.quoteDispatch(tiers, estimatedInputTokens, options.downstreamReaderCount ?? 0);
}
