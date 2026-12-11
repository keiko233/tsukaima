"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ToolCompressionAlert, ToolCompressionSettings } from "@tsukaima/contracts";
import {
	Button,
	EditorialGroup,
	EditorialSelect,
	EditorialSelectContent,
	EditorialSelectItem,
	EditorialSelectTrigger,
	EditorialSelectValue,
	PreferenceRow,
	cn,
} from "@tsukaima/ui";
import { AlertTriangle, RefreshCw, Save, Sparkles } from "lucide-react";
import { useId, useState } from "react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { formatDateTime } from "../../_modules/lib/format";
import { ToolCatalog } from "./tool-catalog";
import {
	NumberRow,
	SpawnNotice,
	SwitchRow,
	formatAmount,
	formatDateOr,
	textareaClass,
	useToolInvalidation,
} from "./tool-compression-shared";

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
		<div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border px-4 py-3">
			<p className="flex min-w-0 items-start gap-2 text-[13px] text-amber">
				<AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
				<span>
					{m.tools_compression_alert_body({
						stale: alert.staleCount,
						uncompressed: alert.uncompressedLongCount,
					})}
				</span>
			</p>
			<div className="flex flex-wrap gap-2">
				<Button
					leadingIcon={<RefreshCw />}
					loading={checking}
					size="sm"
					variant="outline"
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

function Stat({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
	return (
		<span className="text-muted-foreground">
			{label} <span className={cn("font-mono tabular-nums", warn ? "text-amber" : "text-ink")}>{value}</span>
		</span>
	);
}

function AlertSummary({ alert }: { alert: ToolCompressionAlert }) {
	return (
		<div className="space-y-1.5 text-xs">
			<div className="flex flex-wrap gap-x-4 gap-y-1">
				<Stat label={m.tools_compression_stat_saved()} value={formatAmount(alert.totalSavedTokens)} />
				<Stat
					label={m.tools_compression_stat_pending()}
					value={formatAmount(alert.pendingToolsCount)}
					warn={alert.pendingToolsCount > 0}
				/>
				<Stat
					label={m.tools_compression_stat_stale()}
					value={formatAmount(alert.staleCount)}
					warn={alert.staleCount > 0}
				/>
				<Stat
					label={m.tools_compression_stat_last_checked()}
					value={formatDateOr(alert.lastCheckedAt, m.tools_compression_never())}
				/>
				<Stat
					label={m.tools_compression_stat_next_run()}
					value={formatDateOr(alert.scheduleNextRunAt, m.tools_compression_not_scheduled())}
				/>
				<Stat
					label={m.tools_compression_stat_hook_events()}
					value={formatAmount(alert.hookEventsCount)}
				/>
			</div>
			{alert.lastSpawnedSessionId === null ? null : (
				<p className="text-muted-foreground">
					{m.tools_compression_last_spawned()}
					{alert.lastSpawnedAt === null ? null : (
						<span> · {formatDateTime(alert.lastSpawnedAt)}</span>
					)}
					<span> · </span>
					<Link
						className="text-accent-ink underline-offset-4 hover:underline"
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
		<div className="space-y-7">
			<EditorialGroup framed title={m.tools_compression_settings_title()}>
				<SwitchRow
					checked={current.enabled}
					label={m.tools_compression_enabled()}
					onChange={(checked) => updateDraft({ enabled: checked })}
				/>
				<PreferenceRow htmlFor={`${id}-scope`} label={m.tools_compression_scope()}>
					<EditorialSelect
						value={current.scope}
						onValueChange={(value) => updateDraft({ scope: value })}
					>
						<EditorialSelectTrigger className="w-full" id={`${id}-scope`}>
							<EditorialSelectValue />
						</EditorialSelectTrigger>
						<EditorialSelectContent>
							<EditorialSelectItem value="mcp">
								{m.tools_compression_scope_mcp()}
							</EditorialSelectItem>
							<EditorialSelectItem value="plugin">
								{m.tools_compression_scope_plugin()}
							</EditorialSelectItem>
							<EditorialSelectItem value="all">
								{m.tools_compression_scope_all()}
							</EditorialSelectItem>
						</EditorialSelectContent>
					</EditorialSelect>
				</PreferenceRow>
				<NumberRow
					hint={m.tools_compression_min_chars_hint()}
					label={m.tools_compression_min_chars()}
					max={20_000}
					min={40}
					valid={minCharsValid}
					value={current.minDescriptionChars}
					onChange={(value) => updateDraft({ minDescriptionChars: value })}
				/>
			</EditorialGroup>
			<EditorialGroup framed title={m.tools_compression_hooks_title()}>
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
				<SwitchRow
					checked={current.hookTriggerOnNewTools}
					label={m.tools_compression_hook_new_tools()}
					onChange={(checked) => updateDraft({ hookTriggerOnNewTools: checked })}
				/>
			</EditorialGroup>
			<EditorialGroup framed title={m.tools_compression_schedule_title()}>
				<SwitchRow
					checked={current.scheduleEnabled}
					label={m.tools_compression_schedule_enabled()}
					onChange={(checked) => updateDraft({ scheduleEnabled: checked })}
				/>
				<NumberRow
					hint={m.tools_compression_schedule_interval_hint()}
					label={m.tools_compression_schedule_interval()}
					max={43_200}
					min={5}
					valid={intervalValid}
					value={current.scheduleIntervalMinutes}
					onChange={(value) => updateDraft({ scheduleIntervalMinutes: value })}
				/>
				<SwitchRow
					checked={current.scheduleAutoCompress}
					hint={m.tools_compression_schedule_auto_hint()}
					label={m.tools_compression_schedule_auto()}
					onChange={(checked) => updateDraft({ scheduleAutoCompress: checked })}
				/>
			</EditorialGroup>
			<EditorialGroup framed title={m.tools_compression_hint_label()}>
				<div className="px-4 py-3">
					<textarea
						aria-label={m.tools_compression_hint_label()}
						aria-describedby={`${id}-hint-help`}
						className={cn(textareaClass, "min-h-24")}
						id={`${id}-hint`}
						maxLength={2_000}
						placeholder={m.tools_compression_hint_placeholder()}
						value={hint}
						onChange={(event) => updateDraft({ targetPromptHint: event.target.value })}
					/>
					<div className="mt-1 flex justify-between gap-3 text-xs text-muted-foreground">
						<span id={`${id}-hint-help`}>{m.tools_compression_hint_hint()}</span>
						<span className="font-mono tabular-nums">
							{m.tools_compression_char_count({ count: hint.length, max: 2_000 })}
						</span>
					</div>
				</div>
			</EditorialGroup>
			<div className="flex flex-wrap items-center gap-2">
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
					<p role="alert" className="basis-full text-xs text-terra">
						{m.tools_compression_validation_error()}
					</p>
				)}
			</div>
		</div>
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
		return <p className="py-6 text-[13px] text-muted-foreground">{m.tools_compression_loading()}</p>;
	}
	if (state.isError) {
		return (
			<p role="alert" className="text-[13px] text-terra">
				{state.error.message}
			</p>
		);
	}

	const { alert, settings, tools } = state.data;
	return (
		<div className="space-y-7">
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
