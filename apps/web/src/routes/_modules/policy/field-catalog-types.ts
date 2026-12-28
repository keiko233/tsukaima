import type { ConversationPolicy } from "@tsukaima/contracts";

export type PolicyGroupId = "whenToSpeak" | "pace" | "memoryContext" | "expression";

export type PolicyControlKind =
	| "switch"
	| "select"
	| "number"
	| "text"
	| "list-comma"
	| "list-lines"
	| "quiet-hours";

export interface PolicyFieldOption {
	readonly value: string;
	readonly label: () => string;
}

export interface PolicyCatalogField {
	readonly key: string;
	readonly group: PolicyGroupId;
	readonly common?: boolean;
	readonly kind: PolicyControlKind;
	readonly control?: "segmented";
	readonly label: () => string;
	readonly hint?: () => string;
	readonly options?: readonly PolicyFieldOption[];
	/** Multiplier converting stored value to display value (e.g. 1/1000 for ms -> s). */
	readonly displayScale?: number;
	readonly unit?: () => string;
	readonly min?: number;
	readonly max?: number;
	readonly step?: number;
	readonly optional?: boolean;
	readonly maxItems?: number;
}

export interface PolicyGroupDef {
	readonly id: PolicyGroupId;
	readonly label: () => string;
}

/**
 * Keys intentionally omitted from the field catalog (P-SE-17).
 * `model` and `thinking` are edited via their own dedicated row in SessionPanel.
 */
export const HIDDEN_POLICY_KEYS = [
	"version",
	"capabilities",
	"enabled",
	"model",
	"thinking",
	"pacing.quietUntilMs",
] as const;

export const PACE_PRESETS = {
	fast: {
		burstSettleMs: 600,
		burstMaxWaitMs: 3_000,
		replyDelayEnabled: false,
	},
	natural: {
		burstSettleMs: 1_200,
		burstMaxWaitMs: 5_000,
		replyDelayEnabled: false,
	},
	measured: {
		burstSettleMs: 3_000,
		burstMaxWaitMs: 10_000,
		replyDelayEnabled: true,
		replyDelayMaxMs: 2_000,
	},
} as const;

export type PacePresetId = keyof typeof PACE_PRESETS;

export function detectPacePreset(policy: ConversationPolicy): PacePresetId | null {
	const { burstSettleMs, burstMaxWaitMs, replyDelayEnabled, replyDelayMaxMs } = policy.pacing;
	if (burstSettleMs === 600 && burstMaxWaitMs === 3_000 && !replyDelayEnabled) return "fast";
	if (burstSettleMs === 1_200 && burstMaxWaitMs === 5_000 && !replyDelayEnabled) return "natural";
	if (
		burstSettleMs === 3_000 &&
		burstMaxWaitMs === 10_000 &&
		replyDelayEnabled &&
		replyDelayMaxMs === 2_000
	) {
		return "measured";
	}
	return null;
}

export function getPolicyPath(policy: ConversationPolicy, path: string): unknown {
	let current: unknown = policy;
	for (const part of path.split(".")) {
		if (current === null || typeof current !== "object") return undefined;
		current = (current as Record<string, unknown>)[part];
	}
	return current;
}

export function setPolicyPath(
	policy: ConversationPolicy,
	path: string,
	value: unknown,
): ConversationPolicy {
	const parts = path.split(".");
	const next = structuredClone(policy) as unknown as Record<string, unknown>;
	let cursor: Record<string, unknown> = next;
	for (let index = 0; index < parts.length - 1; index += 1) {
		const part = parts[index]!;
		const child = cursor[part];
		if (child === null || typeof child !== "object") {
			cursor[part] = {};
		}
		cursor = cursor[part] as Record<string, unknown>;
	}
	const leaf = parts.at(-1)!;
	if (value === undefined) {
		delete cursor[leaf];
	} else {
		cursor[leaf] = value;
	}
	return next as unknown as ConversationPolicy;
}

export function policyValuesEqual(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) return true;
	if (left === undefined || right === undefined) return false;
	return JSON.stringify(left) === JSON.stringify(right);
}
