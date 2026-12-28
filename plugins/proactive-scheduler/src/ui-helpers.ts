import type { ProactivePolicy } from "./domain.ts";

export interface GateRow {
	readonly gate: string;
	readonly status: string;
	readonly reason?: string;
	readonly detail?: string;
}

export interface SimulationRow {
	readonly conversationId: string;
	readonly eligible: boolean;
	readonly reason?: string;
	readonly gates: readonly GateRow[];
	readonly dryRun: true;
}

export interface DecisionRow {
	readonly conversationId: string;
	readonly createdAtMs: number;
	readonly deliveryStatus: string | null;
	readonly gateResult: string;
	readonly id: string;
	readonly kind: string;
	readonly marker: string | null;
	readonly skippedReason: string | null;
}

export interface OverviewResponse {
	readonly enabled: boolean;
	readonly globalPolicy: ProactivePolicy;
	readonly overrides: readonly {
		readonly policy: ProactivePolicy;
		readonly scope: string;
		readonly scopeId: string;
	}[];
	readonly stats: {
		readonly decisions: number;
		readonly delivered: number;
		readonly pending: number;
		readonly skipped: number;
		readonly tasks: number;
	};
	readonly tick: { readonly intervalMs: number; readonly taskId: string | null };
}

export interface PolicyDraft {
	readonly dailyCap: string;
	readonly hourlyCap: string;
	readonly cooldown: string;
	readonly backoff: string;
	readonly minMessages: string;
	readonly minIdle: string;
	readonly maxIdle: string;
	readonly minWarmness: string;
	readonly probability: string;
	readonly quietRanges: string;
}

export const DEFAULT_POLICY_DRAFT: PolicyDraft = {
	dailyCap: "5",
	hourlyCap: "2",
	cooldown: "15",
	backoff: "10",
	minMessages: "3",
	minIdle: "20",
	maxIdle: "360",
	minWarmness: "0.25",
	probability: "0.15",
	quietRanges: "",
};

export function minutes(ms: number): string {
	return String(Math.round(ms / 60_000));
}

export const toMs = (value: string): number => Math.max(0, Math.round(Number(value) || 0)) * 60_000;
export const toRatio = (value: string): number => Math.min(1, Math.max(0, Number(value) || 0));

export function draftFromPolicy(policy: ProactivePolicy): PolicyDraft {
	return {
		dailyCap: String(policy.dailyCap),
		hourlyCap: String(policy.hourlyCap),
		cooldown: minutes(policy.cooldownMs),
		backoff: minutes(policy.backoffMs),
		minMessages: String(policy.minMessages),
		minIdle: minutes(policy.minIdleMs),
		maxIdle: minutes(policy.maxIdleMs),
		minWarmness: String(policy.minWarmness),
		probability: String(policy.probability),
		quietRanges: policy.quietHours.ranges.map((range) => `${range.start}-${range.end}`).join(", "),
	};
}

export function countDraftDiffs(draft: PolicyDraft, baseline: PolicyDraft): number {
	let count = 0;
	for (const key of Object.keys(draft) as (keyof PolicyDraft)[]) {
		if (draft[key] !== baseline[key]) count += 1;
	}
	return count;
}
