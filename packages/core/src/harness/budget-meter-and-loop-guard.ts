/**
 * Literature Basis:
 * - MeterRouter (Xu et al., arXiv:2611.34327v1, Nov 2026): "The Meter" runtime budget guard
 *   updates remaining budget `b_{i+1} = b_i - C_i` from actual billed cost, prunes unaffordable
 *   model tiers prior to dispatch, and computes downstream-aware hard completion caps
 *   `q_i = floor((b_i - rho_i - R_i) / mu_i)`, achieving >= 99.98% budget compliance at -82% cost.
 * - IAL-Scan (Hou et al., arXiv:2607.01641v1, Jul 2026): Uncovers Infinite Agentic Loops across
 *   6,549 repos (95.6% causing cost exhaustion/DoS) from unbounded retries (25.0%), tool loops
 *   (23.5%), and multi-agent chat (20.6%). Enforces a monotonically decreasing outer execution
 *   envelope (turns + tool calls + USD + wall-clock) and semantic repeat-loop detection.
 */

export interface ModelTierPricing {
	readonly id: string;
	readonly inputCostPerMillionUsd: number;
	readonly maxContextTokens: number;
	readonly minCompletionTokens?: number | undefined;
	readonly outputCostPerMillionUsd: number;
	readonly priorityRank: number;
}

export interface BudgetMeterConfig {
	readonly downstreamInputCostPerMillionUsd?: number | undefined;
	readonly minReserveUsd?: number | undefined;
	readonly totalBudgetUsd: number;
}

export interface DispatchQuote {
	readonly affordableTiers: readonly ModelTierPricing[];
	readonly maxCompletionTokensByTier: Readonly<Record<string, number>>;
	readonly remainingBudgetUsd: number;
}

export interface ActualUsageRecord {
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly tierId: string;
}

export function computeActualCallCostUsd(
	pricing: ModelTierPricing,
	inputTokens: number,
	outputTokens: number,
): number {
	const safeIn = Math.max(0, inputTokens);
	const safeOut = Math.max(0, outputTokens);
	return (
		(safeIn * pricing.inputCostPerMillionUsd + safeOut * pricing.outputCostPerMillionUsd) /
		1_000_000
	);
}

/**
 * MeterRouter "The Meter": deterministic per-run monetary budget tracker with downstream-aware
 * hard completion token cap calculation.
 */
export class RuntimeBudgetMeter {
	private remainingUsd: number;
	private spentUsd = 0;
	private readonly reserveUsd: number;
	private readonly downstreamInputCostPerMillionUsd: number;

	constructor(config: BudgetMeterConfig) {
		this.remainingUsd = Math.max(0, config.totalBudgetUsd);
		this.reserveUsd = Math.max(0, config.minReserveUsd ?? 0);
		this.downstreamInputCostPerMillionUsd = Math.max(
			0,
			config.downstreamInputCostPerMillionUsd ?? 0,
		);
	}

	get remainingBudgetUsd(): number {
		return this.remainingUsd;
	}

	get totalSpentUsd(): number {
		return this.spentUsd;
	}

	/**
	 * Prunes unaffordable model tiers and computes MeterRouter's downstream-aware completion cap:
	 * `q_i = floor((b_i - rho_i - R_i) / mu_i)`, where `rho_i` is input cost, `R_i` is reserve,
	 * and `mu_i` is marginal output cost + downstream successor input cost per token.
	 */
	quoteDispatch(
		tiers: readonly ModelTierPricing[],
		estimatedInputTokens: number,
		downstreamReaderCount = 0,
	): DispatchQuote {
		const safeIn = Math.max(0, estimatedInputTokens);
		const safeReaders = Math.max(0, downstreamReaderCount);
		const affordableTiers: ModelTierPricing[] = [];
		const maxCompletionTokensByTier: Record<string, number> = {};

		for (const tier of tiers) {
			if (safeIn >= tier.maxContextTokens) continue;
			const inputCost = (safeIn * tier.inputCostPerMillionUsd) / 1_000_000;
			const marginalPerToken =
				(tier.outputCostPerMillionUsd + safeReaders * this.downstreamInputCostPerMillionUsd) /
				1_000_000;
			const availableForOutput = this.remainingUsd - inputCost - this.reserveUsd;
			if (availableForOutput <= 0) continue;

			const contextHeadroom = Math.max(0, tier.maxContextTokens - safeIn);
			const budgetTokens =
				marginalPerToken <= 0 ? contextHeadroom : Math.floor(availableForOutput / marginalPerToken);
			const capped = Math.min(contextHeadroom, budgetTokens);
			const minRequired = tier.minCompletionTokens ?? 32;
			if (capped < minRequired) continue;

			affordableTiers.push(tier);
			maxCompletionTokensByTier[tier.id] = capped;
		}

		const sortedTiers = affordableTiers.toSorted((a, b) => b.priorityRank - a.priorityRank);
		return {
			affordableTiers: sortedTiers,
			maxCompletionTokensByTier,
			remainingBudgetUsd: this.remainingUsd,
		};
	}

