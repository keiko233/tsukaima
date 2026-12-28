"use client";

import { ArrowDown, ArrowUp, Plus, RotateCcw, Trash2 } from "lucide-react";
import { useState } from "react";
import type { ModelCatalogEntry, ModelSelection, ThinkingLevel } from "@tsukaima/contracts";
import {
	Button,
	IconButton,
	KeyValue,
	SegmentedControl,
	StatusBadge,
} from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import {
	friendlyProviderName,
	THINKING_LEVELS,
	thinkingLevelLabel,
} from "../../_modules/policy/conversation-policy-fields";
import {
	isFastNotVision,
	modelRoutingSourceLabel,
	ROLE_THINKING_LEVELS,
	type ModelUseRow,
} from "./model-routing-types";

const UNSET = "__unset__";

export interface ModelUseInspectorProps {
	readonly row: ModelUseRow | null;
	readonly catalog: readonly ModelCatalogEntry[];
	readonly providerNames?: ReadonlyMap<string, string> | undefined;
	readonly disabled: boolean;
	readonly onUpdateSettingsThinking: (
		field: "chatThinking" | "workspaceThinking",
		value: ThinkingLevel | null,
	) => void;
	readonly onSaveRolePolicy: (input: {
		readonly capability: string;
		readonly primary: ModelSelection;
		readonly fallbacks: readonly ModelSelection[];
		readonly thinking?: "off" | "low" | "medium" | "high" | undefined;
		readonly maxOutputTokens?: number | undefined;
	}) => void;
	readonly onClearRole: (row: Extract<ModelUseRow, { kind: "role" }>) => void;
}

function roleThinkingLabel(level: "off" | "low" | "medium" | "high"): string {
	switch (level) {
		case "off":
			return m.settings_models_panel_effort_off();
		case "low":
			return m.settings_models_panel_effort_low();
		case "medium":
			return m.settings_models_panel_effort_medium();
		case "high":
			return m.settings_models_panel_effort_high();
	}
}

function modelLabel(
	catalog: readonly ModelCatalogEntry[],
	model: ModelSelection,
	providerNames?: ReadonlyMap<string, string>,
): {
	readonly name: string;
	readonly provider: string;
} {
	const entry = catalog.find(
		(item) => item.id === model.modelId && item.providerId === model.providerId,
	);
	return {
		name: entry?.name ?? model.modelId,
		provider: friendlyProviderName(model.providerId, providerNames),
	};
}

