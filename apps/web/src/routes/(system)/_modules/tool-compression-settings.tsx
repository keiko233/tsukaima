"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
	TOOL_COMPRESSION_MAX_DESCRIPTION_CHARS,
	type ToolCatalogEntry,
	type ToolCompressionAlert,
	type ToolCompressionSettings,
	type ToolCompressionSpawnOutput,
	type ToolCompressionStatus,
	type ToolSourceKind,
} from "@tsukaima/contracts";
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
	KpiStrip,
	PreferenceRow,
	cn,
	type KpiItem,
} from "@tsukaima/ui";
import { AlertTriangle, RefreshCw, RotateCcw, Save, Sparkles } from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { formatDateTime } from "../../_modules/lib/format";

type SourceFilter = "all" | ToolSourceKind;
type StatusFilter = "all" | "needsCompression" | ToolCompressionStatus;
type BadgeTone = "neutral" | "success" | "warning" | "muted";

const SOURCE_FILTERS: readonly SourceFilter[] = ["all", "mcp", "plugin", "builtin"];
const STATUS_FILTERS: readonly StatusFilter[] = [
	"all",
	"needsCompression",
	"stale",
	"compressed",
	"uncompressed",
	"disabled",
];

const SOURCE_LABEL: Record<ToolSourceKind, () => string> = {
	builtin: m.tools_compression_source_builtin,
	mcp: m.tools_compression_source_mcp,
	plugin: m.tools_compression_source_plugin,
};

const SOURCE_FILTER_LABEL: Record<SourceFilter, () => string> = {
	...SOURCE_LABEL,
	all: m.tools_compression_source_all,
};

const STATUS_LABEL: Record<ToolCompressionStatus, () => string> = {
	compressed: m.tools_compression_status_compressed,
	disabled: m.tools_compression_status_disabled,
	stale: m.tools_compression_status_stale,
	uncompressed: m.tools_compression_status_uncompressed,
};

const STATUS_FILTER_LABEL: Record<StatusFilter, () => string> = {
	...STATUS_LABEL,
	all: m.tools_compression_status_all,
	needsCompression: m.tools_compression_status_needs_compression,
};

const SURFACE_LABEL: Record<ToolCatalogEntry["surface"], () => string> = {
	both: m.tools_compression_surface_both,
	chat: m.tools_compression_surface_chat,
	coding: m.tools_compression_surface_coding,
};

const STATUS_TONE: Record<ToolCompressionStatus, BadgeTone> = {
	compressed: "success",
	disabled: "muted",
	stale: "warning",
	uncompressed: "neutral",
};

const BADGE_TONE_CLASS: Record<BadgeTone, string> = {
	muted: "border-border bg-transparent text-muted-foreground",
	neutral: "border-border bg-muted/50 text-muted-foreground",
	success: "border-success/40 bg-success/10 text-success",
	warning: "border-warning/40 bg-warning/10 text-warning",
};

const inputClass =
	"h-8 w-full rounded-sm border border-border bg-paper px-2.5 text-xs text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring";
const numberInputClass =
	"h-7 w-28 rounded-sm border border-border bg-paper px-2 text-end text-sm text-ink tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring";
const textareaClass =
	"block w-full resize-y rounded-sm border border-border bg-paper p-3 text-xs leading-5 text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring";
const sectionLabelClass =
	"text-[11px] font-medium tracking-[0.14em] text-muted-foreground uppercase";
const filterLabelClass = sectionLabelClass;

const amountFormatter = new Intl.NumberFormat();

function formatAmount(value: number): string {
	return amountFormatter.format(value);
}

function formatDateOr(value: string | null, fallback: string): string {
	return value === null ? fallback : formatDateTime(value);
}

function useToolInvalidation() {
	const queryClient = useQueryClient();
	return async () => {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: orpc.admin.tools.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() }),
		]);
	};
}

function Badge({ children, tone = "neutral" }: { children: ReactNode; tone?: BadgeTone }) {
	return (
		<span
			className={cn(
				"inline-flex items-center rounded-sm border px-1.5 py-0.5 text-[10px] leading-4 font-medium tracking-wide uppercase",
				BADGE_TONE_CLASS[tone],
			)}
		>
			{children}
		</span>
	);
}

function SpawnNotice({ output }: { output: ToolCompressionSpawnOutput }) {
	return (
		<span>
			{m.tools_compression_spawned_count({ count: output.targetTools.length })}{" "}
			<Link
				className="font-medium text-accent-ink underline underline-offset-2"
				params={{ sessionId: output.sessionId }}
				to="/workspace/$sessionId"
			>
				{m.tools_compression_open_session()}
			</Link>
		</span>
	);
}

