"use client";

import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useCallback, useId, useState } from "react";
import type { ToolCompressionAlert, ToolCompressionSettings } from "@tsukaima/contracts";
import {
	Banner,
	KeyValue,
	PreferenceRow,
	SaveBar,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	SettingsGroup,
	Textarea,
	useUnsavedChanges,
} from "@tsukaima/ui";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatDateTime } from "../../_modules/lib/format";
import {
	NumberRow,
	SwitchRow,
	formatAmount,
	formatDateOr,
	useToolInvalidation,
} from "./tool-compression-shared";

export function ToolCompressionBanner({ alert }: { readonly alert: ToolCompressionAlert }) {
	if (alert.staleCount === 0 && alert.uncompressedLongCount === 0) return null;
	return (
		<Banner
			tone="info"
			variant="block"
			title={m.tools_compression_alert_body({
				stale: alert.staleCount,
				uncompressed: alert.uncompressedLongCount,
			})}
		/>
	);
}

export function ToolCompressionFigures({ alert }: { readonly alert: ToolCompressionAlert }) {
	return (
		<SettingsGroup>
			<div className="px-4 py-1">
				<KeyValue
					className="border-t-0"
					items={[
						{
							id: "saved",
							label: m.tools_compression_stat_saved(),
							value: formatAmount(alert.totalSavedTokens),
							mono: true,
						},
						{
							id: "pending",
							label: m.tools_compression_stat_pending(),
							value: formatAmount(alert.pendingToolsCount),
							mono: true,
						},
						{
							id: "stale",
							label: m.tools_compression_stat_stale(),
							value: formatAmount(alert.staleCount),
							mono: true,
						},
						{
							id: "lastChecked",
							label: m.tools_compression_stat_last_checked(),
							value: formatDateOr(alert.lastCheckedAt, m.tools_compression_never()),
						},
						{
							id: "nextRun",
							label: m.tools_compression_stat_next_run(),
							value: formatDateOr(alert.scheduleNextRunAt, m.tools_compression_not_scheduled()),
						},
						{
							id: "hooks",
							label: m.tools_compression_stat_hook_events(),
							value: formatAmount(alert.hookEventsCount),
							mono: true,
						},
					]}
				/>
			</div>
			{alert.lastSpawnedSessionId === null ? null : (
				<div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-2.5 text-xs text-muted-foreground">
					<span>
						{m.tools_compression_last_spawned()}
						{alert.lastSpawnedAt === null ? "" : ` · ${formatDateTime(alert.lastSpawnedAt)}`}
					</span>
					<Link
						className="font-medium text-accent-ink underline-offset-4 hover:underline"
						params={{ sessionId: alert.lastSpawnedSessionId }}
						to="/workspace/$sessionId"
					>
						{m.tools_compression_open_session()}
					</Link>
				</div>
			)}
		</SettingsGroup>
	);
}

