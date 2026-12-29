"use client";

import { ChevronDown, ChevronRight } from "lucide-react";
import { Fragment, useMemo, useState } from "react";
import type { AiProviderModel } from "@tsukaima/contracts";
import { groupModels, type ModelGroupBy } from "@tsukaima/sdk/ui";
import {
	Button,
	Chip,
	IconButton,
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

export type ProviderFilterId = "enabled" | "all" | "tools" | "vision" | "image-gen" | "embedding";

/** Default filter is "enabled", falling back to "all" when no model is enabled yet. */
export function resolveDefaultProviderFilter(models: readonly AiProviderModel[]): ProviderFilterId {
	return models.some((model) => model.enabled) ? "enabled" : "all";
}

export function matchesProviderFilter(model: AiProviderModel, filterId: ProviderFilterId): boolean {
	switch (filterId) {
		case "enabled":
			return model.enabled;
		case "all":
			return true;
		case "tools":
			return model.supportsTools;
		case "vision":
			return model.supportsImage;
		case "image-gen":
			return model.supportsImageGeneration || model.modelType === "image";
		case "embedding":
			return model.modelType === "embedding" || model.capabilities.includes("embedding");
	}
}

export interface ProviderModelTableProps {
	readonly models: readonly AiProviderModel[];
	readonly query: string;
	readonly supportsApiMode: boolean;
	readonly disabled: boolean;
	readonly compact: boolean;
	readonly onModelsChange: (
		update: (current: readonly AiProviderModel[]) => readonly AiProviderModel[],
	) => void;
}

export function ProviderModelTable({
	models,
	query,
	supportsApiMode,
	disabled,
	compact,
	onModelsChange,
}: ProviderModelTableProps) {
	const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
	const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
	const [groupBy, setGroupBy] = useState<ModelGroupBy>("none");
	const [filterOverride, setFilterOverride] = useState<ProviderFilterId | null>(null);

	const filterId = filterOverride ?? resolveDefaultProviderFilter(models);
	const modelsById = useMemo(() => new Map(models.map((model) => [model.id, model])), [models]);
	const normalizedQuery = query.trim().toLowerCase();

	const filteredModels = useMemo(() => {
		return models.filter((model) => {
			if (!matchesProviderFilter(model, filterId)) return false;
			if (normalizedQuery.length === 0) return true;
			return (
				model.id.toLowerCase().includes(normalizedQuery) ||
				model.name?.toLowerCase().includes(normalizedQuery) === true ||
				model.vendor?.toLowerCase().includes(normalizedQuery) === true
			);
		});
	}, [filterId, models, normalizedQuery]);

	const groups = useMemo(() => {
		const summaries = filteredModels.map(toCompactSummary);
		return groupModels(summaries, groupBy, m.settings_ai_providers_other_group());
	}, [filteredModels, groupBy]);

	const updateModel = (modelId: string, next: AiProviderModel) =>
		onModelsChange((current) => current.map((item) => (item.id === modelId ? next : item)));
	const removeModel = (modelId: string) =>
		onModelsChange((current) => current.filter((item) => item.id !== modelId));
	const setFilteredEnabled = (enabled: boolean) => {
		const targets = new Set(filteredModels.map((item) => item.id));
		onModelsChange((current) =>
			current.map((item) => (targets.has(item.id) ? { ...item, enabled } : item)),
		);
	};

	const toggleExpanded = (id: string) => {
		setExpanded((current) => {
			const next = new Set(current);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};
	const allExpanded =
		filteredModels.length > 0 && filteredModels.every((model) => expanded.has(model.id));
	const toggleExpandAll = () => {
		setExpanded(allExpanded ? new Set() : new Set(filteredModels.map((model) => model.id)));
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
	const allFilteredEnabled =
		filteredModels.length > 0 && filteredModels.every((item) => item.enabled);

	const filterChips: readonly {
		readonly id: ProviderFilterId;
		readonly label: string;
		readonly count?: number;
	}[] = [
		{ id: "enabled", label: m.settings_ai_providers_filter_enabled(), count: enabledTotal },
		{ id: "all", label: m.settings_ai_providers_filter_all(), count: models.length },
		{ id: "tools", label: m.settings_provider_filter_can_tools() },
		{ id: "vision", label: m.settings_provider_filter_can_vision() },
		{ id: "image-gen", label: m.settings_provider_filter_can_draw() },
		{ id: "embedding", label: m.settings_ai_providers_filter_embedding() },
	];

	return (
		<div className="flex flex-col gap-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div
					role="group"
					aria-label={m.settings_provider_col_caps()}
					className="flex flex-wrap items-center gap-1.5 touch:gap-2"
				>
					{filterChips.map((chip) => (
						<Chip
							key={chip.id}
							selected={filterId === chip.id}
							{...(chip.count === undefined ? {} : { count: chip.count })}
							onSelectedChange={() => setFilterOverride(chip.id)}
						>
							{chip.label}
						</Chip>
					))}
				</div>

				<div className="flex flex-wrap items-center gap-1 touch:gap-2">
					{models.length > 8 ? (
						<Select value={groupBy} onValueChange={(value) => setGroupBy(value as ModelGroupBy)}>
							<SelectTrigger
								size="sm"
								aria-label={m.settings_ai_providers_group_none()}
								className="w-28"
							>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="none">{m.settings_ai_providers_group_none()}</SelectItem>
								<SelectItem value="modelType">{m.settings_ai_providers_group_type()}</SelectItem>
								<SelectItem value="vendor">{m.settings_ai_providers_group_vendor()}</SelectItem>
							</SelectContent>
						</Select>
					) : null}
					<Button size="sm" variant="ghost" onClick={toggleExpandAll}>
						{allExpanded
							? m.settings_ai_providers_collapse_all()
							: m.settings_ai_providers_expand_all()}
					</Button>
					<Button
						size="sm"
						variant="ghost"
						disabled={disabled || filteredModels.length === 0}
						onClick={() => setFilteredEnabled(!allFilteredEnabled)}
					>
						{allFilteredEnabled
							? m.settings_ai_providers_deselect_all()
							: m.settings_ai_providers_select_all()}
					</Button>
				</div>
			</div>

			{filteredModels.length === 0 ? (
				<p className="rounded-xl border border-border bg-card px-4 py-6 text-center text-sm text-muted-foreground">
					{m.settings_ai_providers_no_matches()}
				</p>
			) : (
				<div className="flex flex-col gap-3">
					{groups.map((group) => {
						const groupCollapsed = collapsedGroups.has(group.key);
						const showHeader = groupBy !== "none" && groups.length > 1;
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
										className="h-10 justify-between rounded-none border-b border-border bg-sunk px-4 touch:h-11 touch:after:hidden"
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
											const isExpanded = expanded.has(model.id);
											const caps = modelCapTags(model);
											return (
												<li key={model.id} className="border-b border-border last:border-b-0">
													<div className="flex items-start justify-between gap-3 px-4 py-3">
														<div className="min-w-0 flex-1">
															<div className="flex items-center gap-1.5">
																<IconButton
																	size="sm"
																	label={
																		isExpanded
																			? m.settings_provider_hide_details()
																			: m.settings_provider_show_details()
																	}
																	icon={
																		isExpanded ? (
																			<ChevronDown aria-hidden="true" />
																		) : (
																			<ChevronRight aria-hidden="true" />
																		)
																	}
																	onClick={() => toggleExpanded(model.id)}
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
													{isExpanded ? (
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
													const isExpanded = expanded.has(model.id);
													const caps = modelCapTags(model);
													return (
														<Fragment key={model.id}>
															<tr className="border-b border-border last:border-b-0">
																<th scope="row" className="px-4 py-2 text-start font-normal">
																	<div className="flex items-center gap-1.5">
																		<IconButton
																			size="sm"
																			label={
																				isExpanded
																					? m.settings_provider_hide_details()
																					: m.settings_provider_show_details()
																			}
																			icon={
																				isExpanded ? (
																					<ChevronDown aria-hidden="true" />
																				) : (
																					<ChevronRight aria-hidden="true" />
																				)
																			}
																			onClick={() => toggleExpanded(model.id)}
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
															{isExpanded ? (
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