function AlertBanner({
	alert,
	checking,
	onCheck,
	onSpawn,
	spawning,
}: {
	alert: ToolCompressionAlert;
	checking: boolean;
	onCheck: () => void;
	onSpawn: () => void;
	spawning: boolean;
}) {
	if (alert.staleCount === 0 && alert.uncompressedLongCount === 0) return null;
	return (
		<div className="border-s-2 border-warning bg-warning/10 p-4">
			<div className="flex items-start gap-3">
				<AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
				<div className="min-w-0">
					<h2 className="font-serif text-lg text-ink">{m.tools_compression_alert_title()}</h2>
					<p className="mt-1 text-sm text-muted-foreground">
						{m.tools_compression_alert_body({
							stale: alert.staleCount,
							uncompressed: alert.uncompressedLongCount,
						})}
					</p>
				</div>
			</div>
			<div className="mt-3 flex flex-wrap gap-2 ps-7">
				<Button
					leadingIcon={<RefreshCw />}
					loading={checking}
					size="sm"
					variant="secondary"
					onClick={onCheck}
				>
					{checking ? m.tools_compression_checking_updates() : m.tools_compression_check_updates()}
				</Button>
				<Button leadingIcon={<Sparkles />} loading={spawning} size="sm" onClick={onSpawn}>
					{spawning ? m.tools_compression_spawning() : m.tools_compression_spawn_pending()}
				</Button>
			</div>
		</div>
	);
}

function AlertSummary({ alert }: { alert: ToolCompressionAlert }) {
	const items: KpiItem[] = [
		{
			id: "saved",
			label: m.tools_compression_stat_saved(),
			tone: alert.totalSavedTokens > 0 ? "success" : "default",
			value: formatAmount(alert.totalSavedTokens),
		},
		{
			id: "pending",
			label: m.tools_compression_stat_pending(),
			tone: alert.pendingToolsCount > 0 ? "warning" : "default",
			value: formatAmount(alert.pendingToolsCount),
		},
		{
			id: "stale",
			label: m.tools_compression_stat_stale(),
			tone: alert.staleCount > 0 ? "warning" : "default",
			value: formatAmount(alert.staleCount),
		},
		{
			id: "checked",
			label: m.tools_compression_stat_last_checked(),
			value: formatDateOr(alert.lastCheckedAt, m.tools_compression_never()),
		},
		{
			id: "next-run",
			label: m.tools_compression_stat_next_run(),
			value: formatDateOr(alert.scheduleNextRunAt, m.tools_compression_not_scheduled()),
		},
		{
			id: "hook-events",
			label: m.tools_compression_stat_hook_events(),
			value: formatAmount(alert.hookEventsCount),
		},
	];
	return (
		<div className="space-y-2">
			<KpiStrip items={items} />
			{alert.lastSpawnedSessionId === null ? null : (
				<p className="text-xs text-muted-foreground">
					{m.tools_compression_last_spawned()}
					{alert.lastSpawnedAt === null ? null : (
						<span> · {formatDateTime(alert.lastSpawnedAt)}</span>
					)}
					<span> · </span>
					<Link
						className="font-medium text-accent-ink underline-offset-4 hover:underline"
						params={{ sessionId: alert.lastSpawnedSessionId }}
						to="/workspace/$sessionId"
					>
						{m.tools_compression_open_session()}
					</Link>
				</p>
			)}
		</div>
	);
}

