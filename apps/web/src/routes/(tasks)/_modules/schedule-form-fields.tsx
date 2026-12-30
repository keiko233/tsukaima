"use client";

import type { ScheduleCatchUp } from "@tsukaima/contracts";
import {
	Chip,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	Field,
	Input,
	NumberInput,
	SegmentedControl,
	Select,
	SelectContent,
	SelectItem,
	SelectList,
	SelectTrigger,
	SelectValue,
	Switch,
} from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { formatDateTime, joinList } from "../../_modules/lib/format";
import type { ScheduleDraft, WhenKind } from "./schedule-form-helpers";
import { formatTimeZoneLabel, scheduleCatchUpLabel, weekdayShortLabel } from "./tasks-format";

export function ScheduleRecurrenceFields({
	draft,
	patch,
	intervalInvalid,
	weeklyInvalid,
	hasRecurrence,
	previewRuns,
	previewError,
}: {
	readonly draft: ScheduleDraft;
	readonly patch: (next: Partial<ScheduleDraft>) => void;
	readonly intervalInvalid: boolean;
	readonly weeklyInvalid: boolean;
	readonly hasRecurrence: boolean;
	readonly previewRuns: readonly string[];
	readonly previewError: string | null;
}) {
	return (
		<>
			<Field label={m.tasks_v2_form_when()}>
				<SegmentedControl<WhenKind>
					fullWidth
					size="sm"
					aria-label={m.tasks_v2_form_when()}
					value={draft.whenKind}
					onValueChange={(whenKind) => patch({ whenKind })}
					options={[
						{ value: "once", label: m.tasks_v2_form_when_once() },
						{ value: "interval", label: m.tasks_v2_form_when_interval() },
						{ value: "daily", label: m.tasks_v2_form_when_daily() },
						{ value: "weekly", label: m.tasks_v2_form_when_weekly() },
					]}
				/>
			</Field>

			{draft.whenKind === "once" ? (
				<div className="grid grid-cols-2 gap-3">
					<Field label={m.tasks_v2_form_date()}>
						<Input
							type="date"
							value={draft.onceDate}
							onValueChange={(onceDate) => patch({ onceDate })}
						/>
					</Field>
					<Field label={m.tasks_v2_form_time()}>
						<Input
							type="time"
							value={draft.onceTime}
							onValueChange={(onceTime) => patch({ onceTime })}
						/>
					</Field>
				</div>
			) : draft.whenKind === "interval" ? (
				<div className="grid grid-cols-2 gap-3">
					<Field
						label={m.tasks_v2_form_every_minutes()}
						{...(intervalInvalid ? { error: m.tasks_v2_form_every_range() } : {})}
					>
						<NumberInput
							min={1}
							step={1}
							unit={m.tasks_v2_form_unit_minutes()}
							value={draft.everyMinutes}
							invalid={intervalInvalid}
							onValueChange={(everyMinutes) => patch({ everyMinutes })}
						/>
					</Field>
					<Field label={m.tasks_v2_form_until()}>
						<Input
							type="date"
							value={draft.untilDate}
							onValueChange={(untilDate) => patch({ untilDate })}
						/>
					</Field>
				</div>
			) : (
				<div className="space-y-3">
					{draft.whenKind === "weekly" ? (
						<div className="space-y-1.5">
							<span className="block text-sm font-medium text-ink">
								{m.tasks_weekdays()}
							</span>
							<div role="group" aria-label={m.tasks_weekdays()} className="flex flex-wrap gap-1.5 touch:gap-2">
								{[1, 2, 3, 4, 5, 6, 0].map((day) => {
									const selected = draft.daysOfWeek.includes(day);
									return (
										<Chip
											key={day}
											selected={selected}
											onSelectedChange={(next) => {
												const set = new Set(draft.daysOfWeek);
												if (next) set.add(day);
												else set.delete(day);
												patch({ daysOfWeek: [...set].toSorted((a, b) => a - b) });
											}}
										>
											{weekdayShortLabel(day)}
										</Chip>
									);
								})}
							</div>
							{weeklyInvalid ? (
								<p className="text-xs text-destructive">
									{m.tasks_v2_form_weekdays_required()}
								</p>
							) : null}
						</div>
					) : null}
					<div className="grid grid-cols-2 gap-3">
						<Field label={m.tasks_v2_form_start_date()}>
							<Input
								type="date"
								value={draft.startDate}
								onValueChange={(startDate) => patch({ startDate })}
							/>
						</Field>
						<Field label={m.tasks_v2_form_time()}>
							<Input
								type="time"
								value={draft.localTime}
								onValueChange={(localTime) => patch({ localTime })}
							/>
						</Field>
					</div>
				</div>
			)}

			<div className="rounded-lg border border-border bg-sunk px-3 py-2.5">
				<p className="text-xs text-ink-soft">
					{!hasRecurrence
						? m.tasks_v2_form_invalid_time()
						: previewRuns.length > 0
							? m.tasks_v2_form_preview_prefix({
									runs: joinList(previewRuns.map((run) => formatDateTime(run))),
								})
							: m.tasks_v2_form_preview_empty()}
				</p>
				{previewError ? (
					<p role="alert" className="mt-1 text-xs text-destructive">
						{m.tasks_v2_form_preview_error({ reason: previewError })}
					</p>
				) : null}
			</div>
		</>
	);
}

