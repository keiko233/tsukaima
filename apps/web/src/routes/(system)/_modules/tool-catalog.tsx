"use client";

import { useMutation } from "@tanstack/react-query";
import { TOOL_COMPRESSION_MAX_DESCRIPTION_CHARS, type ToolCatalogEntry } from "@tsukaima/contracts";
import {
	Button,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	EditorialGroup,
	EditorialSelect,
	EditorialSelectContent,
	EditorialSelectItem,
	EditorialSelectTrigger,
	EditorialSelectValue,
	EditorialSwitch,
	cn,
} from "@tsukaima/ui";
import { RefreshCw, RotateCcw, Save, Sparkles } from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import {
	Badge,
	SOURCE_FILTER_LABEL,
	SOURCE_FILTERS,
	SOURCE_LABEL,
	SpawnNotice,
	STATUS_FILTER_LABEL,
	STATUS_FILTERS,
	STATUS_LABEL,
	SURFACE_LABEL,
	formatAmount,
	inputClass,
	sectionLabelClass,
	textareaClass,
	useToolInvalidation,
	type SourceFilter,
	type StatusFilter,
} from "./tool-compression-shared";

function FilterSelect<Value extends string>({
	children,
	id,
	label,
	onChange,
	value,
}: {
	children: ReactNode;
	id: string;
	label: string;
	onChange: (value: Value) => void;
	value: Value;
}) {
	return (
		<div className="flex flex-col gap-1">
			<label className={sectionLabelClass} htmlFor={id}>
				{label}
			</label>
			<EditorialSelect value={value} onValueChange={onChange}>
				<EditorialSelectTrigger className="w-full" id={id}>
					<EditorialSelectValue />
				</EditorialSelectTrigger>
				<EditorialSelectContent>{children}</EditorialSelectContent>
			</EditorialSelect>
		</div>
	);
}