function CompressionSettingsCard({ settings }: { settings: ToolCompressionSettings }) {
	const toast = useToast();
	const invalidate = useToolInvalidation();
	const [draft, setDraft] = useState<ToolCompressionSettings | null>(null);
	const current = draft ?? settings;
	const id = useId();
	const update = useMutation(
		orpc.admin.tools.updateSettings.mutationOptions({
			onError: (error) =>
				toast.error(m.tools_compression_settings_save_failed(), {
					description: errorMessage(error),
				}),
			onSuccess: async () => {
				setDraft(null);
				toast.success(m.tools_compression_settings_saved());
				await invalidate();
			},
		}),
	);
	const updateDraft = (patch: Partial<ToolCompressionSettings>) =>
		setDraft({ ...current, ...patch });
	const minCharsValid =
		Number.isInteger(current.minDescriptionChars) &&
		current.minDescriptionChars >= 40 &&
		current.minDescriptionChars <= 20_000;
	const intervalValid =
		Number.isInteger(current.scheduleIntervalMinutes) &&
		current.scheduleIntervalMinutes >= 5 &&
		current.scheduleIntervalMinutes <= 43_200;
	const canSave = draft !== null && minCharsValid && intervalValid && !update.isPending;
	const hint = current.targetPromptHint ?? "";

	return (
		<EditorialGroup
			description={m.tools_compression_settings_description()}
			title={m.tools_compression_settings_title()}
		>
			<PreferenceRow
				hint={m.tools_compression_enabled_hint()}
				hintId={`${id}-enabled-hint`}
				htmlFor={`${id}-enabled`}
				label={m.tools_compression_enabled()}
			>
				<EditorialSwitch
					aria-describedby={`${id}-enabled-hint`}
					checked={current.enabled}
					id={`${id}-enabled`}
					onCheckedChange={(checked) => updateDraft({ enabled: checked })}
				/>
			</PreferenceRow>
			<PreferenceRow
				hint={m.tools_compression_scope_hint()}
				hintId={`${id}-scope-hint`}
				htmlFor={`${id}-scope`}
				label={m.tools_compression_scope()}
			>
				<EditorialSelect
					value={current.scope}
					onValueChange={(value) => updateDraft({ scope: value })}
				>
					<EditorialSelectTrigger
						aria-describedby={`${id}-scope-hint`}
						className="w-full"
						id={`${id}-scope`}
					>
						<EditorialSelectValue />
					</EditorialSelectTrigger>
					<EditorialSelectContent>
						<EditorialSelectItem value="mcp">{m.tools_compression_scope_mcp()}</EditorialSelectItem>
						<EditorialSelectItem value="plugin">
							{m.tools_compression_scope_plugin()}
						</EditorialSelectItem>
						<EditorialSelectItem value="all">{m.tools_compression_scope_all()}</EditorialSelectItem>
					</EditorialSelectContent>
				</EditorialSelect>
			</PreferenceRow>
			<PreferenceRow
				hint={m.tools_compression_min_chars_hint()}
				hintId={`${id}-min-chars-hint`}
				htmlFor={`${id}-min-chars`}
				label={m.tools_compression_min_chars()}
			>
				<div className="flex justify-end">
					<input
						aria-describedby={`${id}-min-chars-hint`}
						aria-invalid={!minCharsValid}
						className={numberInputClass}
						id={`${id}-min-chars`}
						max={20_000}
						min={40}
						step={1}
						type="number"
						value={current.minDescriptionChars}
						onChange={(event) => updateDraft({ minDescriptionChars: Number(event.target.value) })}
					/>
				</div>
			</PreferenceRow>
			<div className="mt-4 border-t border-border pt-4">
				<h4 className={sectionLabelClass}>{m.tools_compression_hooks_title()}</h4>
				<PreferenceRow
					hint={m.tools_compression_on_updated_hint()}
					hintId={`${id}-on-updated-hint`}
					htmlFor={`${id}-on-updated`}
					label={m.tools_compression_on_updated()}
				>
					<EditorialSelect
						value={current.onToolsUpdated}
						onValueChange={(value) => updateDraft({ onToolsUpdated: value })}
					>
						<EditorialSelectTrigger
							aria-describedby={`${id}-on-updated-hint`}
							className="w-full"
							id={`${id}-on-updated`}
						>
							<EditorialSelectValue />
						</EditorialSelectTrigger>
						<EditorialSelectContent>
							<EditorialSelectItem value="notify_only">
								{m.tools_compression_hook_notify()}
							</EditorialSelectItem>
							<EditorialSelectItem value="auto_compress">
								{m.tools_compression_hook_auto()}
							</EditorialSelectItem>
						</EditorialSelectContent>
					</EditorialSelect>
				</PreferenceRow>
				<PreferenceRow
					hint={m.tools_compression_hook_new_tools_hint()}
					hintId={`${id}-new-tools-hint`}
					htmlFor={`${id}-new-tools`}
					label={m.tools_compression_hook_new_tools()}
				>
					<EditorialSwitch
						aria-describedby={`${id}-new-tools-hint`}
						checked={current.hookTriggerOnNewTools}
						id={`${id}-new-tools`}
						onCheckedChange={(checked) => updateDraft({ hookTriggerOnNewTools: checked })}
					/>
				</PreferenceRow>
			</div>
			<div className="mt-4 border-t border-border pt-4">
				<h4 className={sectionLabelClass}>{m.tools_compression_schedule_title()}</h4>
				<PreferenceRow
					hint={m.tools_compression_schedule_enabled_hint()}
					hintId={`${id}-schedule-enabled-hint`}
					htmlFor={`${id}-schedule-enabled`}
					label={m.tools_compression_schedule_enabled()}
				>
					<EditorialSwitch
						aria-describedby={`${id}-schedule-enabled-hint`}
						checked={current.scheduleEnabled}
						id={`${id}-schedule-enabled`}
						onCheckedChange={(checked) => updateDraft({ scheduleEnabled: checked })}
					/>
				</PreferenceRow>
				<PreferenceRow
					hint={m.tools_compression_schedule_interval_hint()}
					hintId={`${id}-schedule-interval-hint`}
					htmlFor={`${id}-schedule-interval`}
					label={m.tools_compression_schedule_interval()}
				>
					<div className="flex justify-end">
						<input
							aria-describedby={`${id}-schedule-interval-hint`}
							aria-invalid={!intervalValid}
							className={numberInputClass}
							id={`${id}-schedule-interval`}
							max={43_200}
							min={5}
							step={1}
							type="number"
							value={current.scheduleIntervalMinutes}
							onChange={(event) =>
								updateDraft({ scheduleIntervalMinutes: Number(event.target.value) })
							}
						/>
					</div>
				</PreferenceRow>
				<PreferenceRow
					hint={m.tools_compression_schedule_auto_hint()}
					hintId={`${id}-schedule-auto-hint`}
					htmlFor={`${id}-schedule-auto`}
					label={m.tools_compression_schedule_auto()}
				>
					<EditorialSwitch
						aria-describedby={`${id}-schedule-auto-hint`}
						checked={current.scheduleAutoCompress}
						id={`${id}-schedule-auto`}
						onCheckedChange={(checked) => updateDraft({ scheduleAutoCompress: checked })}
					/>
				</PreferenceRow>
			</div>
			<div className="border-b border-border/70 py-3 last:border-b-0">
				<label className="font-medium" htmlFor={`${id}-hint`}>
					{m.tools_compression_hint_label()}
				</label>
				<p id={`${id}-hint-help`} className="mt-0.5 text-xs text-muted-foreground">
					{m.tools_compression_hint_hint()}
				</p>
				<textarea
					aria-describedby={`${id}-hint-help`}
					className={cn(textareaClass, "mt-2 min-h-24")}
					id={`${id}-hint`}
					maxLength={2_000}
					placeholder={m.tools_compression_hint_placeholder()}
					value={hint}
					onChange={(event) => updateDraft({ targetPromptHint: event.target.value })}
				/>
				<div className="mt-1 text-end text-[11px] text-muted-foreground tabular-nums">
					{m.tools_compression_char_count({ count: hint.length, max: 2_000 })}
				</div>
			</div>
			<div className="flex flex-wrap items-center gap-2 pt-3">
				<Button
					disabled={!canSave}
					leadingIcon={<Save />}
					loading={update.isPending}
					size="sm"
					onClick={() => {
						update.mutate({
							enabled: current.enabled,
							hookTriggerOnNewTools: current.hookTriggerOnNewTools,
							minDescriptionChars: current.minDescriptionChars,
							onToolsUpdated: current.onToolsUpdated,
							scheduleAutoCompress: current.scheduleAutoCompress,
							scheduleEnabled: current.scheduleEnabled,
							scheduleIntervalMinutes: current.scheduleIntervalMinutes,
							scope: current.scope,
							targetPromptHint: hint.trim().length === 0 ? null : hint.trim(),
						});
					}}
				>
					{m.tools_compression_save_settings()}
				</Button>
				{draft === null ? null : (
					<Button
						disabled={update.isPending}
						size="sm"
						variant="ghost"
						onClick={() => setDraft(null)}
					>
						{m.tools_compression_discard_changes()}
					</Button>
				)}
				{minCharsValid && intervalValid ? null : (
					<p role="alert" className="basis-full text-xs text-destructive">
						{m.tools_compression_validation_error()}
					</p>
				)}
			</div>
		</EditorialGroup>
	);
}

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
		<div className="space-y-1">
			<label className={filterLabelClass} htmlFor={id}>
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
		<Disclosure className="border-b border-border/70 last:border-b-0">
			<DisclosureTrigger>
				<span className="flex min-w-0 flex-col gap-1.5">
					<span className="flex min-w-0 flex-wrap items-center gap-2">
						<span className="truncate font-medium text-ink">{tool.name}</span>
						<Badge>{SOURCE_LABEL[tool.sourceKind]()}</Badge>
						<span className="truncate text-xs text-muted-foreground">{tool.sourceLabel}</span>
						<Badge tone={STATUS_TONE[tool.status]}>{STATUS_LABEL[tool.status]()}</Badge>
						{tool.deferred ? <Badge tone="muted">{m.tools_compression_deferred()}</Badge> : null}
						<Badge tone="muted">{SURFACE_LABEL[tool.surface]()}</Badge>
					</span>
					<span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
						<span>
							{formatAmount(tool.originalTokens)} → {formatAmount(tool.effectiveTokens)}
						</span>
						{tool.savedTokens > 0 ? (
							<span className="text-success">
								{m.tools_compression_tokens_saved({ count: formatAmount(tool.savedTokens) })}
							</span>
						) : null}
					</span>
				</span>
			</DisclosureTrigger>
			<DisclosurePanel>
				<div className="space-y-4">
					<div className="space-y-2">
						<div className="flex flex-wrap items-baseline justify-between gap-2">
							<h4 className={sectionLabelClass}>{m.tools_compression_original_description()}</h4>
							<span className="text-[11px] text-muted-foreground tabular-nums">
								{m.tools_compression_original_size({
									chars: formatAmount(tool.originalChars),
									tokens: formatAmount(tool.originalTokens),
								})}
							</span>
						</div>
						<pre className="max-h-52 overflow-auto rounded-sm border border-border/70 bg-muted/30 p-3 font-mono text-[11px] leading-5 break-words whitespace-pre-wrap text-muted-foreground">
							{tool.originalDescription}
						</pre>
						<h4 className={sectionLabelClass}>{m.tools_compression_parameters()}</h4>
						{tool.parametersSummary === undefined ? (
							<p className="text-[11px] text-muted-foreground">
								{m.tools_compression_no_parameters()}
							</p>
						) : (
							<pre className="max-h-40 overflow-auto rounded-sm border border-border/70 bg-muted/30 p-3 font-mono text-[11px] leading-5 break-words whitespace-pre-wrap text-muted-foreground">
								{tool.parametersSummary}
							</pre>
						)}
					</div>
					<div className="space-y-2">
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
							<span className="text-[11px] text-muted-foreground tabular-nums">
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
							<p className="text-[11px] text-muted-foreground">
								{m.tools_compression_no_override()}
							</p>
						) : null}
						<label className="flex items-center gap-2 text-xs text-ink">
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
					<div className="flex flex-wrap items-center gap-2 border-t border-border/70 pt-3">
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
							variant="secondary"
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

