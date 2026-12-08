"use client";

import { ChevronDown, ChevronRight, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { Button } from "@tsukaima/ui/components/motion/button";
import { Input } from "@tsukaima/ui/components/motion/input";
import { EditorialSwitch } from "@tsukaima/ui/components/editorial/switch";

/** Capability tag -> concise chip, in display order. Unknown tags fall through as-is. */
export const MODEL_CAPABILITY_CHIPS: Readonly<Record<string, string>> = {
	"audio-input": "audio",
	"audio.transcribe": "stt",
	"audio.tts": "tts",
	"decision.choice": "decision",
	embedding: "embed",
	"image.edit": "img-edit",
	"image.generate": "img-gen",
	"media.understand": "understand",
	reasoning: "reasoning",
	"chat.sidechat": "sidechat",
	thinking: "thinking",
	"tool-use": "tools",
	"video.generate": "vid-gen",
	"video.image2video": "img2vid",
	"video-input": "video",
	vision: "vision",
};

/** Reduce raw capability tags to short chips, dropping tags that carry no new information. */
export function capabilityChips(capabilities: readonly string[]): readonly string[] {
	const chips = new Set<string>();
	for (const capability of capabilities) {
		const chip = MODEL_CAPABILITY_CHIPS[capability];
		if (chip === undefined) continue;
		if (chip === "thinking") continue;
		chips.add(chip);
	}
	return [...chips];
}

/** One row's worth of model identity and capability metadata. */
export interface CompactModelSummary {
	readonly id: string;
	readonly name?: string | undefined;
	readonly enabled: boolean;
	readonly contextWindow?: number | undefined;
	readonly free?: boolean | undefined;
	readonly modelType?: string | undefined;
	readonly apiMode?: string | undefined;
	readonly vendor?: string | undefined;
	/** Capability tags already reduced to display chips (`tools`, `vision`, ...). */
	readonly chips: readonly string[];
}

/** `128000` -> `128k`, `1000000` -> `1.0M`. */
export function formatContextWindow(value: number | undefined): string | undefined {
	if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
	if (value >= 1_000_000) {
		const millions = value / 1_000_000;
		return `${millions >= 10 ? Math.round(millions) : millions.toFixed(1)}M`;
	}
	if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
	return String(Math.round(value));
}

export type ModelListFilterId =
	| "all"
	| "enabled"
	| "chat"
	| "reasoning"
	| "multimodal"
	| "decision"
	| "embedding"
	| "image"
	| "video"
	| "audio";

export interface ModelListFilter {
	readonly id: ModelListFilterId;
	readonly label: string;
	/** Chip or capability tag that satisfies the filter; `undefined` matches everything. */
	readonly match?: (model: CompactModelSummary) => boolean;
}

const hasChip = (model: CompactModelSummary, ...chips: readonly string[]): boolean =>
	chips.some((chip) => model.chips.includes(chip));

/** The shared filter set. Every plugin list uses it so operators learn one vocabulary. */
export function modelListFilters(labels: {
	readonly all: string;
	readonly audio: string;
	readonly chat: string;
	readonly decision: string;
	readonly embedding: string;
	readonly enabled: string;
	readonly image: string;
	readonly multimodal: string;
	readonly reasoning: string;
	readonly video: string;
}): readonly ModelListFilter[] {
	return [
		{ id: "all", label: labels.all },
		{ id: "enabled", label: labels.enabled, match: (model) => model.enabled },
		{
			id: "chat",
			label: labels.chat,
			match: (model) => model.modelType === undefined || model.modelType === "chat",
		},
		{ id: "reasoning", label: labels.reasoning, match: (model) => hasChip(model, "reasoning") },
		{
			id: "multimodal",
			label: labels.multimodal,
			match: (model) => hasChip(model, "vision", "audio", "video"),
		},
		{ id: "decision", label: labels.decision, match: (model) => hasChip(model, "decision") },
		{ id: "embedding", label: labels.embedding, match: (model) => hasChip(model, "embed") },
		{ id: "image", label: labels.image, match: (model) => hasChip(model, "img-gen") },
		{ id: "video", label: labels.video, match: (model) => hasChip(model, "vid-gen") },
		{ id: "audio", label: labels.audio, match: (model) => hasChip(model, "audio", "tts", "stt") },
	];
}

export function filterModels(
	models: readonly CompactModelSummary[],
	filterId: ModelListFilterId,
	filters: readonly ModelListFilter[],
	query: string,
): readonly CompactModelSummary[] {
	const filter = filters.find((candidate) => candidate.id === filterId);
	const normalized = query.trim().toLowerCase();
	return models.filter((model) => {
		if (filter?.match !== undefined && !filter.match(model)) return false;
		if (normalized.length === 0) return true;
		return (
			model.id.toLowerCase().includes(normalized) ||
			model.name?.toLowerCase().includes(normalized) === true ||
			model.vendor?.toLowerCase().includes(normalized) === true ||
			model.chips.some((chip) => chip.toLowerCase().includes(normalized))
		);
	});
}

export type ModelGroupBy = "none" | "vendor" | "modelType";

export interface ModelGroup {
	readonly key: string;
	readonly label: string;
	readonly models: readonly CompactModelSummary[];
}

/** Group by vendor or model type; `none` keeps catalog order in a single group. */
export function groupModels(
	models: readonly CompactModelSummary[],
	groupBy: ModelGroupBy,
	unknownLabel: string,
): readonly ModelGroup[] {
	if (groupBy === "none") {
		return [{ key: "all", label: unknownLabel, models }];
	}
	const groups = new Map<string, CompactModelSummary[]>();
	for (const model of models) {
		const raw = groupBy === "vendor" ? model.vendor : model.modelType;
		const key = raw === undefined || raw.trim().length === 0 ? unknownLabel : raw;
		const bucket = groups.get(key);
		if (bucket === undefined) groups.set(key, [model]);
		else bucket.push(model);
	}
	return [...groups.entries()]
		.toSorted(([a], [b]) => a.localeCompare(b))
		.map(([key, grouped]) => ({ key, label: key, models: grouped }));
}

function Chip({ children, muted = false }: { children: string; muted?: boolean }) {
	return (
		<span
			className={
				muted
					? "shrink-0 rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
					: "shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 font-mono text-[10px] text-accent-ink"
			}
		>
			{children}
		</span>
	);
}

export interface CompactModelRowProps {
	readonly model: CompactModelSummary;
	readonly isDefault?: boolean;
	readonly defaultLabel?: string;
	readonly enableLabel: string;
	readonly detailsLabel: string;
	readonly hideDetailsLabel: string;
	readonly removeLabel: string;
	readonly expanded: boolean;
	readonly onToggleEnabled: (enabled: boolean) => void;
	readonly onToggleExpanded: () => void;
	readonly onRemove: () => void;
	/** Inline editor for capabilities and advanced parameters. */
	readonly children?: React.ReactNode;
}

/**
 * One scannable line per model: switch, name, muted id, badges, and the expand/remove controls.
 * Everything else lives behind `Details` so a 40-model catalog stays readable.
 */
export function CompactModelRow({
	children,
	defaultLabel,
	detailsLabel,
	enableLabel,
	expanded,
	hideDetailsLabel,
	isDefault = false,
	model,
	onRemove,
	onToggleEnabled,
	onToggleExpanded,
	removeLabel,
}: CompactModelRowProps) {
	const contextWindow = formatContextWindow(model.contextWindow);
	const title = model.name ?? model.id;
	return (
		<div className="border-t border-line">
			<div className="flex flex-wrap items-center gap-2 py-2">
				<EditorialSwitch
					ariaLabel={enableLabel}
					checked={model.enabled}
					onCheckedChange={onToggleEnabled}
				/>
				<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
					<span className="max-w-56 truncate font-mono text-[13px] font-medium">{title}</span>
					{model.name === undefined ? null : (
						<span className="max-w-48 truncate font-mono text-[11px] text-muted-foreground">
							{model.id}
						</span>
					)}
					{contextWindow === undefined ? null : <Chip muted>{contextWindow}</Chip>}
					{model.free === true ? <Chip>free</Chip> : null}
					{model.modelType === undefined || model.modelType === "chat" ? null : (
						<Chip muted>{model.modelType}</Chip>
					)}
					{model.apiMode === undefined || model.apiMode === "inherit" ? null : (
						<Chip muted>{model.apiMode}</Chip>
					)}
					{isDefault && defaultLabel !== undefined ? <Chip>{defaultLabel}</Chip> : null}
					{model.chips.map((chip) => (
						<Chip key={chip} muted>
							{chip}
						</Chip>
					))}
				</div>
				<Button
					size="xs"
					variant="ghost"
					aria-expanded={expanded}
					leadingIcon={expanded ? <ChevronDown /> : <ChevronRight />}
					onClick={onToggleExpanded}
				>
					{expanded ? hideDetailsLabel : detailsLabel}
				</Button>
				<Button
					size="iconSm"
					variant="ghost"
					aria-label={removeLabel}
					title={removeLabel}
					onClick={onRemove}
				>
					<Trash2 />
				</Button>
			</div>
			{expanded ? (
				<div className="ms-1 mb-3 grid gap-3 border-s-2 border-accent-ink py-3 ps-4">
					{children}
				</div>
			) : null}
		</div>
	);
}

export interface ModelListToolbarProps {
	readonly filters: readonly ModelListFilter[];
	readonly activeFilter: ModelListFilterId;
	readonly onFilterChange: (next: ModelListFilterId) => void;
	readonly query: string;
	readonly onQueryChange: (next: string) => void;
	readonly searchLabel: string;
	readonly groupBy: ModelGroupBy;
	readonly onGroupByChange: (next: ModelGroupBy) => void;
	readonly groupLabels: { readonly none: string; readonly vendor: string; readonly modelType: string };
	readonly filteredCount: number;
	readonly onEnableAll: () => void;
	readonly onDisableAll: () => void;
	readonly enableAllLabel: string;
	readonly disableAllLabel: string;
	readonly allExpanded: boolean;
	readonly onToggleExpandAll: () => void;
	readonly expandAllLabel: string;
	readonly collapseAllLabel: string;
	readonly extra?: React.ReactNode;
}

/** Search, capability filter chips, grouping, and batch actions for the filtered list. */
export function ModelListToolbar({
	activeFilter,
	allExpanded,
	collapseAllLabel,
	disableAllLabel,
	enableAllLabel,
	expandAllLabel,
	extra,
	filteredCount,
	filters,
	groupBy,
	groupLabels,
	onDisableAll,
	onEnableAll,
	onFilterChange,
	onGroupByChange,
	onQueryChange,
	onToggleExpandAll,
	query,
	searchLabel,
}: ModelListToolbarProps) {
	return (
		<div className="space-y-2">
			<div className="flex flex-wrap gap-2">
				<Input
					aria-label={searchLabel}
					className="min-w-0 flex-1 basis-44"
					placeholder={searchLabel}
					value={query}
					onChange={onQueryChange}
				/>
				{extra}
			</div>
			<div className="flex flex-wrap items-center gap-1">
				{filters.map((filter) => (
					<Button
						key={filter.id}
						size="xs"
						variant="ghost"
						aria-pressed={filter.id === activeFilter}
						className="rounded-full bg-muted text-muted-foreground aria-pressed:bg-accent-soft aria-pressed:text-accent-ink"
						onClick={() => onFilterChange(filter.id)}
					>
						{filter.label}
					</Button>
				))}
			</div>
			<div className="flex flex-wrap items-center gap-1">
				{(["none", "vendor", "modelType"] as const).map((option) => (
					<Button
						key={option}
						size="xs"
						variant="ghost"
						aria-pressed={groupBy === option}
						className="rounded-full bg-muted text-muted-foreground aria-pressed:bg-accent-soft aria-pressed:text-accent-ink"
						onClick={() => onGroupByChange(option)}
					>
						{groupLabels[option]}
					</Button>
				))}
				<div className="ms-auto flex flex-wrap items-center gap-1">
					<Button size="xs" variant="outline" disabled={filteredCount === 0} onClick={onEnableAll}>
						{enableAllLabel}
					</Button>
					<Button size="xs" variant="outline" disabled={filteredCount === 0} onClick={onDisableAll}>
						{disableAllLabel}
					</Button>
					<Button size="xs" variant="ghost" onClick={onToggleExpandAll}>
						{allExpanded ? collapseAllLabel : expandAllLabel}
					</Button>
				</div>
			</div>
		</div>
	);
}

export interface ModelGroupSectionProps {
	readonly group: ModelGroup;
	readonly collapsible: boolean;
	readonly collapsed: boolean;
	readonly onToggle: () => void;
	readonly children: React.ReactNode;
}

/** Collapsible vendor/type section; groups only collapse once the catalog is large. */
export function ModelGroupSection({
	children,
	collapsed,
	collapsible,
	group,
	onToggle,
}: ModelGroupSectionProps) {
	if (!collapsible) return <div>{children}</div>;
	return (
		<div>
			<button
				type="button"
				aria-expanded={!collapsed}
				className="flex w-full items-center gap-2 border-t border-line py-2 text-start text-[11px] font-medium tracking-[0.12em] text-muted-foreground uppercase hover:text-accent-ink"
				onClick={onToggle}
			>
				{collapsed ? <ChevronRight className="size-3.5" /> : <ChevronDown className="size-3.5" />}
				<span className="min-w-0 flex-1 truncate">{group.label}</span>
				<span>{group.models.length}</span>
			</button>
			{collapsed ? null : children}
		</div>
	);
}

/** Shared expansion/group state for a compact model list. */
export function useModelListState(models: readonly CompactModelSummary[]) {
	const [query, setQuery] = useState("");
	const [filterId, setFilterId] = useState<ModelListFilterId>("all");
	const [groupBy, setGroupBy] = useState<ModelGroupBy>("none");
	const [expandedIds, setExpandedIds] = useState<readonly string[]>([]);
	const [collapsedGroups, setCollapsedGroups] = useState<readonly string[]>([]);
	const expanded = useMemo(() => new Set(expandedIds), [expandedIds]);
	const collapsed = useMemo(() => new Set(collapsedGroups), [collapsedGroups]);
	const toggleExpanded = (id: string) =>
		setExpandedIds((current) =>
			current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
		);
	const toggleGroup = (key: string) =>
		setCollapsedGroups((current) =>
			current.includes(key) ? current.filter((entry) => entry !== key) : [...current, key],
		);
	const allExpanded = models.length > 0 && models.every((model) => expanded.has(model.id));
	const toggleExpandAll = () =>
		setExpandedIds(allExpanded ? [] : models.map((model) => model.id));
	return {
		allExpanded,
		collapsed,
		expanded,
		filterId,
		groupBy,
		query,
		setFilterId,
		setGroupBy,
		setQuery,
		toggleExpandAll,
		toggleExpanded,
		toggleGroup,
	};
}
