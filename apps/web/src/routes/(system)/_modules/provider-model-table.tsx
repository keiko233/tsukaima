"use client";

import { ChevronDown, ChevronRight, Search } from "lucide-react";
import { Fragment, useMemo, useState } from "react";
import type { AiProviderModel } from "@tsukaima/contracts";
import {
	filterModels,
	groupModels,
	modelListFilters,
	useModelListState,
} from "@tsukaima/sdk/ui";
import {
	Button,
	Chip,
	IconButton,
	Input,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Switch,
	Tag,
} from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { toCompactSummary } from "./provider-draft";
import { ModelDetailEditor, modelCapTags, modelTypeLabel } from "./provider-model-detail";

export interface ProviderModelTableProps {
	readonly models: readonly AiProviderModel[];
	readonly supportsApiMode: boolean;
	readonly disabled: boolean;
	readonly compact: boolean;
	readonly onModelsChange: (
		update: (current: readonly AiProviderModel[]) => readonly AiProviderModel[],
	) => void;
}

export function ProviderModelTable({
	models,
	supportsApiMode,
	disabled,
	compact,
	onModelsChange,
}: ProviderModelTableProps) {
	const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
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

	const toggleGroup = (key: string) => {
		setCollapsedGroups((current) => {
			const next = new Set(current);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	};

	if (models.length === 0) {
		return <p className="text-sm text-muted-foreground">{m.settings_ai_providers_models_empty()}</p>;
	}

	const enabledTotal = models.filter((item) => item.enabled).length;

	return (
		<div className="flex flex-col gap-3">
			<div className="flex flex-wrap items-center gap-2">
				<Input
					type="search"
					size="sm"
					value={listState.query}
					onValueChange={listState.setQuery}
					aria-label={m.settings_ai_providers_search_placeholder()}
					placeholder={m.settings_ai_providers_search_placeholder()}
					leadingIcon={<Search aria-hidden="true" />}
					className="w-56 max-sm:w-full"
				/>
				<Select
					value={listState.groupBy}
					onValueChange={(value) =>
						listState.setGroupBy(value as "none" | "vendor" | "modelType")
					}
				>
					<SelectTrigger
						size="sm"
						aria-label={m.settings_ai_providers_group_none()}
						className="w-32"
					>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="none">{m.settings_ai_providers_group_none()}</SelectItem>
						<SelectItem value="modelType">{m.settings_ai_providers_group_type()}</SelectItem>
						<SelectItem value="vendor">{m.settings_ai_providers_group_vendor()}</SelectItem>
					</SelectContent>
				</Select>
				<div className="ms-auto flex flex-wrap items-center gap-1">
					<Button size="sm" variant="ghost" onClick={listState.toggleExpandAll}>
						{listState.allExpanded
							? m.settings_ai_providers_collapse_all()
							: m.settings_ai_providers_expand_all()}
					</Button>
					<Button
						size="sm"
						variant="ghost"
						disabled={disabled || filteredSummaries.length === 0}
						onClick={() => setFilteredEnabled(true)}
					>
						{m.settings_ai_providers_select_all()}
					</Button>
					<Button
						size="sm"
						variant="ghost"
						disabled={disabled || filteredSummaries.length === 0}
						onClick={() => setFilteredEnabled(false)}
					>
						{m.settings_ai_providers_deselect_all()}
					</Button>
				</div>
			</div>

			<div
				role="group"
				aria-label={m.settings_provider_col_caps()}
				className="flex flex-wrap items-center gap-1.5"
			>
				{filterDefinitions.map((filter) => (
					<Chip
						key={filter.id}
						selected={listState.filterId === filter.id}
						count={
							filter.id === "all"
								? models.length
								: filter.id === "enabled"
									? enabledTotal
									: undefined
						}
						onSelectedChange={() => listState.setFilterId(filter.id)}
					>
						{filter.label}
					</Chip>
				))}
			</div>

			{filteredSummaries.length === 0 ? (
				<p className="rounded-xl border border-border bg-card px-4 py-6 text-center text-sm text-muted-foreground">
					{m.settings_ai_providers_no_matches()}
				</p>
			) : (
				<div className="flex flex-col gap-3">
					{groups.map((group) => {
						const groupCollapsed = collapsedGroups.has(group.key);
						const showHeader = listState.groupBy !== "none" && groups.length > 1;
						return (
							<div
								key={group.key}
								className="min-w-0 overflow-hidden rounded-xl border border-border bg-card"
							>
								{showHeader ? (
									<Button
										variant="ghost"
										fullWidth
										onClick={() => toggleGroup(group.key)}
										className="h-10 justify-between rounded-none border-b border-border bg-sunk px-4"
									>
										<span className="inline-flex items-center gap-2 text-xs font-medium text-muted-foreground">
											{groupCollapsed ? (
												<ChevronRight aria-hidden="true" className="size-3.5" />
											) : (
												<ChevronDown aria-hidden="true" className="size-3.5" />
											)}
											<span>{group.label}</span>
										</span>
										<span className="text-xs text-muted-foreground tabular-nums">
											{group.models.length}
										</span>
									</Button>
								) : null}

								{groupCollapsed ? null : compact ? (
									<ul>
										{group.models.map((summary) => {
											const model = modelsById.get(summary.id);
											if (model === undefined) return null;
											const expanded = listState.expanded.has(model.id);
											const caps = modelCapTags(model);
											return (
												<li key={model.id} className="border-b border-border last:border-b-0">
													<div className="flex items-start justify-between gap-3 px-4 py-3">
														<div className="min-w-0 flex-1">
															<div className="flex items-center gap-1.5">
																<IconButton
																	size="sm"
																	label={
																		expanded
																			? m.settings_provider_hide_details()
																			: m.settings_provider_show_details()
																	}
																	icon={
																		expanded ? (
																			<ChevronDown aria-hidden="true" />
																		) : (
																			<ChevronRight aria-hidden="true" />
																		)
																	}
																	onClick={() => listState.toggleExpanded(model.id)}
																/>
																<span className="min-w-0 font-mono text-sm font-medium break-all text-ink">
																	{model.id}
																</span>
															</div>
															<div className="mt-1 flex flex-wrap items-center gap-1.5 ps-8">
																<span className="text-xs text-muted-foreground">
																	{modelTypeLabel(model.modelType)}
																</span>
																{caps.map((cap) => (
																	<Tag key={cap}>{cap}</Tag>
																))}
															</div>
														</div>
														<Switch
															checked={model.enabled}
															disabled={disabled}
															aria-label={`${m.settings_ai_providers_model_enabled()} ${model.id}`}
															onCheckedChange={(enabled) =>
																updateModel(model.id, { ...model, enabled })
															}
														/>
													</div>
													{expanded ? (
														<ModelDetailEditor
															model={model}
															supportsApiMode={supportsApiMode}
															disabled={disabled}
															onUpdate={(next) => updateModel(model.id, next)}
															onRemove={() => removeModel(model.id)}
														/>
													) : null}
												</li>
											);
										})}
									</ul>
								) : (
									<div className="overflow-x-auto">
										<table
											aria-label={m.settings_ai_providers_models_heading()}
											className="w-full border-collapse text-start"
										>
											<thead>
												<tr className="border-b border-border">
													<th
														scope="col"
														className="px-4 py-2 text-start text-xs font-medium text-muted-foreground"
													>
														{m.settings_provider_col_model()}
													</th>
													<th
														scope="col"
														className="w-24 px-4 py-2 text-start text-xs font-medium text-muted-foreground"
													>
														{m.settings_provider_col_type()}
													</th>
													<th
														scope="col"
														className="px-4 py-2 text-start text-xs font-medium text-muted-foreground"
													>
														{m.settings_provider_col_caps()}
													</th>
													<th
														scope="col"
														className="w-20 px-4 py-2 text-end text-xs font-medium text-muted-foreground"
													>
														{m.settings_provider_col_enabled()}
													</th>
												</tr>
											</thead>
											<tbody>
												{group.models.map((summary) => {
													const model = modelsById.get(summary.id);
													if (model === undefined) return null;
													const expanded = listState.expanded.has(model.id);
													const caps = modelCapTags(model);
													return (
														<Fragment key={model.id}>
															<tr className="border-b border-border last:border-b-0">
																<th scope="row" className="px-4 py-2 text-start font-normal">
																	<div className="flex items-center gap-1.5">
																		<IconButton
																			size="sm"
																			label={
																				expanded
																					? m.settings_provider_hide_details()
																					: m.settings_provider_show_details()
																			}
																			icon={
																				expanded ? (
																					<ChevronDown aria-hidden="true" />
																				) : (
																					<ChevronRight aria-hidden="true" />
																				)
																			}
																			onClick={() => listState.toggleExpanded(model.id)}
																		/>
																		<span className="font-mono text-sm font-medium break-all text-ink">
																			{model.id}
																		</span>
																	</div>
																</th>
																<td className="px-4 py-2 text-sm text-ink-soft whitespace-nowrap">
																	{modelTypeLabel(model.modelType)}
																</td>
																<td className="px-4 py-2">
																	<div className="flex flex-wrap gap-1">
																		{caps.map((cap) => (
																			<Tag key={cap}>{cap}</Tag>
																		))}
																	</div>
																</td>
																<td className="px-4 py-2 text-end">
																	<div className="inline-flex justify-end">
																		<Switch
																			checked={model.enabled}
																			disabled={disabled}
																			aria-label={`${m.settings_ai_providers_model_enabled()} ${model.id}`}
																			onCheckedChange={(enabled) =>
																				updateModel(model.id, { ...model, enabled })
																			}
																		/>
																	</div>
																</td>
															</tr>
															{expanded ? (
																<tr className="border-b border-border last:border-b-0">
																	<td colSpan={4} className="p-0">
																		<ModelDetailEditor
																			model={model}
																			supportsApiMode={supportsApiMode}
																			disabled={disabled}
																			onUpdate={(next) => updateModel(model.id, next)}
																			onRemove={() => removeModel(model.id)}
																		/>
																	</td>
																</tr>
															) : null}
														</Fragment>
													);
												})}
											</tbody>
										</table>
									</div>
								)}
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
}
