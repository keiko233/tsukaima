"use client";

import type { ModelCatalogEntry, ModelSelection } from "@tsukaima/contracts";
import {
	Select,
	SelectContent,
	SelectEmpty,
	SelectItem,
	SelectSearch,
	SelectTrigger,
	SelectValue,
	StatusBadge,
	Table,
	TextLink,
	type TableColumn,
} from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";
import {
	modelOptionLabel,
	modelSelectionKey,
	parseModelSelectionKey,
} from "../../_modules/policy/conversation-policy-fields";
import {
	formatCallsCount,
	formatFallbackSummary,
	isFastNotVision,
	type ModelUseRow,
} from "./model-routing-types";

const UNSET = "__unset__";
const SEARCH_THRESHOLD = 12;

export interface ModelUseTableProps {
	readonly title: string;
	readonly rows: readonly ModelUseRow[];
	readonly catalog: readonly ModelCatalogEntry[];
	readonly providerNames?: ReadonlyMap<string, string> | undefined;
	readonly selectedId: string | null;
	readonly disabled: boolean;
	readonly compact: boolean;
	readonly onSelectRow: (id: string) => void;
	readonly onChangeSettingsSelection: (
		field: "chatModel" | "workspaceModel" | "hygieneModel",
		value: ModelSelection | null,
	) => void;
	readonly onChangeSettingsId: (
		field: "gateModelId" | "sidechatModelId" | "memoryModelId",
		value: string | null,
	) => void;
	readonly onSaveRolePrimary: (row: Extract<ModelUseRow, { kind: "role" }>, primary: ModelSelection) => void;
	readonly onClearRole: (row: Extract<ModelUseRow, { kind: "role" }>) => void;
}

function renderModelSelect({
	row,
	catalog,
	providerNames,
	disabled,
	onChangeSettingsSelection,
	onChangeSettingsId,
	onSaveRolePrimary,
	onClearRole,
}: {
	readonly row: ModelUseRow;
	readonly catalog: readonly ModelCatalogEntry[];
	readonly providerNames?: ReadonlyMap<string, string> | undefined;
	readonly disabled: boolean;
	readonly onChangeSettingsSelection: ModelUseTableProps["onChangeSettingsSelection"];
	readonly onChangeSettingsId: ModelUseTableProps["onChangeSettingsId"];
	readonly onSaveRolePrimary: ModelUseTableProps["onSaveRolePrimary"];
	readonly onClearRole: ModelUseTableProps["onClearRole"];
}) {
	if (row.kind === "settings-selection") {
		const missing =
			row.value !== undefined &&
			!row.options.some(
				(entry) => entry.id === row.value?.modelId && entry.providerId === row.value?.providerId,
			);
		const useSearch = row.options.length > SEARCH_THRESHOLD;
		return (
			<div onClick={(event) => event.stopPropagation()}>
				<Select
					disabled={disabled}
					value={row.value === undefined ? UNSET : modelSelectionKey(row.value)}
					onValueChange={(next) =>
						onChangeSettingsSelection(
							row.field,
							next === UNSET ? null : (parseModelSelectionKey(next) ?? null),
						)
					}
				>
					<SelectTrigger aria-label={row.label} className="w-full md:max-w-[220px]">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{useSearch ? <SelectSearch placeholder={m.settings_models_search_model()} /> : null}
						<SelectEmpty />
						<SelectItem value={UNSET}>{row.noneLabel}</SelectItem>
						{row.options.map((model) => (
							<SelectItem
								key={`${model.providerId}:${model.id}`}
								value={modelSelectionKey({ modelId: model.id, providerId: model.providerId })}
							>
								{modelOptionLabel(model, providerNames)}
							</SelectItem>
						))}
						{missing && row.value !== undefined ? (
							<SelectItem
								value={modelSelectionKey(row.value)}
								label={`${row.value.modelId} · ${row.unavailableLabel}`}
							>
								{row.value.modelId} · {row.unavailableLabel}
							</SelectItem>
						) : null}
					</SelectContent>
				</Select>
			</div>
		);
	}

	if (row.kind === "settings-id") {
		const missing =
			row.value !== undefined && !row.options.some((option) => option.value === row.value);
		const useSearch = row.options.length > SEARCH_THRESHOLD;
		return (
			<div onClick={(event) => event.stopPropagation()}>
				<Select
					disabled={disabled}
					value={row.value ?? UNSET}
					onValueChange={(next) =>
						onChangeSettingsId(row.field, next === UNSET ? null : next)
					}
				>
					<SelectTrigger aria-label={row.label} className="w-full md:max-w-[220px]">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{useSearch ? <SelectSearch placeholder={m.settings_models_search_model()} /> : null}
						<SelectEmpty />
						<SelectItem value={UNSET}>{row.noneLabel}</SelectItem>
						{row.options.map((option) => (
							<SelectItem key={option.value} value={option.value} label={option.label}>
								{option.label}
							</SelectItem>
						))}
						{missing && row.value !== undefined ? (
							<SelectItem value={row.value} label={`${row.value} · ${row.unavailableLabel}`}>
								{row.value} · {row.unavailableLabel}
							</SelectItem>
						) : null}
					</SelectContent>
				</Select>
			</div>
		);
	}

	const options = row.role.eligible.length > 0 ? row.role.eligible : catalog;
	const resolvedLabel = row.role.resolved
		? m.settings_models_default_with_model({ model: row.role.resolved.modelId })
		: m.settings_models_unresolved();
	const currentSelection = row.role.primary;
	const missing =
		currentSelection !== undefined &&
		!options.some(
			(entry) =>
				entry.id === currentSelection.modelId && entry.providerId === currentSelection.providerId,
		);
	const useSearch = options.length > SEARCH_THRESHOLD;

	return (
		<div onClick={(event) => event.stopPropagation()}>
			<Select
				disabled={disabled}
				value={currentSelection === undefined ? UNSET : modelSelectionKey(currentSelection)}
				onValueChange={(next) => {
					if (next === UNSET) {
						onClearRole(row);
						return;
					}
					const parsed = parseModelSelectionKey(next);
					if (parsed !== undefined) onSaveRolePrimary(row, parsed);
				}}
			>
				<SelectTrigger aria-label={row.label} className="w-full md:max-w-[220px]">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{useSearch ? <SelectSearch placeholder={m.settings_models_search_model()} /> : null}
					<SelectEmpty />
					<SelectItem value={UNSET}>{resolvedLabel}</SelectItem>
					{options.map((model) => (
						<SelectItem
							key={`${model.providerId}:${model.id}`}
							value={modelSelectionKey({ modelId: model.id, providerId: model.providerId })}
						>
							{modelOptionLabel(model, providerNames)}
						</SelectItem>
					))}
					{missing && currentSelection !== undefined ? (
						<SelectItem
							value={modelSelectionKey(currentSelection)}
							label={`${currentSelection.modelId} · ${m.settings_models_unavailable()}`}
						>
							{currentSelection.modelId} · {m.settings_models_unavailable()}
						</SelectItem>
					) : null}
				</SelectContent>
			</Select>
		</div>
	);
}