	recordBilledUsage(pricing: ModelTierPricing, usage: ActualUsageRecord): number {
		const cost = computeActualCallCostUsd(pricing, usage.inputTokens, usage.outputTokens);
		this.spentUsd += cost;
		this.remainingUsd = Math.max(0, this.remainingUsd - cost);
		return cost;
	}
}

export interface MonotonicLoopBounds {
	readonly deadlineMs: number;
	readonly maxRepeatFingerprint?: number | undefined;
	readonly maxToolCalls: number;
	readonly maxTurns: number;
}

export type LoopGuardVerdict =
	| { readonly allowed: true; readonly remainingToolCalls: number; readonly remainingTurns: number }
	| {
			readonly allowed: false;
			readonly reason:
				| "deadline_exceeded"
				| "semantic_repeat_loop"
				| "tool_budget_exhausted"
				| "turn_budget_exhausted";
	  };

/**
 * IAL-Scan dominating outer execution bound controller. Guarantees every nested retry, tool
 * iteration, or subagent handoff receives a strictly non-increasing budget slice.
 */
export class MonotonicLoopGuard {
	private turnsUsed = 0;
	private toolCallsUsed = 0;
	private readonly fingerprintCounts = new Map<string, number>();
	private readonly maxRepeat: number;

	constructor(private readonly bounds: MonotonicLoopBounds) {
		this.maxRepeat = Math.max(2, bounds.maxRepeatFingerprint ?? 3);
	}

	consumeTurn(nowMs = Date.now()): LoopGuardVerdict {
		if (nowMs >= this.bounds.deadlineMs) {
			return { allowed: false, reason: "deadline_exceeded" };
		}
		if (this.turnsUsed >= this.bounds.maxTurns) {
			return { allowed: false, reason: "turn_budget_exhausted" };
		}
		this.turnsUsed += 1;
		return {
			allowed: true,
			remainingToolCalls: Math.max(0, this.bounds.maxToolCalls - this.toolCallsUsed),
			remainingTurns: Math.max(0, this.bounds.maxTurns - this.turnsUsed),
		};
	}

	consumeToolCall(semanticFingerprint: string, nowMs = Date.now()): LoopGuardVerdict {
		if (nowMs >= this.bounds.deadlineMs) {
			return { allowed: false, reason: "deadline_exceeded" };
		}
		if (this.toolCallsUsed >= this.bounds.maxToolCalls) {
			return { allowed: false, reason: "tool_budget_exhausted" };
		}
		const normalized = semanticFingerprint.trim().slice(0, 256);
		const nextCount = (this.fingerprintCounts.get(normalized) ?? 0) + 1;
		this.fingerprintCounts.set(normalized, nextCount);
		if (nextCount > this.maxRepeat) {
			return { allowed: false, reason: "semantic_repeat_loop" };
		}
		this.toolCallsUsed += 1;
		return {
			allowed: true,
			remainingToolCalls: Math.max(0, this.bounds.maxToolCalls - this.toolCallsUsed),
			remainingTurns: Math.max(0, this.bounds.maxTurns - this.turnsUsed),
		};
	}

	/**
	 * Derives a strictly bounded child envelope for subagent handoffs or nested retries.
	 */
	deriveChildBounds(cap: {
		readonly maxToolCalls?: number | undefined;
		readonly maxTurns?: number | undefined;
		readonly timeoutMs?: number | undefined;
		readonly nowMs?: number | undefined;
	}): MonotonicLoopBounds {
		const now = cap.nowMs ?? Date.now();
		const remTurns = Math.max(0, this.bounds.maxTurns - this.turnsUsed);
		const remTools = Math.max(0, this.bounds.maxToolCalls - this.toolCallsUsed);
		const childDeadline =
			cap.timeoutMs !== undefined
				? Math.min(this.bounds.deadlineMs, now + Math.max(0, cap.timeoutMs))
				: this.bounds.deadlineMs;
		return {
			deadlineMs: childDeadline,
			maxRepeatFingerprint: this.maxRepeat,
			maxToolCalls:
				cap.maxToolCalls !== undefined
					? Math.min(remTools, Math.max(0, cap.maxToolCalls))
					: remTools,
			maxTurns:
				cap.maxTurns !== undefined ? Math.min(remTurns, Math.max(0, cap.maxTurns)) : remTurns,
		};
	}
}