function ToolCatalog({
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
						variant="secondary"
						onClick={onSpawnPending}
					>
						{spawningPending ? m.tools_compression_spawning() : m.tools_compression_spawn_pending()}
					</Button>
				</div>
			}
			description={m.tools_compression_catalog_description()}
			title={m.tools_compression_catalog_title()}
		>
			<div className="grid gap-3 border-b border-border/70 pb-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.4fr)]">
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
				<div className="space-y-1">
					<label className={filterLabelClass} htmlFor={`${id}-search`}>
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
			<p className="border-b border-border/70 py-2 text-[11px] text-muted-foreground tabular-nums">
				{m.tools_compression_catalog_count({ shown: filtered.length, total: tools.length })}
			</p>
			{filtered.length === 0 ? (
				<p className="py-6 text-sm text-muted-foreground">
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

export function ToolCompressionSettings() {
	const toast = useToast();
	const invalidate = useToolInvalidation();
	const state = useQuery(orpc.admin.tools.list.queryOptions());
	const check = useMutation(
		orpc.admin.tools.checkUpdates.mutationOptions({
			onError: (error) =>
				toast.error(m.tools_compression_check_failed(), {
					description: errorMessage(error),
				}),
			onSuccess: async () => {
				toast.success(m.tools_compression_check_complete());
				await invalidate();
			},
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

	if (state.isPending) {
		return <p className="py-6 text-sm text-muted-foreground">{m.tools_compression_loading()}</p>;
	}
	if (state.isError) {
		return (
			<p role="alert" className="text-sm text-destructive">
				{state.error.message}
			</p>
		);
	}

	const { alert, settings, tools } = state.data;
	return (
		<div className="space-y-6">
			<AlertBanner
				alert={alert}
				checking={check.isPending}
				onCheck={() => check.mutate()}
				onSpawn={() => spawn.mutate({ onlyPending: true })}
				spawning={spawn.isPending}
			/>
			<AlertSummary alert={alert} />
			<CompressionSettingsCard settings={settings} />
			<ToolCatalog
				checking={check.isPending}
				onCheck={() => check.mutate()}
				onSpawnPending={() => spawn.mutate({ onlyPending: true })}
				pendingCount={alert.pendingToolsCount}
				spawningPending={spawn.isPending}
				tools={tools}
			/>
		</div>
	);
}
