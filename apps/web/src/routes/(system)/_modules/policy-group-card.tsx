"use client";

import {
	defaultConversationPolicy,
	type ConversationCompactionPreset,
	type ConversationPolicy,
	type QuietHoursPolicy,
} from "@tsukaima/contracts";
import {
	PreferenceRow,
	SegmentedControl,
	SettingsGroup,
	SettingsMoreRow,
} from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import {
	getPolicyPath,
	policyValuesEqual,
	type PolicyCatalogField,
	type PolicyGroupDef,
	type PolicyGroupId,
} from "../../_modules/policy/field-catalog";
import { PolicyFieldRow } from "../../_modules/policy/field-catalog-renderer";
import {
	applyCompactionPreset,
	detectCompactionPreset,
	formatSecShort,
} from "./policy-defaults-helpers";

function moreLabelForGroup(groupId: PolicyGroupId): string {
	switch (groupId) {
		case "whenToSpeak":
			return m.settings_sessions_more_when_to_speak();
		case "pace":
			return m.settings_sessions_more_pace();
		case "memoryContext":
			return m.settings_sessions_more_memory();
		case "expression":
			return m.settings_sessions_more_expression();
	}
}

export interface PolicyGroupCardProps {
	readonly group: PolicyGroupDef;
	readonly common: readonly PolicyCatalogField[];
	readonly morePace: readonly PolicyCatalogField[];
	readonly interruptions: readonly PolicyCatalogField[];
	readonly draft: ConversationPolicy;
	readonly showCompactionPreset: boolean;
	readonly forceOpen: boolean;
	readonly disabled: boolean;
	readonly onChange: (next: ConversationPolicy) => void;
	readonly onSwitchImmediate: (path: string, value: boolean | QuietHoursPolicy) => void;
	readonly modifiedText: (field: PolicyCatalogField, baselineValue: unknown) => string;
}

export function PolicyGroupCard({
	group,
	common,
	morePace,
	interruptions,
	draft,
	showCompactionPreset,
	forceOpen,
	disabled,
	onChange,
	onSwitchImmediate,
	modifiedText,
}: PolicyGroupCardProps) {
	const presetValue = detectCompactionPreset(draft);
	const countBuiltinDiff = (fields: readonly PolicyCatalogField[]) =>
		fields.filter(
			(field) =>
				!policyValuesEqual(
					getPolicyPath(draft, field.key),
					getPolicyPath(defaultConversationPolicy, field.key),
				),
		).length;

	return (
		<SettingsGroup title={group.label()}>
			{showCompactionPreset ? (
				<PreferenceRow label={m.settings_sessions_compaction_label()}>
					<SegmentedControl
						size="sm"
						aria-label={m.settings_sessions_compaction_label()}
						disabled={disabled}
						value={presetValue}
						onValueChange={(value) => {
							if (value === "custom") return;
							onChange(applyCompactionPreset(draft, value as ConversationCompactionPreset));
						}}
						options={[
							{ value: "aggressive", label: m.policy_compaction_preset_aggressive() },
							{ value: "balanced", label: m.policy_compaction_preset_balanced() },
							{ value: "conservative", label: m.policy_compaction_preset_conservative() },
							...(presetValue === "custom"
								? [{ value: "custom", label: m.settings_sessions_compaction_custom() }]
								: []),
						]}
					/>
				</PreferenceRow>
			) : null}

			{common.map((field) => {
				const resolvedField =
					field.key === "memoryCompactionEnabled"
						? {
								...field,
								hint: () =>
									m.settings_sessions_learn_hint({
										count: String(draft.memoryConsolidation.minNewMessages),
										seconds: formatSecShort(draft.memoryConsolidation.idleMs / 1000),
									}),
							}
						: field;
				return (
					<PolicyFieldRow
						key={field.key}
						field={resolvedField}
						draft={draft}
						baseline={defaultConversationPolicy}
						disabled={disabled}
						onChange={onChange}
						onSwitchImmediate={onSwitchImmediate}
						modifiedText={modifiedText}
					/>
				);
			})}

			{morePace.length > 0 ? (
				<SettingsMoreRow
					label={moreLabelForGroup(group.id)}
					count={morePace.length}
					modifiedCount={countBuiltinDiff(morePace)}
					open={forceOpen ? true : undefined}
				>
					{morePace.map((field) => (
						<PolicyFieldRow
							key={field.key}
							field={field}
							draft={draft}
							baseline={defaultConversationPolicy}
							disabled={disabled}
							onChange={onChange}
							onSwitchImmediate={onSwitchImmediate}
							modifiedText={modifiedText}
						/>
					))}
				</SettingsMoreRow>
			) : null}

			{interruptions.length > 0 ? (
				<SettingsMoreRow
					label={m.settings_sessions_more_interruptions()}
					count={interruptions.length}
					modifiedCount={countBuiltinDiff(interruptions)}
					open={forceOpen ? true : undefined}
				>
					{interruptions.map((field) => (
						<PolicyFieldRow
							key={field.key}
							field={field}
							draft={draft}
							baseline={defaultConversationPolicy}
							disabled={disabled}
							onChange={onChange}
							onSwitchImmediate={onSwitchImmediate}
							modifiedText={modifiedText}
						/>
					))}
				</SettingsMoreRow>
			) : null}
		</SettingsGroup>
	);
}
