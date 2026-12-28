import type { ConversationPolicy } from "@tsukaima/contracts";
import { m } from "@/paraglide/messages";
import { PACE_FIELDS, WHEN_TO_SPEAK_FIELDS } from "./field-catalog-groups-a";
import { EXPRESSION_FIELDS, MEMORY_CONTEXT_FIELDS } from "./field-catalog-groups-b";
import {
	HIDDEN_POLICY_KEYS,
	PACE_PRESETS,
	detectPacePreset,
	getPolicyPath,
	policyValuesEqual,
	setPolicyPath,
	type PacePresetId,
	type PolicyCatalogField,
	type PolicyControlKind,
	type PolicyFieldOption,
	type PolicyGroupDef,
	type PolicyGroupId,
} from "./field-catalog-types";

export {
	HIDDEN_POLICY_KEYS,
	PACE_PRESETS,
	detectPacePreset,
	getPolicyPath,
	policyValuesEqual,
	setPolicyPath,
};
export type {
	PacePresetId,
	PolicyCatalogField,
	PolicyControlKind,
	PolicyFieldOption,
	PolicyGroupDef,
	PolicyGroupId,
};

export const POLICY_GROUPS: readonly PolicyGroupDef[] = [
	{ id: "whenToSpeak", label: () => m.chats_policy_group_when_to_speak() },
	{ id: "pace", label: () => m.chats_policy_group_pace() },
	{ id: "memoryContext", label: () => m.chats_policy_group_memory() },
	{ id: "expression", label: () => m.chats_policy_group_expression() },
];

export const POLICY_FIELD_CATALOG: readonly PolicyCatalogField[] = [
	...WHEN_TO_SPEAK_FIELDS,
	...PACE_FIELDS,
	...MEMORY_CONTEXT_FIELDS,
	...EXPRESSION_FIELDS,
];

export function fieldsForGroup(group: PolicyGroupId): readonly PolicyCatalogField[] {
	return POLICY_FIELD_CATALOG.filter((field) => field.group === group);
}

export function diffPolicies(
	base: ConversationPolicy,
	target: ConversationPolicy,
): readonly PolicyCatalogField[] {
	return POLICY_FIELD_CATALOG.filter(
		(field) => !policyValuesEqual(getPolicyPath(base, field.key), getPolicyPath(target, field.key)),
	);
}

export function countModifiedPolicyFields(
	baseline: ConversationPolicy,
	current: ConversationPolicy,
): number {
	return diffPolicies(baseline, current).length;
}