function ToolRow({ tool }: { tool: ToolCatalogEntry }) {
	const toast = useToast();
	const invalidate = useToolInvalidation();
	const [draft, setDraft] = useState<string | null>(null);
	const id = useId();
	const value = draft ?? tool.compressedDescription ?? "";
	const dirty = draft !== null && draft !== (tool.compressedDescription ?? "");
	const canReset = tool.compressedDescription !== null;
	const save = useMutation(
		orpc.admin.tools.saveOverride.mutationOptions({
			onError: (error) =>
				toast.error(m.tools_compression_rewrite_save_failed(), {
					description: errorMessage(error),
				}),
			onSuccess: async () => {
				setDraft(null);
				toast.success(m.tools_compression_rewrite_saved());
				await invalidate();
			},
		}),
	);
	const reset = useMutation(
		orpc.admin.tools.resetOverride.mutationOptions({
			onError: (error) =>
				toast.error(m.tools_compression_rewrite_reset_failed(), {
					description: errorMessage(error),
				}),
			onSuccess: async () => {
				setDraft(null);
				toast.success(m.tools_compression_rewrite_reset());
				await invalidate();
			},
		}),
	);
	const toggle = useMutation(
		orpc.admin.tools.toggleOverride.mutationOptions({
			onError: (error) =>
				toast.error(m.tools_compression_override_failed(), {
					description: errorMessage(error),
				}),
			onSuccess: invalidate,
		}),
	);
	const spawn = useMutation(
		orpc.admin.tools.spawnCompress.mutationOptions({
			onError: (error) =>
				toast.error(m.tools_compression_spawn_failed(), {
					description: errorMessage(error),
				}),
			onSuccess: async (output) => {
				toast.success(m.tools_compression_spawned(), {
					description: <SpawnNotice output={output} />,
				});
				await invalidate();
			},
		}),
	);

	return (
		<Disclosure className="border-b border-border last:border-b-0">
			<DisclosureTrigger>
				<span className="flex min-w-0 flex-col gap-1.5">
					<span className="flex min-w-0 flex-wrap items-center gap-2">
						<span className="truncate font-mono text-[13px] text-ink">{tool.name}</span>
						<span className="truncate text-xs text-muted-foreground">
							{SOURCE_LABEL[tool.sourceKind]()} · {tool.sourceLabel}
						</span>
						{tool.status === "stale" ? (
							<Badge tone="warning">{STATUS_LABEL[tool.status]()}</Badge>
						) : null}
						{tool.deferred ? <Badge tone="muted">{m.tools_compression_deferred()}</Badge> : null}
						<Badge tone="muted">{SURFACE_LABEL[tool.surface]()}</Badge>
					</span>
					<span className="flex flex-wrap items-center gap-2 font-mono text-xs text-muted-foreground tabular-nums">
						<span>
							{formatAmount(tool.originalTokens)} → {formatAmount(tool.effectiveTokens)}
						</span>
						{tool.savedTokens > 0 ? (
							<span>
								{m.tools_compression_tokens_saved({ count: formatAmount(tool.savedTokens) })}
							</span>
						) : null}
					</span>
				</span>
			</DisclosureTrigger>
			<DisclosurePanel>
				<div className="flex flex-col gap-4">
					<div className="flex flex-col gap-2">
						<div className="flex flex-wrap items-baseline justify-between gap-2">
							<h4 className={sectionLabelClass}>{m.tools_compression_original_description()}</h4>
							<span className="text-xs text-muted-foreground tabular-nums">
								{m.tools_compression_original_size({
									chars: formatAmount(tool.originalChars),
									tokens: formatAmount(tool.originalTokens),
								})}
							</span>
						</div>
						<pre className="max-h-52 overflow-auto rounded-md border border-border bg-card p-3 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-muted-foreground">
							{tool.originalDescription}
						</pre>
						<h4 className={sectionLabelClass}>{m.tools_compression_parameters()}</h4>
						{tool.parametersSummary === undefined ? (
							<p className="text-xs text-muted-foreground">
								{m.tools_compression_no_parameters()}
							</p>
						) : (
							<pre className="max-h-40 overflow-auto rounded-md border border-border bg-card p-3 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-muted-foreground">
								{tool.parametersSummary}
							</pre>
						)}
					</div>
					<div className="flex flex-col gap-2">
						{tool.status === "stale" ? (
							<p className="text-xs text-warning">{m.tools_compression_stale_hint()}</p>
						) : null}
						{tool.compressedDescription !== null && !tool.overrideEnabled ? (
							<p className="text-xs text-muted-foreground">{m.tools_compression_disabled_hint()}</p>
						) : null}
						<div className="flex flex-wrap items-baseline justify-between gap-2">
							<label className={sectionLabelClass} htmlFor={`${id}-compressed`}>
								{m.tools_compression_compressed_description()}
							</label>
							<span className="text-xs text-muted-foreground tabular-nums">
								{m.tools_compression_char_count({
									count: value.length,
									max: TOOL_COMPRESSION_MAX_DESCRIPTION_CHARS,
								})}
							</span>
						</div>
						<textarea
							className={cn(textareaClass, "min-h-32 font-mono")}
							id={`${id}-compressed`}
							maxLength={TOOL_COMPRESSION_MAX_DESCRIPTION_CHARS}
							placeholder={m.tools_compression_compressed_placeholder()}
							value={value}
							onChange={(event) => setDraft(event.target.value)}
						/>
						{tool.compressedDescription === null && !dirty ? (
							<p className="text-xs text-muted-foreground">
								{m.tools_compression_no_override()}
							</p>
						) : null}
						<label className="flex items-center gap-2 text-[13px] text-ink">
							<EditorialSwitch
								checked={tool.overrideEnabled}
								disabled={tool.compressedDescription === null || toggle.isPending}
								onCheckedChange={(checked) =>
									toggle.mutate({ enabled: checked, toolName: tool.name })
								}
							/>
							<span>{m.tools_compression_override_enabled()}</span>
						</label>
					</div>
					<div className="flex flex-wrap items-center gap-2 pt-1">
						<Button
							disabled={!dirty || value.trim().length === 0}
							leadingIcon={<Save />}
							loading={save.isPending}
							size="sm"
							onClick={() =>
								save.mutate({ compressedDescription: value.trim(), toolName: tool.name })
							}
						>
							{m.tools_compression_save_rewrite()}
						</Button>
						<Button
							disabled={!canReset}
							leadingIcon={<RotateCcw />}
							loading={reset.isPending}
							size="sm"
							variant="outline"
							onClick={() => reset.mutate({ toolName: tool.name })}
						>
							{m.tools_compression_reset_rewrite()}
						</Button>
						<Button
							leadingIcon={<Sparkles />}
							loading={spawn.isPending}
							size="sm"
							variant="outline"
							onClick={() => spawn.mutate({ toolNames: [tool.name] })}
						>
							{m.tools_compression_compress_agent()}
						</Button>
					</div>
				</div>
			</DisclosurePanel>
		</Disclosure>
	);
}