export function ModelUseInspector({
	row,
	catalog,
	providerNames,
	disabled,
	onUpdateSettingsThinking,
	onSaveRolePolicy,
	onClearRole,
}: ModelUseInspectorProps) {
	const [showAll, setShowAll] = useState(false);

	if (row === null) {
		return (
			<div className="p-5 text-sm text-muted-foreground">{m.settings_models_panel_empty()}</div>
		);
	}

	if (row.kind === "settings-selection") {
		const info = row.value ? modelLabel(catalog, row.value, providerNames) : null;
		return (
			<div className="flex flex-col gap-5 p-4">
				<div className="flex flex-col gap-1">
					<h3 className="text-sm font-semibold text-ink">{row.label}</h3>
					<p className="text-xs text-muted-foreground">{row.hint}</p>
				</div>
				{row.hasThinking && row.thinkingField !== undefined ? (
					<div className="flex flex-col gap-2">
						<span className="text-sm font-semibold text-ink">
							{m.settings_models_panel_effort()}
						</span>
						<div className="overflow-x-auto pb-1">
							<SegmentedControl
								size="sm"
								disabled={disabled}
								aria-label={m.settings_models_panel_effort()}
								value={row.thinking ?? UNSET}
								onValueChange={(next) => {
									if (row.thinkingField === undefined) return;
									onUpdateSettingsThinking(
										row.thinkingField,
										next === UNSET ? null : (next as ThinkingLevel),
									);
								}}
								options={[
									{ value: UNSET, label: m.effort_default() },
									...THINKING_LEVELS.map((level) => ({
										value: level,
										label: thinkingLevelLabel(level),
									})),
								]}
							/>
						</div>
						<p className="text-xs text-muted-foreground">{m.settings_models_panel_effort_hint()}</p>
					</div>
				) : null}
				<div className="border-t border-border pt-3">
					<KeyValue
						items={[
							{
								id: "model",
								label: m.settings_models_col_model(),
								value: info ? `${info.name} · ${info.provider}` : row.noneLabel,
							},
						]}
					/>
				</div>
			</div>
		);
	}

	if (row.kind === "settings-id") {
		const matchedLabel =
			row.value === undefined
				? row.noneLabel
				: (row.options.find((opt) => opt.value === row.value)?.label ?? row.value);
		return (
			<div className="flex flex-col gap-4 p-4">
				<div className="flex flex-col gap-1">
					<h3 className="text-sm font-semibold text-ink">{row.label}</h3>
					<p className="text-xs text-muted-foreground">{row.hint}</p>
				</div>
				<div className="border-t border-border pt-3">
					<KeyValue
						items={[
							{
								id: "model",
								label: m.settings_models_col_model(),
								value: matchedLabel,
							},
						]}
					/>
				</div>
			</div>
		);
	}

	const { role, policyMeta } = row;
	const offered = showAll ? catalog : role.eligible;
	const chain: ModelSelection[] =
		role.primary === undefined ? [] : [role.primary, ...role.fallbacks];

	const isTaken = (candidate: ModelCatalogEntry) =>
		chain.some(
			(item) => item.providerId === candidate.providerId && item.modelId === candidate.id,
		);
	const nextFallback = offered.find((candidate) => !isTaken(candidate));

	const commitChain = (nextChain: readonly ModelSelection[]) => {
		const primary = nextChain[0];
		if (primary === undefined) {
			onClearRole(row);
			return;
		}
		onSaveRolePolicy({
			capability: role.capability,
			primary,
			fallbacks: nextChain.slice(1),
			...(policyMeta?.thinking === undefined ? {} : { thinking: policyMeta.thinking }),
			...(policyMeta?.maxOutputTokens === undefined
				? {}
				: { maxOutputTokens: policyMeta.maxOutputTokens }),
		});
	};

	const moveItem = (index: number, delta: -1 | 1) => {
		const target = index + delta;
		if (target < 0 || target >= chain.length) return;
		const copy = [...chain];
		const a = copy[index];
		const b = copy[target];
		if (a === undefined || b === undefined) return;
		copy[index] = b;
		copy[target] = a;
		commitChain(copy);
	};

	const removeItem = (index: number) => {
		if (index === 0 && chain.length === 1) {
			onClearRole(row);
			return;
		}
		commitChain(chain.filter((_, position) => position !== index));
	};

	const usageItems = [
		{
			id: "calls",
			label: m.settings_models_panel_usage_calls(),
			value: role.usage.calls.toLocaleString(),
		},
		{
			id: "input",
			label: m.settings_models_panel_usage_input(),
			value: role.usage.inputTokens.toLocaleString(),
		},
		{
			id: "output",
			label: m.settings_models_panel_usage_output(),
			value: role.usage.outputTokens.toLocaleString(),
		},
		...(role.usage.cachedInputTokens === undefined
			? []
			: [
					{
						id: "cached",
						label: m.settings_models_panel_usage_cached(),
						value: role.usage.cachedInputTokens.toLocaleString(),
					},
				]),
		...(role.usage.costUsd === undefined
			? []
			: [
					{
						id: "cost",
						label: m.settings_models_panel_usage_cost(),
						value: `$${role.usage.costUsd.toFixed(2)}`,
					},
				]),
	];

	const resolvedInfo = role.resolved
		? modelLabel(catalog, role.resolved, providerNames)
		: null;
	const sourceValue =
		role.resolved === undefined || resolvedInfo === null
			? m.settings_models_unresolved()
			: `${modelRoutingSourceLabel(role.resolved.source)} · ${resolvedInfo.name} · ${resolvedInfo.provider}`;

	return (
		<div className="flex flex-col gap-5 p-4">
			<div className="flex flex-col gap-2">
				<div className="flex items-center justify-between gap-2">
					<h3 className="text-sm font-semibold text-ink">{m.settings_models_panel_order()}</h3>
					<Button size="sm" variant="ghost" onClick={() => setShowAll((current) => !current)}>
						{showAll ? m.settings_models_matching_only() : m.settings_models_show_all()}
					</Button>
				</div>
				{chain.length === 0 ? (
					<p className="rounded-xl border border-border bg-card px-3 py-3 text-xs text-muted-foreground">
						{role.resolved
							? m.settings_models_default_with_model({ model: role.resolved.modelId })
							: m.settings_models_unresolved()}
					</p>
				) : (
					<ol className="flex flex-col gap-2">
						{chain.map((item, index) => {
							const info = modelLabel(catalog, item, providerNames);
							return (
								<li
									key={`${item.providerId}:${item.modelId}:${index}`}
									className="flex items-center gap-2 rounded-xl border border-border bg-card px-3 py-2"
								>
									<span className="w-4 shrink-0 text-xs font-medium text-muted-foreground tabular-nums">
										{index + 1}
									</span>
									<div className="min-w-0 flex-1">
										<div className="truncate text-sm font-medium text-ink">{info.name}</div>
										<div className="truncate text-xs text-muted-foreground">{info.provider}</div>
									</div>
									<div className="flex shrink-0 items-center gap-0.5">
										<IconButton
											size="sm"
											label={m.settings_models_move_up()}
											disabled={disabled || index === 0}
											icon={<ArrowUp aria-hidden="true" />}
											onClick={() => moveItem(index, -1)}
										/>
										<IconButton
											size="sm"
											label={m.settings_models_move_down()}
											disabled={disabled || index === chain.length - 1}
											icon={<ArrowDown aria-hidden="true" />}
											onClick={() => moveItem(index, 1)}
										/>
										<IconButton
											size="sm"
											label={m.settings_models_remove_fallback()}
											disabled={disabled}
											icon={<Trash2 aria-hidden="true" />}
											onClick={() => removeItem(index)}
										/>
									</div>
								</li>
							);
						})}
					</ol>
				)}
				{role.primary !== undefined ? (
					<Button
						size="sm"
						variant="ghost"
						fullWidth
						disabled={disabled || nextFallback === undefined}
						leadingIcon={<Plus aria-hidden="true" />}
						onClick={() => {
							if (role.primary === undefined || nextFallback === undefined) return;
							commitChain([
								...chain,
								{ modelId: nextFallback.id, providerId: nextFallback.providerId },
							]);
						}}
					>
						{m.settings_models_add_fallback()}
					</Button>
				) : null}
				{role.unavailable ? (
					<StatusBadge state="bad" label={m.settings_models_unavailable()} />
				) : null}
				{isFastNotVision(role) ? (
					<p className="text-xs text-warning">{m.settings_models_fast_not_vision()}</p>
				) : null}
			</div>

			{role.primary !== undefined ? (
				<div className="flex flex-col gap-2">
					<span className="text-sm font-semibold text-ink">
						{m.settings_models_panel_effort()}
					</span>
					<SegmentedControl
						size="sm"
						fullWidth
						disabled={disabled}
						aria-label={m.settings_models_panel_effort()}
						value={policyMeta?.thinking ?? "off"}
						onValueChange={(value) => {
							if (role.primary === undefined) return;
							onSaveRolePolicy({
								capability: role.capability,
								primary: role.primary,
								fallbacks: role.fallbacks,
								thinking: value as "off" | "low" | "medium" | "high",
								...(policyMeta?.maxOutputTokens === undefined
									? {}
									: { maxOutputTokens: policyMeta.maxOutputTokens }),
							});
						}}
						options={ROLE_THINKING_LEVELS.map((level) => ({
							value: level,
							label: roleThinkingLabel(level),
						}))}
					/>
					<p className="text-xs text-muted-foreground">{m.settings_models_panel_effort_hint()}</p>
				</div>
			) : null}

			<div className="border-t border-border pt-3">
				<KeyValue items={usageItems} />
			</div>

			<div className="border-t border-border pt-3">
				<KeyValue
					items={[
						{
							id: "source",
							label: m.settings_models_panel_source(),
							value: sourceValue,
						},
					]}
				/>
			</div>

			{role.primary !== undefined ? (
				<Button
					size="sm"
					variant="secondary"
					disabled={disabled}
					leadingIcon={<RotateCcw aria-hidden="true" />}
					onClick={() => onClearRole(row)}
				>
					{m.settings_models_panel_use_default()}
				</Button>
			) : null}
		</div>
	);
}
