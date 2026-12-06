"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
	type DataHygieneDeterministicInput,
	type DataHygieneDeterministicPassResult,
	type DataHygieneScope,
	type DataHygieneSettings,
	type DataHygieneSettingsPatch,
	type DataHygieneSpawnInput,
	type DataHygieneSpawnOutput,
	type DataHygieneState,
	type ModelCatalogEntry,
} from "@tsukaima/contracts";
import {
	Button,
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
import { AlertTriangle, CheckCircle2, RefreshCw, Save, Sparkles, Wrench } from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import {
	modelOptionLabel,
	modelSelectionKey,
	parseModelSelectionKey,
} from "../../_modules/policy/conversation-policy-fields";

const DEFAULT_HYGIENE_MODEL = "__default_hygiene_model__";

const numberInputClass =
	"h-7 w-28 rounded-sm border border-border bg-paper px-2 text-end text-sm text-ink tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring";
const textareaClass =
	"block w-full resize-y rounded-sm border border-border bg-paper p-3 text-xs leading-5 text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring";

const amountFormatter = new Intl.NumberFormat();
const dateTimeFormatter = new Intl.DateTimeFormat(undefined, {
	dateStyle: "medium",
	timeStyle: "short",
});

function formatAmount(value: number): string {
	return amountFormatter.format(value);
}

function formatDateMs(value: number | null, fallback: string): string {
	return value === null ? fallback : dateTimeFormatter.format(new Date(value));
}

function formatReason(reason: string): string {
	switch (reason) {
		case "memory_candidates":
			return m.hygiene_reason_memory_candidates();
		case "sticker_candidates":
			return m.hygiene_reason_sticker_candidates();
		case "embedding_backlog":
			return m.hygiene_reason_embedding_backlog();
		case "migration_outdated":
			return m.hygiene_reason_migration_outdated();
		default:
			return reason;
	}
}

function hygieneModelKey(model: DataHygieneSettings["model"] | undefined): string {
	return JSON.stringify([model?.providerId ?? null, model?.modelId ?? null]);
}

function HygieneStatusBadge({ healthy }: { healthy: boolean }) {
	return (
		<span
			className={cn(
				"inline-flex items-center gap-1 rounded-sm border px-1.5 py-0.5 text-[10px] leading-4 font-medium tracking-wide uppercase",
				healthy
					? "border-success/40 bg-success/10 text-success"
					: "border-warning/40 bg-warning/10 text-warning",
			)}
		>
			{healthy ? (
				<CheckCircle2 aria-hidden="true" className="size-3" />
			) : (
				<AlertTriangle aria-hidden="true" className="size-3" />
			)}
			{healthy ? m.hygiene_healthy() : m.hygiene_needs_attention()}
		</span>
	);
}

function HygieneSummary({
	health,
	runtime,
}: {
	health: DataHygieneState["health"];
	runtime: DataHygieneState["runtime"];
}) {
	const items: KpiItem[] = [
		{
			id: "memory-candidates",
			label: m.hygiene_stat_memory_candidates(),
			tone:
				health !== null &&
				health.metrics.memoryCandidateCount >= health.thresholds.memoryCandidates
					? "warning"
					: "default",
			value: health === null ? m.hygiene_unknown() : formatAmount(health.metrics.memoryCandidateCount),
		},
		{
			id: "embedding-pending",
			label: m.hygiene_stat_embedding_pending(),
			tone: health?.metrics.embeddingPendingRows === 0 ? "default" : "warning",
			value: health === null ? m.hygiene_unknown() : formatAmount(health.metrics.embeddingPendingRows),
		},
		{
			id: "sticker-candidates",
			label: m.hygiene_stat_sticker_candidates(),
			tone:
				health !== null &&
				health.metrics.stickerCandidateCount >= health.thresholds.stickerCandidates
					? "warning"
					: "default",
			value: health === null ? m.hygiene_unknown() : formatAmount(health.metrics.stickerCandidateCount),
		},
		{
			id: "migration-current",
			label: m.hygiene_stat_migration_current(),
			tone: health?.metrics.migrationCurrent === false ? "warning" : "default",
			value:
				health === null
					? m.hygiene_unknown()
					: health.metrics.migrationCurrent
						? m.hygiene_current()
						: m.hygiene_outdated(),
		},
		{
			id: "consecutive-failures",
			label: m.hygiene_stat_consecutive_failures(),
			tone: runtime.consecutiveFailures === 0 ? "default" : "danger",
			value: formatAmount(runtime.consecutiveFailures),
		},
		{
			id: "zero-progress",
			label: m.hygiene_stat_zero_progress_streak(),
			tone: runtime.zeroProgressStreak === 0 ? "default" : "warning",
			value: formatAmount(runtime.zeroProgressStreak),
		},
		{
			id: "last-checked",
			label: m.hygiene_stat_last_checked(),
			value: formatDateMs(runtime.lastCheckedAtMs, m.hygiene_never()),
		},
		{
			id: "last-completed",
			label: m.hygiene_stat_last_completed(),
			value: formatDateMs(runtime.lastCompletedAtMs, m.hygiene_never()),
		},
		{
			id: "next-run",
			label: m.hygiene_stat_next_run(),
			value: formatDateMs(runtime.scheduleNextRunAtMs, m.hygiene_not_scheduled()),
		},
		{
			id: "cooldown-until",
			label: m.hygiene_stat_cooldown_until(),
			value: formatDateMs(runtime.cooldownUntilMs, m.hygiene_none()),
		},
	];
	return (
		<div className="space-y-3">
			<KpiStrip items={items} />
			{runtime.lastSpawnedSessionId === null ? null : (
				<p className="text-xs text-muted-foreground">
					{m.hygiene_last_spawned()}
					{runtime.lastSpawnedAtMs === null ? null : (
						<span> · {formatDateMs(runtime.lastSpawnedAtMs, m.hygiene_never())}</span>
					)}
					<span> · </span>
					<Link
						className="font-medium text-accent-ink underline-offset-4 hover:underline"
						params={{ sessionId: runtime.lastSpawnedSessionId }}
						to="/workspace/$sessionId"
					>
						{m.hygiene_open_session()}
					</Link>
				</p>
			)}
		</div>
	);
}

function HealthBanner({
	health,
}: {
	health: DataHygieneState["health"];
}) {
	if (health === null) {
		return (
			<div className="border-s-2 border-border bg-muted/40 p-4">
				<div className="flex items-start gap-3">
					<RefreshCw aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
					<div className="min-w-0">
						<h2 className="font-serif text-lg text-ink">{m.hygiene_not_checked_title()}</h2>
						<p className="mt-1 text-sm text-muted-foreground">{m.hygiene_not_checked_body()}</p>
					</div>
				</div>
			</div>
		);
	}
	return (
		<div
			className={cn(
				"border-s-2 p-4",
				health.healthy ? "border-success bg-success/5" : "border-warning bg-warning/10",
			)}
		>
			<div className="flex items-start gap-3">
				{health.healthy ? (
					<CheckCircle2 aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-success" />
				) : (
					<AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
				)}
				<div className="min-w-0">
					<div className="flex flex-wrap items-center gap-2">
						<h2 className="font-serif text-lg text-ink">
							{health.healthy ? m.hygiene_healthy_title() : m.hygiene_needs_attention_title()}
						</h2>
						<HygieneStatusBadge healthy={health.healthy} />
					</div>
					{health.healthy ? (
						<p className="mt-1 text-sm text-muted-foreground">{m.hygiene_healthy_body()}</p>
					) : (
						<div className="mt-1 space-y-1">
							<p className="text-sm text-muted-foreground">{m.hygiene_needs_attention_body()}</p>
							<ul className="list-disc space-y-0.5 ps-5 text-sm text-warning">
								{health.reasons.map((reason) => (
									<li key={reason}>{formatReason(reason)}</li>
								))}
							</ul>
						</div>
					)}
				</div>
			</div>
		</div>
	);
}

function SpawnNotice({ output }: { output: DataHygieneSpawnOutput }) {
	return (
		<span>
			{m.hygiene_spawn_scope({ scope: scopeLabel(output.scope) })}{" "}
			<Link
				className="font-medium text-accent-ink underline underline-offset-2"
				params={{ sessionId: output.sessionId }}
				to="/workspace/$sessionId"
			>
				{m.hygiene_open_session()}
			</Link>
		</span>
	);
}

function scopeLabel(scope: DataHygieneScope): string {
	switch (scope) {
		case "all":
			return m.hygiene_scope_all();
		case "memory":
			return m.hygiene_scope_memory();
		case "sticker":
			return m.hygiene_scope_sticker();
		case "runtime":
			return m.hygiene_scope_runtime();
	}
}

function DeterministicSummary({ result }: { result: DataHygieneDeterministicPassResult }) {
	const keys: (keyof DataHygieneDeterministicPassResult)[] = [
		"expiredStaleMemories",
		"embeddedMemories",
		"missingStickerSemantics",
		"stickerExpiredSendTokensDeleted",
		"runtimeAuditLogsDeleted",
		"runtimePluginTasksDeleted",
		"runtimeScheduleOccurrencesDeleted",
	];
	const total = keys.reduce((sum, key) => sum + result[key], 0);
	return (
		<span>
			{total === 0
				? m.hygiene_deterministic_nothing()
				: m.hygiene_deterministic_summary({
						audit: formatAmount(result.runtimeAuditLogsDeleted),
						embeddings: formatAmount(result.embeddedMemories),
						memories: formatAmount(result.expiredStaleMemories),
						plugins: formatAmount(result.runtimePluginTasksDeleted),
						schedule: formatAmount(result.runtimeScheduleOccurrencesDeleted),
						stickers: formatAmount(result.missingStickerSemantics),
						tokens: formatAmount(result.stickerExpiredSendTokensDeleted),
					})}
		</span>
	);
}

function NumberSetting({
	id,
	label,
	max,
	min,
	onChange,
	value,
}: {
	id: string;
	label: string;
	max: number;
	min: number;
	onChange: (value: number) => void;
	value: number;
}) {
	const valid = Number.isInteger(value) && value >= min && value <= max;
	return (
		<PreferenceRow label={label} htmlFor={id}>
			<div className="flex justify-end">
				<input
					aria-invalid={!valid}
					className={numberInputClass}
					id={id}
					max={max}
					min={min}
					step={1}
					type="number"
					value={value}
					onChange={(event) => onChange(Number(event.target.value))}
				/>
			</div>
			{valid ? null : (
				<span className="basis-full text-xs text-destructive">
					{m.hygiene_validation_range({ min, max, current: value })}
				</span>
			)}
		</PreferenceRow>
	);
}

function SelectSetting<Value extends string>({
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
		<PreferenceRow label={label} htmlFor={id}>
			<EditorialSelect value={value} onValueChange={onChange}>
				<EditorialSelectTrigger className="w-full" id={id}>
					<EditorialSelectValue />
				</EditorialSelectTrigger>
				<EditorialSelectContent>{children}</EditorialSelectContent>
			</EditorialSelect>
		</PreferenceRow>
	);
}

function ToggleSetting({
	checked,
	id,
	label,
	onChange,
}: {
	checked: boolean;
	id: string;
	label: string;
	onChange: (value: boolean) => void;
}) {
	return (
		<PreferenceRow label={label} htmlFor={id}>
			<EditorialSwitch checked={checked} id={id} onCheckedChange={onChange} />
		</PreferenceRow>
	);
}

function HygieneSettingsSection({
	availableModels,
	state,
}: {
	availableModels: readonly ModelCatalogEntry[];
	state: DataHygieneState;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const id = useId();
	const [draft, setDraft] = useState<DataHygieneSettings | null>(null);
	const current = draft ?? state.settings;
	const update = useMutation(
		orpc.admin.hygiene.updateSettings.mutationOptions({
			onError: (error) =>
				toast.error(m.hygiene_settings_save_failed(), {
					description: errorMessage(error),
				}),
			onSuccess: async () => {
				setDraft(null);
				toast.success(m.hygiene_settings_saved());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.hygiene.key() });
			},
		}),
	);
	const updateDraft = (patch: Partial<DataHygieneSettings>) =>
		setDraft({ ...current, ...patch });
	const patch = useMemo((): DataHygieneSettingsPatch => {
		if (draft === null) return {};
		const diff: DataHygieneSettingsPatch = {};
		if (draft.cooldownMinutes !== state.settings.cooldownMinutes) {
			diff.cooldownMinutes = draft.cooldownMinutes;
		}
		if (draft.dryRunDefault !== state.settings.dryRunDefault) {
			diff.dryRunDefault = draft.dryRunDefault;
		}
		if (draft.enabled !== state.settings.enabled) diff.enabled = draft.enabled;
		if (draft.maxItemsPerRun !== state.settings.maxItemsPerRun) {
			diff.maxItemsPerRun = draft.maxItemsPerRun;
		}
		if (draft.memoryStaleThreshold !== state.settings.memoryStaleThreshold) {
			diff.memoryStaleThreshold = draft.memoryStaleThreshold;
		}
		if (draft.preRunSnapshotEnabled !== state.settings.preRunSnapshotEnabled) {
			diff.preRunSnapshotEnabled = draft.preRunSnapshotEnabled;
		}
		if (draft.scheduleEnabled !== state.settings.scheduleEnabled) {
			diff.scheduleEnabled = draft.scheduleEnabled;
		}
		if (draft.scheduleIntervalMinutes !== state.settings.scheduleIntervalMinutes) {
			diff.scheduleIntervalMinutes = draft.scheduleIntervalMinutes;
		}
		if (draft.stickerMissingThreshold !== state.settings.stickerMissingThreshold) {
			diff.stickerMissingThreshold = draft.stickerMissingThreshold;
		}
		if (hygieneModelKey(draft.model) !== hygieneModelKey(state.settings.model)) {
			diff.model = draft.model ?? null;
		}
		return diff;
	}, [draft, state.settings]);
	const changed = Object.keys(patch).length > 0;
	const valid =
		Number.isInteger(current.cooldownMinutes) &&
		current.cooldownMinutes >= 1 &&
		current.cooldownMinutes <= 10_080 &&
		Number.isInteger(current.scheduleIntervalMinutes) &&
		current.scheduleIntervalMinutes >= 5 &&
		current.scheduleIntervalMinutes <= 43_200 &&
		Number.isInteger(current.memoryStaleThreshold) &&
		current.memoryStaleThreshold >= 1 &&
		current.memoryStaleThreshold <= 365 &&
		Number.isInteger(current.stickerMissingThreshold) &&
		current.stickerMissingThreshold >= 1 &&
		current.stickerMissingThreshold <= 100_000 &&
		Number.isInteger(current.maxItemsPerRun) &&
		current.maxItemsPerRun >= 1 &&
		current.maxItemsPerRun <= 1_000;
	const modelValue =
		current.model?.modelId === undefined
			? DEFAULT_HYGIENE_MODEL
			: modelSelectionKey({
					modelId: current.model.modelId,
					providerId: current.model.providerId ?? "",
				});
	const missingModel =
		current.model?.modelId !== undefined &&
		!availableModels.some(
			(model) =>
				model.id === current.model?.modelId && model.providerId === current.model?.providerId,
		);
	return (
		<EditorialGroup
			description={m.hygiene_settings_description()}
			title={m.hygiene_settings_title()}
		>
			<ToggleSetting
				checked={current.enabled}
				id={`${id}-enabled`}
				label={m.hygiene_setting_enabled()}
				onChange={(enabled) => updateDraft({ enabled })}
			/>
			<ToggleSetting
				checked={current.scheduleEnabled}
				id={`${id}-schedule-enabled`}
				label={m.hygiene_setting_schedule_enabled()}
				onChange={(scheduleEnabled) => updateDraft({ scheduleEnabled })}
			/>
			<NumberSetting
				id={`${id}-schedule-interval`}
				label={m.hygiene_setting_schedule_interval()}
				max={43_200}
				min={5}
				value={current.scheduleIntervalMinutes}
				onChange={(scheduleIntervalMinutes) => updateDraft({ scheduleIntervalMinutes })}
			/>
			<NumberSetting
				id={`${id}-cooldown`}
				label={m.hygiene_setting_cooldown()}
				max={10_080}
				min={1}
				value={current.cooldownMinutes}
				onChange={(cooldownMinutes) => updateDraft({ cooldownMinutes })}
			/>
			<NumberSetting
				id={`${id}-memory-stale`}
				label={m.hygiene_setting_memory_stale()}
				max={365}
				min={1}
				value={current.memoryStaleThreshold}
				onChange={(memoryStaleThreshold) => updateDraft({ memoryStaleThreshold })}
			/>
			<NumberSetting
				id={`${id}-sticker-missing`}
				label={m.hygiene_setting_sticker_missing()}
				max={100_000}
				min={1}
				value={current.stickerMissingThreshold}
				onChange={(stickerMissingThreshold) => updateDraft({ stickerMissingThreshold })}
			/>
			<NumberSetting
				id={`${id}-max-items`}
				label={m.hygiene_setting_max_items()}
				max={1_000}
				min={1}
				value={current.maxItemsPerRun}
				onChange={(maxItemsPerRun) => updateDraft({ maxItemsPerRun })}
			/>
			<ToggleSetting
				checked={current.preRunSnapshotEnabled}
				id={`${id}-snapshot`}
				label={m.hygiene_setting_snapshot()}
				onChange={(preRunSnapshotEnabled) => updateDraft({ preRunSnapshotEnabled })}
			/>
			<ToggleSetting
				checked={current.dryRunDefault}
				id={`${id}-dry-run-default`}
				label={m.hygiene_setting_dry_run_default()}
				onChange={(dryRunDefault) => updateDraft({ dryRunDefault })}
			/>
			<SelectSetting
				id={`${id}-model`}
				label={m.hygiene_setting_model()}
				value={modelValue}
				onChange={(value) => {
					if (value === DEFAULT_HYGIENE_MODEL) {
						updateDraft({ model: undefined });
						return;
					}
					const parsed = parseModelSelectionKey(value);
					if (parsed !== undefined) updateDraft({ model: parsed });
				}}
			>
				<EditorialSelectItem value={DEFAULT_HYGIENE_MODEL}>
					{m.hygiene_setting_model_default()}
				</EditorialSelectItem>
				{availableModels.map((model) => (
					<EditorialSelectItem
						key={`${model.providerId}:${model.id}`}
						value={modelSelectionKey({ modelId: model.id, providerId: model.providerId })}
					>
						{modelOptionLabel(model)}
					</EditorialSelectItem>
				))}
				{missingModel && current.model?.modelId !== undefined ? (
					<EditorialSelectItem
						label={`${current.model.modelId} · ${m.hygiene_setting_model_unavailable()}`}
						value={modelValue}
					>
						{current.model.modelId} · {m.hygiene_setting_model_unavailable()}
					</EditorialSelectItem>
				) : null}
			</SelectSetting>
			{availableModels.length === 0 ? (
				<p className="pb-3 text-xs text-muted-foreground">{m.hygiene_model_empty()}</p>
			) : null}
			<div className="flex flex-wrap items-center gap-2 pt-3">
				<Button
					disabled={!changed || !valid || update.isPending}
					leadingIcon={<Save />}
					loading={update.isPending}
					size="sm"
					onClick={() => update.mutate(patch)}
				>
					{m.hygiene_settings_save()}
				</Button>
				{draft === null ? null : (
					<Button
						disabled={update.isPending}
						size="sm"
						variant="ghost"
						onClick={() => setDraft(null)}
					>
						{m.hygiene_settings_discard()}
					</Button>
				)}
				{valid ? null : (
					<p role="alert" className="basis-full text-xs text-destructive">
						{m.hygiene_settings_invalid()}
					</p>
				)}
			</div>
		</EditorialGroup>
	);
}

