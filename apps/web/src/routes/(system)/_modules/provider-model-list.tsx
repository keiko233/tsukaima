"use client";

import { useMemo } from "react";
import {
	aiProviderApiModeSchema,
	aiProviderModelTypeSchema,
	type AiProviderModel,
} from "@tsukaima/contracts";
import {
	CompactModelRow,
	Field,
	ModelGroupSection,
	ModelListToolbar,
	filterModels,
	groupModels,
	modelListFilters,
	useModelListState,
} from "@tsukaima/sdk/ui";
import {
	EditorialSelect,
	EditorialSelectContent,
	EditorialSelectItem,
	EditorialSelectTrigger,
	EditorialSelectValue,
} from "@tsukaima/ui";
import { Button } from "@tsukaima/ui/components/motion/button";
import { m } from "@/paraglide/messages";
import { toCompactSummary } from "./provider-draft";

function CapabilityToggle({
	active,
	label,
	onClick,
}: {
	readonly active: boolean;
	readonly label: string;
	readonly onClick: () => void;
}) {
	return (
		<Button
			size="xs"
			variant="ghost"
			className="rounded-full bg-muted text-muted-foreground aria-pressed:bg-line2 aria-pressed:text-ink"
			aria-pressed={active}
			onClick={onClick}
		>
			{label}
		</Button>
	);
}

function ApiModeSelect({
	onChange,
	value,
}: {
	readonly onChange: (value: AiProviderModel["apiMode"]) => void;
	readonly value: AiProviderModel["apiMode"];
}) {
	return (
		<EditorialSelect
			value={value}
			onValueChange={(next) => onChange(aiProviderApiModeSchema.parse(next))}
		>
			<EditorialSelectTrigger className="w-full">
				<EditorialSelectValue />
			</EditorialSelectTrigger>
			<EditorialSelectContent>
				<EditorialSelectItem value="inherit">
					{m.settings_ai_providers_api_mode_inherit()}
				</EditorialSelectItem>
				<EditorialSelectItem value="openai-completions">
					{m.settings_ai_providers_api_mode_completions()}
				</EditorialSelectItem>
				<EditorialSelectItem value="openai-responses">
					{m.settings_ai_providers_api_mode_responses()}
				</EditorialSelectItem>
			</EditorialSelectContent>
		</EditorialSelect>
	);
}