export function ScheduleAdvancedDisclosure({
	draft,
	patch,
	timeZones,
}: {
	readonly draft: ScheduleDraft;
	readonly patch: (next: Partial<ScheduleDraft>) => void;
	readonly timeZones: readonly string[];
}) {
	const quietSummary = draft.respectQuietHours
		? m.tasks_v2_schedule_quiet_on()
		: m.tasks_v2_schedule_quiet_off();
	return (
		<Disclosure>
			<DisclosureTrigger className="flex w-full items-start justify-between gap-2 rounded-md py-1 text-start text-sm font-medium text-ink-soft hover:text-ink">
				<span className="flex min-w-0 flex-col gap-0.5">
					<span>{m.tasks_v2_form_advanced()}</span>
					<span className="text-xs font-normal text-muted-foreground">
						{joinList([scheduleCatchUpLabel(draft.catchUp), quietSummary])}
					</span>
				</span>
			</DisclosureTrigger>
			<DisclosurePanel className="mt-3 space-y-3">
				<Field label={m.tasks_catch_up()}>
					<Select
						value={draft.catchUp}
						onValueChange={(value) => patch({ catchUp: value as ScheduleCatchUp })}
					>
						<SelectTrigger>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="skip" label={m.tasks_catch_up_skip()}>
								{m.tasks_catch_up_skip()}
							</SelectItem>
							<SelectItem value="latest" label={m.tasks_catch_up_latest()}>
								{m.tasks_catch_up_latest()}
							</SelectItem>
							<SelectItem value="all" label={m.tasks_catch_up_all()}>
								{m.tasks_catch_up_all()}
							</SelectItem>
						</SelectContent>
					</Select>
				</Field>
				<Switch
					checked={draft.respectQuietHours}
					label={m.tasks_respect_quiet_hours()}
					onCheckedChange={(respectQuietHours) => patch({ respectQuietHours })}
				/>
				<Field label={m.tasks_time_zone()}>
					<Select value={draft.timeZone} onValueChange={(timeZone) => patch({ timeZone })}>
						<SelectTrigger>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectList>
								{timeZones.map((zone) => {
									const label = formatTimeZoneLabel(zone);
									return (
										<SelectItem key={zone} value={zone} label={label}>
											{label}
										</SelectItem>
									);
								})}
							</SelectList>
						</SelectContent>
					</Select>
				</Field>
			</DisclosurePanel>
		</Disclosure>
	);
}
