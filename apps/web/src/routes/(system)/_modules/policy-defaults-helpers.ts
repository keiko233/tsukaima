import {
	conversationCompactionPresets,
	defaultConversationPolicy,
	type ConversationCompactionPreset,
	type ConversationPolicy,
	type QuietHoursPolicy,
} from "@tsukaima/contracts";
import { m } from "@/paraglide/messages";
import {
	getPolicyPath,
	POLICY_FIELD_CATALOG,
	policyValuesEqual,
	type PolicyCatalogField,
} from "../../_modules/policy/field-catalog";

export type CompactionPresetChoice = ConversationCompactionPreset | "custom";

export function detectCompactionPreset(policy: ConversationPolicy): CompactionPresetChoice {
	const current = policy.compaction;
	for (const preset of ["aggressive", "balanced", "conservative"] as const) {
		const spec = conversationCompactionPresets[preset];
		if (
			current.reserveTokens === spec.reserveTokens &&
			current.keepRecentTokens === spec.keepRecentTokens &&
			current.backgroundTokens === spec.backgroundTokens &&
			current.triggerTokens === spec.triggerTokens
		) {
			return preset;
		}
	}
	return "custom";
}

export function applyCompactionPreset(
	policy: ConversationPolicy,
	preset: ConversationCompactionPreset,
): ConversationPolicy {
	const spec = conversationCompactionPresets[preset];
	return {
		...policy,
		compaction: {
			...policy.compaction,
			...spec,
		},
	};
}

export function isInterruptionField(field: PolicyCatalogField): boolean {
	return (
		field.key.startsWith("sidechat.") ||
		field.key === "followUpWhenBusy" ||
		field.key === "steerWhenBusy"
	);
}

export function formatBuiltinValue(field: PolicyCatalogField, value: unknown): string {
	if (typeof value === "boolean") {
		return value ? m.settings_personas_enabled() : m.settings_models_provider_disabled();
	}
	if (typeof value === "number") {
		const scale = field.displayScale ?? 1;
		const display = Math.round(value * scale * 1000) / 1000;
		const unit = field.unit ? field.unit() : "";
		return unit.length > 0 ? `${display} ${unit}` : String(display);
	}
	if (typeof value === "string") {
		const option = field.options?.find((item) => item.value === value);
		return option ? option.label() : value;
	}
	if (Array.isArray(value)) {
		return value.length === 0 ? "—" : value.join(", ");
	}
	if (field.key === "pacing.quietHours") {
		// The built-in policy has no quiet hours at all, which means off.
		const quiet = value as QuietHoursPolicy | undefined;
		if (quiet?.enabled !== true) return m.settings_models_provider_disabled();
		const start = `${String(quiet.startHour).padStart(2, "0")}:00`;
		const end = `${String(quiet.endHour).padStart(2, "0")}:00`;
		return `${start}–${end}`;
	}
	return "—";
}

export function matchesPolicySearch(field: PolicyCatalogField, needle: string): boolean {
	if (needle.length === 0) return true;
	const lower = needle.toLowerCase();
	if (field.label().toLowerCase().includes(lower)) return true;
	if (field.hint?.().toLowerCase().includes(lower) ?? false) return true;
	return field.key.toLowerCase().includes(lower);
}

export function countChangedAgainstBuiltin(policy: ConversationPolicy): number {
	let count = 0;
	for (const field of POLICY_FIELD_CATALOG) {
		if (
			!policyValuesEqual(
				getPolicyPath(policy, field.key),
				getPolicyPath(defaultConversationPolicy, field.key),
			)
		) {
			count += 1;
		}
	}
	return count;
}

export function computeBurstPreview(policy: ConversationPolicy): {
	readonly axisMaxSec: number;
	readonly secondMsgSec: number;
	readonly quietStartSec: number;
	readonly quietEndSec: number;
	readonly replyStartSec: number;
	readonly merged: boolean;
} {
	const settleSec = Math.max(0.1, policy.pacing.burstSettleMs / 1000);
	const maxWaitSec = Math.max(settleSec, policy.pacing.burstMaxWaitMs / 1000);
	const secondMsgSec = 1;
	const replyStartSec = Math.min(secondMsgSec + settleSec, maxWaitSec);
	const axisMaxSec = Math.max(2, Math.ceil(maxWaitSec + 1));
	return {
		axisMaxSec,
		secondMsgSec,
		quietStartSec: secondMsgSec,
		quietEndSec: replyStartSec,
		replyStartSec,
		merged: settleSec >= secondMsgSec,
	};
}

export function formatSecShort(value: number): string {
	const rounded = Math.round(value * 10) / 10;
	return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}
