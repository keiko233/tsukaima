"use client";

import { cn } from "@tsukaima/ui/lib/utils";
import { AlertTriangle, MonitorSmartphone, RefreshCw } from "lucide-react";
import { m } from "@/paraglide/messages";
import {
	VOICE_ONLY_TARGET_VALUE,
	type RealtimeTargetOptionBadge,
	type RealtimeTargetOptionItem,
	type RealtimeTargetSelectorState,
} from "./use-realtime-device-targets";

function badgeLabel(badge: RealtimeTargetOptionBadge): string {
	switch (badge) {
		case "takeover":
			return m.realtime_copilot_target_badge_takeover();
		case "busy":
			return m.realtime_copilot_target_badge_busy();
		case "unsupported":
			return m.realtime_copilot_target_badge_unsupported();
	}
}

function formatTargetOptionLabel(option: RealtimeTargetOptionItem): string {
	const base = `${option.label} (${option.nodeName} · ${option.resolution.width}×${option.resolution.height})`;
	return option.badge === null ? base : `${base} [${badgeLabel(option.badge)}]`;
}

function hintText(state: RealtimeTargetSelectorState): string | null {
	switch (state.kind) {
		case "plugin_disabled":
			return m.realtime_copilot_target_plugin_disabled();
		case "loading":
			return m.realtime_copilot_target_loading();
		case "rpc_error":
			return m.realtime_copilot_target_load_failed();
		case "empty_targets":
			return state.hasUnsupportedOnlineTargets
				? m.realtime_copilot_target_unsupported_only()
				: m.realtime_copilot_target_empty();
		case "ready_unselected":
			return m.realtime_copilot_target_select_prompt();
		case "locked_active":
			return m.realtime_copilot_target_locked_hint();
		case "idle_target_offline":
			return m.realtime_copilot_target_went_offline();
		case "ready_selected":
		case "active_target_disconnected":
			return null;
	}
}

export interface RealtimeTargetSelectorProps {
	readonly onRefresh: () => void;
	readonly onSelect: (value: string) => void;
	readonly refreshing?: boolean | undefined;
	readonly state: RealtimeTargetSelectorState;
}

export function RealtimeTargetSelector(props: RealtimeTargetSelectorProps) {
	const { onRefresh, onSelect, refreshing = false, state } = props;
	const hint = hintText(state);
	const showPlaceholder =
		state.selectValue === "" || state.kind === "ready_unselected" || state.kind === "rpc_error";
	const showDetachedBoundOption =
		state.effectiveTargetId !== undefined &&
		!state.options.some((item) => item.targetId === state.effectiveTargetId);

	return (
		<div className="space-y-1.5 rounded-lg border border-border/80 bg-muted/20 p-2">
			<div className="flex items-center justify-between gap-2">
				<label
					htmlFor="realtime-copilot-target-select"
					className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-muted-foreground"
				>
					<MonitorSmartphone className="size-3.5 shrink-0" aria-hidden="true" />
					{m.realtime_copilot_target_label()}
				</label>
				<div className="flex items-center gap-1.5">
					{state.activeBadge !== null ? (
						<span className="rounded-full border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
							{badgeLabel(state.activeBadge)}
						</span>
					) : null}
					<button
						type="button"
						aria-label={m.realtime_copilot_target_refresh()}
						title={m.realtime_copilot_target_refresh()}
						disabled={!state.canRefresh || refreshing}
						onClick={onRefresh}
						className={cn(
							"inline-flex size-6 items-center justify-center rounded-md border border-border/80 bg-background text-muted-foreground transition-colors hover:text-foreground",
							(!state.canRefresh || refreshing) && "cursor-not-allowed opacity-50",
						)}
					>
						<RefreshCw className={cn("size-3", refreshing && "animate-spin")} aria-hidden="true" />
					</button>
				</div>
			</div>

			<select
				id="realtime-copilot-target-select"
				aria-label={m.realtime_copilot_target_label()}
				value={state.selectValue}
				disabled={state.selectDisabled}
				onChange={(event) => onSelect(event.target.value)}
				className={cn(
					"h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-primary",
					state.selectDisabled && "cursor-not-allowed opacity-60",
				)}
			>
				{showPlaceholder ? (
					<option value="" disabled>
						{m.realtime_copilot_target_placeholder()}
					</option>
				) : null}
				<option value={VOICE_ONLY_TARGET_VALUE}>{m.realtime_copilot_target_voice_only()}</option>
				{showDetachedBoundOption ? (
					<option value={state.effectiveTargetId}>{state.effectiveTargetId}</option>
				) : null}
				{state.options.map((option) => (
					<option key={option.targetId} value={option.targetId} disabled={!option.eligible}>
						{formatTargetOptionLabel(option)}
					</option>
				))}
			</select>

			{state.kind === "active_target_disconnected" ? (
				<p
					role="alert"
					className="flex items-start gap-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1 text-[11px] leading-4 text-destructive"
				>
					<AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
					<span>{m.realtime_copilot_target_disconnected_live()}</span>
				</p>
			) : hint !== null ? (
				<p
					className={cn(
						"text-[11px] leading-4",
						state.kind === "rpc_error" || state.kind === "idle_target_offline"
							? "text-amber-700 dark:text-amber-300"
							: "text-muted-foreground",
					)}
				>
					{hint}
				</p>
			) : null}
		</div>
	);
}
