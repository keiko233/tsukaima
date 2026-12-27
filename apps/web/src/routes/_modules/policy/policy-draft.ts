import {
	type ConversationPolicy,
	conversationPolicySchema,
	defaultConversationPolicy,
} from "@tsukaima/contracts";

export type PolicySectionKey =
	| "pacing"
	| "sidechat"
	| "generation"
	| "compaction"
	| "crossSession"
	| "memoryConsolidation"
	| "social"
	| "humanization"
	| "gate";

export function parseAllowedTools(raw: string): string[] | undefined {
	const values = raw
		.split(/[,\n]/u)
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
	return values.length === 0 ? undefined : values;
}

export function parseStopSequences(raw: string): string[] | undefined {
	const values = raw
		.split(/\n/u)
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0)
		.slice(0, 4);
	return values.length === 0 ? undefined : values;
}

export function formatListDraft(values: readonly string[] | undefined, separator: string): string {
	return (values ?? []).join(separator);
}

/**
 * Parse a required numeric draft without coercing an empty string to `0`.
 * Callers treat non-finite values (`NaN`) as invalid and block saving.
 */
export function parseRequiredNumber(raw: string): number {
	return raw.trim().length === 0 ? Number.NaN : Number(raw);
}

/**
 * Parse an optional numeric draft. Blank means unset/inherit (`undefined`);
 * unparseable text yields `NaN` so validation can reject it instead of clearing silently.
 */
export function parseOptionalNumber(raw: string): number | undefined {
	if (raw.trim().length === 0) return undefined;
	const parsed = Number(raw);
	return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export function isPolicyNumberValid(
	value: number,
	bounds?: { readonly max?: number; readonly min?: number },
): boolean {
	if (!Number.isFinite(value)) return false;
	if (bounds?.min !== undefined && value < bounds.min) return false;
	if (bounds?.max !== undefined && value > bounds.max) return false;
	return true;
}

export function hasInvalidPolicyDraft(draft: ConversationPolicy): boolean {
	return !conversationPolicySchema.safeParse(draft).success;
}

/**
 * Restore built-in defaults for a single policy section without altering unrelated fields.
 * In particular, resetting `pacing` must not alter workspace permission flags.
 */
export function resetPolicySection(
	current: ConversationPolicy,
	section: PolicySectionKey,
): ConversationPolicy {
	return {
		...current,
		[section]: structuredClone(defaultConversationPolicy[section]),
	};
}