function HygieneRunsSection({ initialDryRunDefault }: { initialDryRunDefault: boolean }) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const [scope, setScope] = useState<DataHygieneScope>("all");
	const [dryRun, setDryRun] = useState(initialDryRunDefault);
	const [force, setForce] = useState(false);
	const [instructions, setInstructions] = useState("");
	const [lastSpawn, setLastSpawn] = useState<DataHygieneSpawnOutput | null>(null);
	const id = useId();
	const invalidate = async () => {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: orpc.admin.hygiene.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() }),
		]);
	};
	const check = useMutation(
		orpc.admin.hygiene.check.mutationOptions({
			onError: (error) =>
				toast.error(m.hygiene_check_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.hygiene_check_saved());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.hygiene.key() });
			},
		}),
	);
	const deterministic = useMutation(
		orpc.admin.hygiene.runDeterministic.mutationOptions({
			onError: (error) =>
				toast.error(m.hygiene_deterministic_failed(), { description: errorMessage(error) }),
			onSuccess: async (result) => {
				toast.success(m.hygiene_deterministic_saved(), {
					description: <DeterministicSummary result={result} />,
				});
				await queryClient.invalidateQueries({ queryKey: orpc.admin.hygiene.key() });
			},
		}),
	);
	const spawn = useMutation(
		orpc.admin.hygiene.spawn.mutationOptions({
			onError: (error) =>
				toast.error(m.hygiene_spawn_failed(), { description: errorMessage(error) }),
			onSuccess: async (output) => {
				setLastSpawn(output);
				toast.success(output.dryRun ? m.hygiene_spawned_dry_run() : m.hygiene_spawned(), {
					description: <SpawnNotice output={output} />,
				});
				await invalidate();
			},
		}),
	);
	const spawnInput = useMemo((): DataHygieneSpawnInput => {
		const trimmed = instructions.trim();
		return {
			dryRun,
			force,
			scope,
			...(trimmed.length === 0 ? {} : { instructions: trimmed }),
		};
	}, [dryRun, force, instructions, scope]);
	const deterministicInput = useMemo(
		(): DataHygieneDeterministicInput => ({ scope }),
		[scope],
	);
	return (
		<EditorialGroup description={m.hygiene_runs_description()} title={m.hygiene_runs_title()}>
			<SelectSetting
				id={`${id}-scope`}
				label={m.hygiene_scope_label()}
				value={scope}
				onChange={setScope}
			>
				<EditorialSelectItem value="all">{m.hygiene_scope_all()}</EditorialSelectItem>
				<EditorialSelectItem value="memory">{m.hygiene_scope_memory()}</EditorialSelectItem>
				<EditorialSelectItem value="sticker">{m.hygiene_scope_sticker()}</EditorialSelectItem>
				<EditorialSelectItem value="runtime">{m.hygiene_scope_runtime()}</EditorialSelectItem>
			</SelectSetting>
			<ToggleSetting
				checked={dryRun}
				id={`${id}-dry-run`}
				label={m.hygiene_dry_run()}
				onChange={setDryRun}
			/>
			<ToggleSetting
				checked={force}
				id={`${id}-force`}
				label={m.hygiene_force()}
				onChange={setForce}
			/>
			<div className="border-b border-border/70 py-3 last:border-b-0">
				<label className="font-medium" htmlFor={`${id}-instructions`}>
					{m.hygiene_instructions_label()}
				</label>
				<p id={`${id}-instructions-hint`} className="mt-0.5 text-xs text-muted-foreground">
					{m.hygiene_instructions_hint()}
				</p>
				<textarea
					aria-describedby={`${id}-instructions-hint`}
					className={cn(textareaClass, "mt-2 min-h-24")}
					id={`${id}-instructions`}
					maxLength={4_000}
					placeholder={m.hygiene_instructions_placeholder()}
					value={instructions}
					onChange={(event) => setInstructions(event.target.value)}
				/>
				<p className="mt-1 text-end text-[11px] text-muted-foreground tabular-nums">
					{m.hygiene_char_count({ count: instructions.length, max: 4_000 })}
				</p>
			</div>
			<div className="flex flex-wrap gap-2 pt-3">
				<Button
					leadingIcon={<RefreshCw />}
					loading={check.isPending}
					size="sm"
					variant="outline"
					onClick={() => check.mutate()}
				>
					{m.hygiene_check()}
				</Button>
				<Button
					leadingIcon={<Sparkles />}
					loading={deterministic.isPending}
					size="sm"
					variant="secondary"
					onClick={() => deterministic.mutate(deterministicInput)}
				>
					{m.hygiene_deterministic()}
				</Button>
				<Button
					leadingIcon={<Wrench />}
					loading={spawn.isPending}
					size="sm"
					onClick={() => spawn.mutate(spawnInput)}
				>
					{m.hygiene_spawn()}
				</Button>
			</div>
			{lastSpawn === null ? null : (
				<div className="mt-3 border-s-2 border-accent-ink bg-accent-soft/40 p-3 text-xs text-muted-foreground">
					<p className="font-medium text-ink">{m.hygiene_last_spawn_notice()}</p>
					<p className="mt-1">
						{lastSpawn.dryRun ? m.hygiene_dry_run_badge() : m.hygiene_live_run_badge()} ·{" "}
						{scopeLabel(lastSpawn.scope)}
					</p>
					<Link
						className="mt-1 inline-flex font-medium text-accent-ink underline underline-offset-2"
						params={{ sessionId: lastSpawn.sessionId }}
						to="/workspace/$sessionId"
					>
						{m.hygiene_open_session()}
					</Link>
				</div>
			)}
		</EditorialGroup>
	);
}