export function CompressionSettingsForm({
	settings,
	onDirtyChange,
}: {
	readonly settings: ToolCompressionSettings;
	readonly onDirtyChange?: (dirty: boolean) => void;
}) {
	const toast = useToast();
	const invalidate = useToolInvalidation();
	const { disconnected } = useConnection();
	const [draft, setDraft] = useState<ToolCompressionSettings | null>(null);
	const current = draft ?? settings;
	const id = useId();

	const update = useMutation(
		orpcUpdateSettingsMutationOptions({
			onError: (error) =>
				toast.error(m.tools_compression_settings_save_failed(), {
					description: errorMessage(error),
				}),
			onSuccess: async () => {
				setDraft(null);
				onDirtyChange?.(false);
				toast.success(m.tools_compression_settings_saved());
				await invalidate();
			},
		}),
	);

	const updateDraft = (patch: Partial<ToolCompressionSettings>) => {
		const next = { ...current, ...patch };
		setDraft(next);
		onDirtyChange?.(true);
	};

	const minCharsValid =
		Number.isInteger(current.minDescriptionChars) &&
		current.minDescriptionChars >= 40 &&
		current.minDescriptionChars <= 20_000;
	const intervalValid =
		Number.isInteger(current.scheduleIntervalMinutes) &&
		current.scheduleIntervalMinutes >= 5 &&
		current.scheduleIntervalMinutes <= 43_200;
	const invalid = !minCharsValid || !intervalValid;
	const hint = current.targetPromptHint ?? "";
	const dirtyCount = draft === null ? 0 : 1;

	const handleSave = useCallback(async (): Promise<boolean> => {
		if (invalid) return false;
		try {
			await update.mutateAsync({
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
			return true;
		} catch {
			return false;
		}
	}, [current, hint, invalid, update]);

	const handleDiscard = useCallback(() => {
		setDraft(null);
		onDirtyChange?.(false);
	}, [onDirtyChange]);

	useUnsavedChanges({
		dirty: dirtyCount > 0,
		name: m.tools_compression_settings_title(),
		count: dirtyCount,
		save: handleSave,
		discard: handleDiscard,
	});

	return (
		<div className="flex flex-col gap-6">
			<SettingsGroup title={m.tools_compression_settings_title()}>
				<SwitchRow
					checked={current.enabled}
					label={m.tools_compression_enabled()}
					onChange={(checked) => updateDraft({ enabled: checked })}
				/>
				<PreferenceRow htmlFor={`${id}-scope`} label={m.tools_compression_scope()}>
					<Select value={current.scope} onValueChange={(value) => updateDraft({ scope: value })}>
						<SelectTrigger id={`${id}-scope`} className="w-44">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="mcp">{m.tools_compression_scope_mcp()}</SelectItem>
							<SelectItem value="plugin">{m.tools_compression_scope_plugin()}</SelectItem>
							<SelectItem value="all">{m.tools_compression_scope_all()}</SelectItem>
						</SelectContent>
					</Select>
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
				<PreferenceRow
					hint={m.tools_compression_on_updated_hint()}
					hintId={`${id}-on-updated-hint`}
					htmlFor={`${id}-on-updated`}
					label={m.tools_compression_on_updated()}
				>
					<Select
						value={current.onToolsUpdated}
						onValueChange={(value) => updateDraft({ onToolsUpdated: value })}
					>
						<SelectTrigger
							aria-describedby={`${id}-on-updated-hint`}
							id={`${id}-on-updated`}
							className="w-48"
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="notify_only">{m.tools_compression_hook_notify()}</SelectItem>
							<SelectItem value="auto_compress">{m.tools_compression_hook_auto()}</SelectItem>
						</SelectContent>
					</Select>
				</PreferenceRow>
				<SwitchRow
					checked={current.hookTriggerOnNewTools}
					label={m.tools_compression_hook_new_tools()}
					onChange={(checked) => updateDraft({ hookTriggerOnNewTools: checked })}
				/>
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
				<div className="border-t border-border px-4 py-3">
					<label htmlFor={`${id}-hint`} className="block text-base font-medium text-ink">
						{m.tools_compression_hint_label()}
					</label>
					<Textarea
						id={`${id}-hint`}
						rows={3}
						autoGrow={{ maxRows: 10 }}
						maxLength={2_000}
						placeholder={m.tools_compression_hint_placeholder()}
						aria-describedby={`${id}-hint-help`}
						value={hint}
						onValueChange={(value) => updateDraft({ targetPromptHint: value })}
						className="mt-2"
					/>
					<div className="mt-1 flex justify-between gap-3 text-xs text-muted-foreground">
						<span id={`${id}-hint-help`}>{m.tools_compression_hint_hint()}</span>
						<span className="font-mono tabular-nums">
							{m.tools_compression_char_count({ count: hint.length, max: 2_000 })}
						</span>
					</div>
				</div>
			</SettingsGroup>

			{invalid ? (
				<p role="alert" className="text-sm text-destructive">
					{m.tools_compression_validation_error()}
				</p>
			) : null}

			<SaveBar
				dirtyCount={dirtyCount}
				invalid={invalid || disconnected}
				saveLabel={m.tools_compression_save_settings()}
				saving={update.isPending}
				onSave={() => void handleSave()}
				onDiscard={handleDiscard}
			/>
		</div>
	);
}

import { orpc } from "@/lib/api";

function orpcUpdateSettingsMutationOptions(
	options: Parameters<typeof orpc.admin.tools.updateSettings.mutationOptions>[0],
) {
	return orpc.admin.tools.updateSettings.mutationOptions(options);
}