function renderUseCell(row: ModelUseRow, onSelect: () => void) {
	const fastWarn = row.kind === "role" && isFastNotVision(row.role);
	return (
		<div className="flex min-w-0 flex-col gap-0.5">
			<div className="flex flex-wrap items-center gap-2">
				<TextLink
					onClick={(event) => {
						event.stopPropagation();
						onSelect();
					}}
					className="h-auto p-0 text-start text-sm font-medium text-ink no-underline hover:underline"
				>
					{row.label}
				</TextLink>
				{row.kind === "role" && row.role.unavailable ? (
					<StatusBadge state="bad" label={m.settings_models_unavailable()} />
				) : null}
			</div>
			<span className="text-xs font-normal text-muted-foreground">{row.hint}</span>
			{fastWarn ? (
				<span className="text-xs font-normal text-warning">
					{m.settings_models_fast_not_vision()}
				</span>
			) : null}
		</div>
	);
}

export function ModelUseTable(props: ModelUseTableProps) {
	const {
		title,
		rows,
		catalog,
		providerNames,
		selectedId,
		disabled,
		compact,
		onSelectRow,
		onChangeSettingsSelection,
		onChangeSettingsId,
		onSaveRolePrimary,
		onClearRole,
	} = props;

	if (rows.length === 0) return null;

	const columns: TableColumn<ModelUseRow>[] = [
		{
			id: "use",
			header: m.settings_models_col_use(),
			cell: (row) => renderUseCell(row, () => onSelectRow(row.id)),
		},
		{
			id: "model",
			header: m.settings_models_col_model(),
			width: "228px",
			cell: (row) =>
				renderModelSelect({
					row,
					catalog,
					providerNames,
					disabled,
					onChangeSettingsSelection,
					onChangeSettingsId,
					onSaveRolePrimary,
					onClearRole,
				}),
		},
		{
			id: "fallback",
			header: m.settings_models_col_fallback(),
			width: "120px",
			cell: (row) => (
				<span className="block truncate text-sm text-ink-soft">
					{row.kind === "role"
						? formatFallbackSummary(row.role.fallbacks)
						: m.settings_models_none()}
				</span>
			),
		},
		{
			id: "sinceStart",
			header: m.settings_models_col_since_start(),
			width: "88px",
			align: "end",
			cell: (row) => (
				<span className="text-sm text-ink-soft tabular-nums whitespace-nowrap">
					{row.kind === "role" ? formatCallsCount(row.role.usage.calls) : m.settings_models_none()}
				</span>
			),
		},
	];

	return (
		<section className="flex flex-col gap-2">
			<h2 className="text-base font-semibold text-ink">{title}</h2>
			{compact ? (
				<ul className="overflow-hidden rounded-xl border border-border bg-card">
					{rows.map((row) => {
						const selected = selectedId === row.id;
						return (
							<li
								key={row.id}
								data-selected={selected || undefined}
								onClick={() => onSelectRow(row.id)}
								className={cn(
									"flex flex-col gap-2.5 border-b border-border px-4 py-3 last:border-b-0",
									selected && "bg-accent-soft",
								)}
							>
								{renderUseCell(row, () => onSelectRow(row.id))}
								{renderModelSelect({
									row,
									catalog,
									providerNames,
									disabled,
									onChangeSettingsSelection,
									onChangeSettingsId,
									onSaveRolePrimary,
									onClearRole,
								})}
								{row.kind === "role" ? (
									<div className="flex items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums">
										<span className="truncate">
											{m.settings_models_col_fallback()}:{" "}
											{formatFallbackSummary(row.role.fallbacks)}
										</span>
										<span className="shrink-0">{formatCallsCount(row.role.usage.calls)}</span>
									</div>
								) : null}
							</li>
						);
					})}
				</ul>
			) : (
				<Table
					label={title}
					layout="fixed"
					columns={columns}
					rows={rows}
					rowKey={(row) => row.id}
					{...(selectedId === null ? {} : { selectedKey: selectedId })}
					onRowActivate={(row) => onSelectRow(row.id)}
				/>
			)}
		</section>
	);
}