/** Filterable, groupable list of a provider's models; edits flow back through `onModelsChange`. */
export function ProviderModelList({
	models,
	onModelsChange,
	supportsApiMode,
}: {
	readonly models: readonly AiProviderModel[];
	readonly onModelsChange: (
		update: (current: readonly AiProviderModel[]) => readonly AiProviderModel[],
	) => void;
	readonly supportsApiMode: boolean;
}) {
	const filterDefinitions = useMemo(
		() =>
			modelListFilters({
				all: m.settings_ai_providers_filter_all(),
				audio: m.settings_ai_providers_filter_audio(),
				chat: m.settings_ai_providers_filter_chat(),
				decision: m.settings_ai_providers_filter_decision(),
				embedding: m.settings_ai_providers_filter_embedding(),
				enabled: m.settings_ai_providers_filter_enabled(),
				image: m.settings_ai_providers_filter_image(),
				multimodal: m.settings_ai_providers_filter_multimodal(),
				reasoning: m.settings_ai_providers_filter_reasoning(),
				video: m.settings_ai_providers_filter_video(),
			}),
		[],
	);
	const summaries = useMemo(() => models.map(toCompactSummary), [models]);
	const listState = useModelListState(summaries);
	const modelsById = useMemo(() => new Map(models.map((model) => [model.id, model])), [models]);
	const filteredSummaries = useMemo(
		() => filterModels(summaries, listState.filterId, filterDefinitions, listState.query),
		[filterDefinitions, listState.filterId, listState.query, summaries],
	);
	const groups = useMemo(
		() => groupModels(filteredSummaries, listState.groupBy, m.settings_ai_providers_other_group()),
		[filteredSummaries, listState.groupBy],
	);

	const updateModel = (modelId: string, next: AiProviderModel) =>
		onModelsChange((current) => current.map((item) => (item.id === modelId ? next : item)));
	const removeModel = (modelId: string) =>
		onModelsChange((current) => current.filter((item) => item.id !== modelId));
	const setFilteredEnabled = (enabled: boolean) => {
		const targets = new Set(filteredSummaries.map((item) => item.id));
		onModelsChange((current) =>
			current.map((item) => (targets.has(item.id) ? { ...item, enabled } : item)),
		);
	};

	if (models.length === 0) {
		return <p className="text-xs text-muted-foreground">{m.settings_ai_providers_models_empty()}</p>;
	}
	return (
		<div className="flex flex-col gap-3">
			<ModelListToolbar
				activeFilter={listState.filterId}
				allExpanded={listState.allExpanded}
				collapseAllLabel={m.settings_ai_providers_collapse_all()}
				disableAllLabel={m.settings_ai_providers_deselect_all()}
				enableAllLabel={m.settings_ai_providers_select_all()}
				expandAllLabel={m.settings_ai_providers_expand_all()}
				filteredCount={filteredSummaries.length}
				filters={filterDefinitions}
				groupBy={listState.groupBy}
				groupLabels={{
					modelType: m.settings_ai_providers_group_type(),
					none: m.settings_ai_providers_group_none(),
					vendor: m.settings_ai_providers_group_vendor(),
				}}
				query={listState.query}
				searchLabel={m.settings_ai_providers_search_placeholder()}
				onDisableAll={() => setFilteredEnabled(false)}
				onEnableAll={() => setFilteredEnabled(true)}
				onFilterChange={listState.setFilterId}
				onGroupByChange={listState.setGroupBy}
				onQueryChange={listState.setQuery}
				onToggleExpandAll={listState.toggleExpandAll}
			/>
			{filteredSummaries.length === 0 ? (
				<p className="text-xs text-muted-foreground">{m.settings_ai_providers_no_matches()}</p>
			) : (
				<div className="flex flex-col gap-3">
					{groups.map((group) => (
						<ModelGroupSection
							key={group.key}
							collapsed={listState.collapsed.has(group.key)}
							collapsible={listState.groupBy !== "none" && groups.length > 1}
							group={group}
							onToggle={() => listState.toggleGroup(group.key)}
						>
							{group.models.map((summary, index) => {
								const model = modelsById.get(summary.id);
								if (model === undefined) return null;
								const toggle = (
									key: "supportsImage" | "supportsReasoning" | "supportsSidechat" | "supportsTools",
									label: string,
								) => (
									<CapabilityToggle
										active={model[key]}
										label={label}
										onClick={() => updateModel(model.id, { ...model, [key]: !model[key] })}
									/>
								);
								return (
									<CompactModelRow
										key={model.id}
										defaultLabel={m.settings_ai_providers_model_default()}
										detailsLabel={m.settings_ai_providers_model_details()}
										enableLabel={m.settings_ai_providers_model_enabled()}
										expanded={listState.expanded.has(model.id)}
										hideDetailsLabel={m.settings_ai_providers_model_hide_details()}
										isDefault={index === 0 && model.enabled}
										model={summary}
										removeLabel={m.settings_ai_providers_model_remove()}
										onRemove={() => removeModel(model.id)}
										onToggleEnabled={(enabled) => updateModel(model.id, { ...model, enabled })}
										onToggleExpanded={() => listState.toggleExpanded(model.id)}
									>
										<div className="flex flex-col gap-3">
											<div className="flex flex-wrap items-center gap-2">
												{toggle("supportsTools", m.settings_ai_providers_cap_tools())}
												{toggle("supportsReasoning", m.settings_ai_providers_cap_reasoning())}
												{toggle("supportsImage", m.settings_ai_providers_cap_image())}
												{toggle("supportsSidechat", m.settings_ai_providers_cap_sidechat())}
											</div>
											<div className="grid gap-3 sm:grid-cols-2">
												<Field label={m.settings_ai_providers_model_type()}>
													<EditorialSelect
														value={model.modelType}
														onValueChange={(value) =>
															updateModel(model.id, {
																...model,
																modelType: aiProviderModelTypeSchema.parse(value),
															})
														}
													>
														<EditorialSelectTrigger className="w-full">
															<EditorialSelectValue />
														</EditorialSelectTrigger>
														<EditorialSelectContent>
															{aiProviderModelTypeSchema.options.map((option) => (
																<EditorialSelectItem key={option} value={option}>
																	{option}
																</EditorialSelectItem>
															))}
														</EditorialSelectContent>
													</EditorialSelect>
												</Field>
												{supportsApiMode ? (
													<Field label={m.settings_ai_providers_api_mode()}>
														<ApiModeSelect
															value={model.apiMode}
															onChange={(apiMode) => updateModel(model.id, { ...model, apiMode })}
														/>
													</Field>
												) : null}
											</div>
										</div>
									</CompactModelRow>
								);
							})}
						</ModelGroupSection>
					))}
				</div>
			)}
		</div>
	);
}
