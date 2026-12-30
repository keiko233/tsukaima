"use client";

import { Search } from "lucide-react";
import { useMemo, useState } from "react";
import type { ToolCatalogEntry } from "@tsukaima/contracts";
import {
	Button,
	Chip,
	EmptyState,
	Input,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Switch,
	Table,
	TextLink,
	Toolbar,
	type TableColumn,
} from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";
import {
	SOURCE_FILTER_LABEL,
	SOURCE_FILTERS,
	SOURCE_LABEL,
	STATUS_FILTER_LABEL,
	STATUS_FILTERS,
	formatAmount,
	type SourceFilter,
	type StatusFilter,
} from "./tool-compression-shared";
import { ToolStatusBadge } from "./tool-detail-inspector";

export interface ToolCatalogProps {
	readonly tools: readonly ToolCatalogEntry[];
	readonly selectedName: string | null;
	readonly compact: boolean;
	readonly disabled: boolean;
	readonly onSelectTool: (name: string) => void;
	readonly onToggleOverride: (toolName: string, enabled: boolean) => void;
}

export function ToolCatalog({
	tools,
	selectedName,
	compact,
	disabled,
	onSelectTool,
	onToggleOverride,
}: ToolCatalogProps) {
	const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
	const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
	const [query, setQuery] = useState("");

	const filtered = useMemo(() => {
		const needle = query.trim().toLowerCase();
		return tools.filter((tool) => {
			if (sourceFilter !== "all" && tool.sourceKind !== sourceFilter) return false;
			if (statusFilter === "needsCompression") {
				if (!tool.needsCompression) return false;
			} else if (statusFilter !== "all" && tool.status !== statusFilter) {
				return false;
			}
			if (needle.length > 0) {
				const haystack = `${tool.name} ${tool.sourceLabel}`.toLowerCase();
				if (!haystack.includes(needle)) return false;
			}
			return true;
		});
	}, [query, sourceFilter, statusFilter, tools]);

	const columns: TableColumn<ToolCatalogEntry>[] = [
		{
			id: "name",
			header: m.settings_tools_col_name(),
			cell: (tool) => (
				<TextLink
					onClick={(event) => {
						event.stopPropagation();
						onSelectTool(tool.name);
					}}
					className="h-auto p-0 touch:h-auto touch:min-h-9 text-start font-mono text-sm font-medium break-all text-ink no-underline hover:underline"
				>
					{tool.name}
				</TextLink>
			),
		},
		{
			id: "source",
			header: m.settings_tools_col_source(),
			width: "160px",
			cell: (tool) => (
				<span className="text-xs text-muted-foreground">
					{SOURCE_LABEL[tool.sourceKind]()} · {tool.sourceLabel}
				</span>
			),
		},
		{
			id: "original",
			header: m.settings_tools_col_original(),
			width: "84px",
			align: "end",
			cell: (tool) => (
				<span className="font-mono text-xs text-muted-foreground tabular-nums">
					{formatAmount(tool.originalTokens)}
				</span>
			),
		},
		{
			id: "compressed",
			header: m.settings_tools_col_compressed(),
			width: "96px",
			align: "end",
			cell: (tool) => (
				<span className="font-mono text-xs text-ink tabular-nums">
					{formatAmount(tool.effectiveTokens)}
				</span>
			),
		},
		{
			id: "status",
			header: m.settings_tools_col_status(),
			width: "120px",
			cell: (tool) => <ToolStatusBadge tool={tool} />,
		},
		{
			id: "enabled",
			header: m.settings_tools_col_use(),
			width: "88px",
			align: "end",
			cell: (tool) => (
				<div className="inline-flex justify-end" onClick={(event) => event.stopPropagation()}>
					<Switch
						aria-label={`${m.settings_tools_col_use()} ${tool.name}`}
						checked={tool.overrideEnabled}
						disabled={disabled || tool.compressedDescription === null}
						onCheckedChange={(enabled) => onToggleOverride(tool.name, enabled)}
					/>
				</div>
			),
		},
	];

	const clearFilters = () => {
		setSourceFilter("all");
		setStatusFilter("all");
		setQuery("");
	};

	const isFiltered = sourceFilter !== "all" || statusFilter !== "all" || query.trim().length > 0;

	return (
		<section className="flex flex-col gap-3">
			<h2 className="text-base font-semibold text-ink">{m.tools_compression_catalog_title()}</h2>

			<div className="overflow-hidden rounded-xl border border-border bg-card">
				<Toolbar
					label={m.tools_compression_catalog_title()}
					leading={
						<div className="flex flex-wrap items-center gap-2">
							<Select value={sourceFilter} onValueChange={setSourceFilter}>
								<SelectTrigger
									size="sm"
									aria-label={m.tools_compression_filter_source()}
									className="w-32"
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{SOURCE_FILTERS.map((filter) => (
										<SelectItem key={filter} value={filter}>
											{SOURCE_FILTER_LABEL[filter]()}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							<span aria-hidden="true" className="h-5 w-px bg-border max-sm:hidden" />
							<div
								role="group"
								aria-label={m.tools_compression_filter_status()}
								className="flex flex-wrap gap-1.5 touch:gap-2"
							>
								{STATUS_FILTERS.map((filter) => (
									<Chip
										key={filter}
										selected={statusFilter === filter}
										onSelectedChange={() => setStatusFilter(filter)}
									>
										{STATUS_FILTER_LABEL[filter]()}
									</Chip>
								))}
							</div>
							<Input
								type="search"
								size="sm"
								value={query}
								onValueChange={setQuery}
								aria-label={m.tools_compression_filter_search()}
								placeholder={m.tools_compression_search_placeholder()}
								leadingIcon={<Search aria-hidden="true" />}
								className="w-48 max-sm:w-full"
							/>
						</div>
					}
					trailing={
						<span className="tabular-nums">
							{m.tools_compression_catalog_count({
								shown: filtered.length,
								total: tools.length,
							})}
						</span>
					}
				/>

				{filtered.length === 0 ? (
					<EmptyState
						title={
							tools.length === 0
								? m.tools_compression_catalog_empty_all()
								: m.tools_compression_catalog_empty()
						}
						action={
							isFiltered ? (
								<Button size="sm" variant="secondary" onClick={clearFilters}>
									{m.settings_search_clear()}
								</Button>
							) : undefined
						}
					/>
				) : compact ? (
					<ul>
						{filtered.map((tool) => {
							const selected = selectedName === tool.name;
							return (
								<li
									key={`${tool.sourceKind}:${tool.sourceId}:${tool.name}`}
									data-selected={selected || undefined}
									onClick={() => onSelectTool(tool.name)}
									className={cn(
										"flex flex-col gap-2 border-b border-border px-4 py-3 last:border-b-0",
										selected && "bg-accent-soft",
									)}
								>
									<div className="flex items-start justify-between gap-2">
										<div className="min-w-0 flex-1">
											<TextLink
												onClick={(event) => {
													event.stopPropagation();
													onSelectTool(tool.name);
												}}
												className="h-auto p-0 touch:h-auto touch:min-h-9 text-start font-mono text-sm font-medium break-all text-ink no-underline"
											>
												{tool.name}
											</TextLink>
											<div className="text-xs text-muted-foreground">
												{SOURCE_LABEL[tool.sourceKind]()} · {tool.sourceLabel}
											</div>
										</div>
										<Switch
											aria-label={`${m.settings_tools_col_use()} ${tool.name}`}
											checked={tool.overrideEnabled}
											disabled={disabled || tool.compressedDescription === null}
											onCheckedChange={(enabled) => onToggleOverride(tool.name, enabled)}
										/>
									</div>
									<div className="flex items-center justify-between gap-2">
										<span className="font-mono text-xs text-muted-foreground tabular-nums">
											{formatAmount(tool.originalTokens)} → {formatAmount(tool.effectiveTokens)}
										</span>
										<ToolStatusBadge tool={tool} />
									</div>
								</li>
							);
						})}
					</ul>
				) : (
					<Table
						label={m.tools_compression_catalog_title()}
						columns={columns}
						rows={filtered}
						rowKey={(tool) => tool.name}
						{...(selectedName === null ? {} : { selectedKey: selectedName })}
						onRowActivate={(tool) => onSelectTool(tool.name)}
						className="rounded-none border-0"
					/>
				)}
			</div>
		</section>
	);
}