export function ToolCatalog({
	checking,
	onCheck,
	onSpawnPending,
	pendingCount,
	spawningPending,
	tools,
}: {
	checking: boolean;
	onCheck: () => void;
	onSpawnPending: () => void;
	pendingCount: number;
	spawningPending: boolean;
	tools: readonly ToolCatalogEntry[];
}) {
	const id = useId();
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

	return (
		<EditorialGroup
			framed
			actions={
				<div className="flex flex-wrap items-center gap-2">
					<Button
						leadingIcon={<RefreshCw />}
						loading={checking}
						size="sm"
						variant="outline"
						onClick={onCheck}
					>
						{checking
							? m.tools_compression_checking_updates()
							: m.tools_compression_check_updates()}
					</Button>
					<Button
						disabled={pendingCount === 0}
						leadingIcon={<Sparkles />}
						loading={spawningPending}
						size="sm"
						variant="outline"
						onClick={onSpawnPending}
					>
						{spawningPending ? m.tools_compression_spawning() : m.tools_compression_spawn_pending()}
					</Button>
				</div>
			}
			title={m.tools_compression_catalog_title()}
		>
			<div className="grid gap-3 border-b border-border py-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.4fr)]">
				<FilterSelect
					id={`${id}-source`}
					label={m.tools_compression_filter_source()}
					value={sourceFilter}
					onChange={setSourceFilter}
				>
					{SOURCE_FILTERS.map((filter) => (
						<EditorialSelectItem key={filter} value={filter}>
							{SOURCE_FILTER_LABEL[filter]()}
						</EditorialSelectItem>
					))}
				</FilterSelect>
				<FilterSelect
					id={`${id}-status`}
					label={m.tools_compression_filter_status()}
					value={statusFilter}
					onChange={setStatusFilter}
				>
					{STATUS_FILTERS.map((filter) => (
						<EditorialSelectItem key={filter} value={filter}>
							{STATUS_FILTER_LABEL[filter]()}
						</EditorialSelectItem>
					))}
				</FilterSelect>
				<div className="flex flex-col gap-1">
					<label className={sectionLabelClass} htmlFor={`${id}-search`}>
						{m.tools_compression_filter_search()}
					</label>
					<input
						className={inputClass}
						id={`${id}-search`}
						placeholder={m.tools_compression_search_placeholder()}
						type="search"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
					/>
				</div>
			</div>
			<p className="border-b border-border py-2 font-mono text-xs text-muted-foreground tabular-nums">
				{m.tools_compression_catalog_count({ shown: filtered.length, total: tools.length })}
			</p>
			{filtered.length === 0 ? (
				<p className="py-6 text-[13px] text-muted-foreground">
					{tools.length === 0
						? m.tools_compression_catalog_empty_all()
						: m.tools_compression_catalog_empty()}
				</p>
			) : (
				<div>
					{filtered.map((tool) => (
						<ToolRow key={`${tool.sourceKind}:${tool.sourceId}:${tool.name}`} tool={tool} />
					))}
				</div>
			)}
		</EditorialGroup>
	);
}