export function DataHygieneCardView({
	availableModels = [],
	state,
}: {
	availableModels?: readonly ModelCatalogEntry[];
	state: DataHygieneState;
}) {
	return (
		<div className="space-y-6">
			<EditorialGroup description={m.hygiene_description()} title={m.hygiene_title()}>
				<div className="space-y-4">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div>
							<h4 className="font-serif text-lg text-ink">{m.hygiene_status_title()}</h4>
							<p className="text-xs text-muted-foreground">
								{state.health === null
									? m.hygiene_status_unchecked()
									: m.hygiene_status_checked({
											time: formatDateMs(state.health.checkedAtMs, m.hygiene_never()),
										})}
							</p>
						</div>
						{state.health === null ? null : <HygieneStatusBadge healthy={state.health.healthy} />}
					</div>
					<HealthBanner health={state.health} />
					<HygieneSummary health={state.health} runtime={state.runtime} />
				</div>
			</EditorialGroup>
			<HygieneRunsSection initialDryRunDefault={state.settings.dryRunDefault} />
			<HygieneSettingsSection availableModels={availableModels} state={state} />
		</div>
	);
}

export function DataHygieneCard() {
	const state = useQuery(orpc.admin.hygiene.status.queryOptions());
	const settings = useQuery(orpc.admin.settings.get.queryOptions());
	if (state.isPending) {
		return <p className="py-6 text-sm text-muted-foreground">{m.hygiene_loading()}</p>;
	}
	if (state.isError) {
		return (
			<p role="alert" className="text-sm text-destructive">
				{state.error.message}
			</p>
		);
	}
	return (
		<DataHygieneCardView
			availableModels={settings.data?.availableModels ?? []}
			state={state.data}
		/>
	);
}
