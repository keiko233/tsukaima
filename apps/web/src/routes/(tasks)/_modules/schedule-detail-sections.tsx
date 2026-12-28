"use client";

import { Link } from "@tanstack/react-router";
import type { ScheduleDetail, ScheduleOccurrence } from "@tsukaima/contracts";
import {
	StatusBadge,
	StatusIcon,
	Table,
	TextLink,
	type KeyValueItem,
	type TableColumn,
} from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { statusFromScheduleOccurrence } from "@/lib/status";
import { m } from "@/paraglide/messages";
import { formatDateTime } from "../../_modules/lib/format";
import {
	formatDurationCompact,
	formatOccurrenceDuration,
	formatRecurrence,
	formatTimeZoneLabel,
	occurrenceTriggerLabel,
	scheduleCatchUpLabel,
	type DayOccurrenceSummary,
} from "./tasks-format";

export function buildScheduleRuleItems(schedule: ScheduleDetail): KeyValueItem[] {
	return [
		{
			id: "recurrence",
			label: m.tasks_recurrence(),
			value: formatRecurrence(schedule.recurrence),
		},
		{
			id: "timezone",
			label: m.tasks_time_zone(),
			value: formatTimeZoneLabel(schedule.timeZone),
		},
		{
			id: "catchUp",
			label: m.tasks_catch_up(),
			value: scheduleCatchUpLabel(schedule.catchUp),
		},
		{
			id: "quiet",
			label: m.tasks_respect_quiet_hours(),
			value: schedule.respectQuietHours
				? m.tasks_v2_schedule_quiet_on()
				: m.tasks_v2_schedule_quiet_off(),
		},
		...(schedule.maxRuns !== null
			? [
					{
						id: "maxRuns",
						label: m.tasks_v2_schedule_rule_max_runs(),
						value: String(schedule.maxRuns),
					},
				]
			: []),
		...(schedule.maxAttempts > 1
			? [
					{
						id: "maxAttempts",
						label: m.tasks_v2_schedule_rule_max_attempts(),
						value: String(schedule.maxAttempts),
					},
				]
			: []),
		...(schedule.graceMs > 0
			? [
					{
						id: "grace",
						label: m.tasks_v2_schedule_rule_grace(),
						value: formatDurationCompact(schedule.graceMs),
					},
				]
			: []),
		...(schedule.flexWindowMs !== null
			? [
					{
						id: "flex",
						label: m.tasks_v2_schedule_rule_flex(),
						value: formatDurationCompact(schedule.flexWindowMs),
					},
				]
			: []),
		...(schedule.cancelIfReplied
			? [
					{
						id: "cancelIfReplied",
						label: m.tasks_v2_schedule_rule_cancel_replied(),
						value: m.tasks_v2_schedule_rule_yes(),
					},
				]
			: []),
	];
}

export function ScheduleLast7Days({ days }: { readonly days: readonly DayOccurrenceSummary[] }) {
	return (
		<div className="space-y-1.5">
			<div className="text-xs font-medium text-muted-foreground">
				{m.tasks_v2_schedule_last_7_days()}
			</div>
			<div className="flex items-center gap-2">
				{days.map((day) => {
					const spec = day.worstStatus ? statusFromScheduleOccurrence(day.worstStatus) : null;
					const cellClass =
						spec?.state === "ok"
							? "bg-success-soft text-success"
							: spec?.state === "bad"
								? "bg-destructive-soft text-destructive"
								: spec?.state === "unknown"
									? "bg-warning-soft text-warning"
									: "bg-sunk text-muted-foreground";
					return (
						<div key={day.dayKey} className="flex flex-col items-center gap-1">
							<span
								className={cn("grid size-8 place-items-center rounded-lg", cellClass)}
								title={
									spec ? (spec.label ?? day.worstStatus ?? "") : m.tasks_v2_occurrence_none()
								}
							>
								{spec ? (
									<StatusIcon state={spec.state} size={14} />
								) : (
									<span className="text-xs">—</span>
								)}
							</span>
							<span className="text-xs text-muted-foreground">{day.label}</span>
						</div>
					);
				})}
			</div>
		</div>
	);
}

export function ScheduleHistoryTable({
	occurrences,
	sessionTo,
	targetSessionId,
}: {
	readonly occurrences: readonly ScheduleOccurrence[];
	readonly sessionTo: "/workspace/$sessionId" | "/chat/$sessionId";
	readonly targetSessionId: string;
}) {
	const columns: TableColumn<ScheduleOccurrence>[] = [
		{
			id: "time",
			header: m.tasks_v2_schedule_col_time(),
			cell: (occ) => (
				<span className="tabular-nums text-ink">{formatDateTime(occ.scheduledFor)}</span>
			),
		},
		{
			id: "result",
			header: m.tasks_v2_schedule_col_result(),
			cell: (occ) => {
				const spec = statusFromScheduleOccurrence(occ.status);
				return <StatusBadge state={spec.state} label={spec.label} />;
			},
		},
		{
			id: "note",
			header: m.tasks_v2_schedule_col_note(),
			cell: (occ) => (
				<div className="flex flex-wrap items-center gap-2">
					<span className={occ.error ? "text-destructive" : "text-muted-foreground"}>
						{occ.error ?? occurrenceTriggerLabel(occ.triggerKind)}
					</span>
					{occ.messageId ? (
						<TextLink render={<Link to={sessionTo} params={{ sessionId: targetSessionId }} />}>
							{m.tasks_v2_schedule_view_message()}
						</TextLink>
					) : null}
				</div>
			),
		},
		{
			id: "duration",
			header: m.tasks_v2_schedule_col_duration(),
			align: "end",
			cell: (occ) => (
				<span className="tabular-nums text-muted-foreground">
					{formatOccurrenceDuration(occ)}
				</span>
			),
		},
	];

	return (
		<section className="space-y-2">
			<h2 className="text-base font-semibold text-ink">{m.tasks_v2_schedule_history()}</h2>
			{occurrences.length === 0 ? (
				<p className="text-sm text-muted-foreground">{m.tasks_occurrence_empty()}</p>
			) : (
				<Table
					label={m.tasks_v2_schedule_history()}
					columns={columns}
					rows={occurrences}
					rowKey={(occ) => occ.id}
				/>
			)}
		</section>
	);
}
