"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type {
	ScheduleActionKind,
	ScheduleCatchUp,
	ScheduleDetail,
} from "@tsukaima/contracts";
import {
	Button,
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
	SelectEmpty,
	SelectItem,
	SelectList,
	SelectSearch,
	SelectTrigger,
	SelectValue,
	Switch,
	Textarea,
	isSaveShortcut,
	useUnsavedChanges,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatDateTime } from "../../_modules/lib/format";
import {
	COMMON_TIME_ZONES,
	buildInitialScheduleDraft,
	buildScheduleRecurrence,
	scheduleDraftEqual,
	type ScheduleDraft,
	type WhenKind,
} from "./schedule-form-helpers";
import { scheduleCatchUpLabel, weekdayShortLabel } from "./tasks-format";

export function ScheduleFormPanel({
	mode,
	source,
	initialSessionId,
	onCancel,
	onSaved,
	onRequestRunNow,
}: {
	readonly mode: "create" | "edit";
	readonly source?: ScheduleDetail;
	readonly initialSessionId?: string;
	readonly onCancel: () => void;
	readonly onSaved: (schedule: ScheduleDetail) => void;
	readonly onRequestRunNow?: (schedule: ScheduleDetail) => void;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();

	const initialDraft = useMemo(
		() => buildInitialScheduleDraft(source, initialSessionId),
		[initialSessionId, source],
	);
	const [draft, setDraft] = useState<ScheduleDraft>(initialDraft);
	const [sessionSearch, setSessionSearch] = useState("");
	const savedRef = useRef(false);

	useEffect(() => {
		savedRef.current = false;
		setDraft(initialDraft);
	}, [initialDraft]);

	const dirty = !savedRef.current && !scheduleDraftEqual(draft, initialDraft);
	const patch = (next: Partial<ScheduleDraft>) =>
		setDraft((current) => ({ ...current, ...next }));

	const sessionsQuery = useQuery(
		orpc.admin.sessions.search.queryOptions({
			input: { limit: 50, query: sessionSearch },
		}),
	);
	const sessionList = useMemo(() => {
		const list = sessionsQuery.data ?? [];
		if (
			draft.targetSessionId.length === 0 ||
			list.some((s) => s.id === draft.targetSessionId)
		) {
			return list;
		}
		if (source && source.targetSessionId === draft.targetSessionId) {
			return [
				{
					id: source.targetSessionId,
					title: source.targetSessionTitle,
					kind: "webui" as const,
				},
				...list,
			];
		}
		return list;
	}, [draft.targetSessionId, sessionsQuery.data, source]);

	const timeZones = useMemo(() => {
		const set = new Set<string>(COMMON_TIME_ZONES);
		const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
		if (local) set.add(local);
		if (draft.timeZone) set.add(draft.timeZone);
		return [...set];
	}, [draft.timeZone]);

	const recurrence = useMemo(() => buildScheduleRecurrence(draft), [draft]);
	const previewQuery = useQuery({
		...orpc.admin.schedules.preview.queryOptions({
			input: {
				count: 3,
				recurrence: recurrence ?? { kind: "once", at: new Date().toISOString() },
				timeZone: draft.timeZone.trim() || "UTC",
			},
		}),
		enabled: recurrence !== null && draft.timeZone.trim().length > 0,
	});

	const intervalInvalid =
		draft.whenKind === "interval" && (!Number.isFinite(draft.everyMinutes) || draft.everyMinutes < 1);
	const weeklyInvalid = draft.whenKind === "weekly" && draft.daysOfWeek.length === 0;
	const recurrenceInvalid = recurrence === null || previewQuery.isError;
	const titleEmpty = draft.title.trim().length === 0;
	const promptEmpty = draft.prompt.trim().length === 0;
	const targetEmpty = draft.targetSessionId.length === 0;

	const invalid =
		titleEmpty ||
		promptEmpty ||
		targetEmpty ||
		intervalInvalid ||
		weeklyInvalid ||
		recurrenceInvalid;

	const createMutation = useMutation(
		orpc.admin.schedules.create.mutationOptions({
			onError: (error) =>
				toast.error(m.tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async (created) => {
				flushSync(() => {
					savedRef.current = true;
					setDraft(initialDraft);
				});
				await queryClient.invalidateQueries({ queryKey: orpc.admin.schedules.key() });
				toast.show({
					status: "success",
					title: m.tasks_created(),
					...(onRequestRunNow
						? {
								action: {
									label: m.tasks_v2_form_created_run_action(),
									onSelect: () => onRequestRunNow(created),
								},
							}
						: {}),
				});
				onSaved(created);
			},
		}),
	);

	const updateMutation = useMutation(
		orpc.admin.schedules.update.mutationOptions({
			onError: (error) =>
				toast.error(m.tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async (updated) => {
				flushSync(() => {
					savedRef.current = true;
					setDraft(initialDraft);
				});
				await queryClient.invalidateQueries({ queryKey: orpc.admin.schedules.key() });
				toast.success(m.tasks_updated());
				onSaved(updated);
			},
		}),
	);

	const pending = createMutation.isPending || updateMutation.isPending;

	const submit = async (): Promise<boolean> => {
		if (disconnected || pending || invalid || recurrence === null) return false;
		try {
			if (mode === "edit" && source) {
				await updateMutation.mutateAsync({
					scheduleId: source.id,
					title: draft.title.trim(),
					prompt: draft.prompt.trim(),
					recurrence,
					catchUp: draft.catchUp,
					respectQuietHours: draft.respectQuietHours,
					timeZone: draft.timeZone.trim(),
				});
			} else {
				await createMutation.mutateAsync({
					title: draft.title.trim(),
					prompt: draft.prompt.trim(),
					targetSessionId: draft.targetSessionId,
					actionKind: draft.actionKind,
					recurrence,
					catchUp: draft.catchUp,
					respectQuietHours: draft.respectQuietHours,
					timeZone: draft.timeZone.trim(),
				});
			}
			return true;
		} catch {
			return false;
		}
	};

	useUnsavedChanges({
		dirty,
		name: mode === "edit" ? m.tasks_v2_form_title_edit() : m.tasks_v2_form_title_new(),
		count: dirty ? 1 : 0,
		save: submit,
		discard: () => setDraft(initialDraft),
	});

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (!isSaveShortcut(event)) return;
			event.preventDefault();
			void submit();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	});

	const previewRuns = previewQuery.data?.nextRuns ?? [];
	const quietSummary = draft.respectQuietHours
		? m.tasks_v2_schedule_quiet_on()
		: m.tasks_v2_schedule_quiet_off();

	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				void submit();
			}}
			className="flex h-full min-h-0 flex-col"
		>
			<div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
				<Field label={m.tasks_v2_form_name()} required>
					<Input
						value={draft.title}
						maxLength={200}
						placeholder={m.tasks_v2_form_name_placeholder()}
						onValueChange={(title) => patch({ title })}
					/>
				</Field>

				<Field label={m.tasks_v2_form_prompt()} required>
					<Textarea
						rows={4}
						maxLength={10_000}
						value={draft.prompt}
						placeholder={m.tasks_v2_form_prompt_placeholder()}
						onValueChange={(prompt) => patch({ prompt })}
					/>
				</Field>

				<Field
					label={m.tasks_v2_form_target()}
					required={mode === "create"}
					{...(mode === "edit" ? { hint: m.tasks_v2_form_target_fixed() } : {})}
				>
					<Select
						value={draft.targetSessionId || null}
						disabled={mode === "edit"}
						onValueChange={(value) => patch({ targetSessionId: value })}
					>
						<SelectTrigger placeholder={m.tasks_v2_form_target_placeholder()}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectSearch
								value={sessionSearch}
								onChange={(event) => setSessionSearch(event.target.value)}
								placeholder={m.tasks_target_placeholder()}
							/>
							<SelectList>
								{sessionList.length === 0 ? (
									<SelectEmpty>{m.tasks_no_targets()}</SelectEmpty>
								) : (
									sessionList.map((session) => (
										<SelectItem
											key={session.id}
											value={session.id}
											label={session.title}
										>
											{session.title}
										</SelectItem>
									))
								)}
							</SelectList>
						</SelectContent>
					</Select>
				</Field>

				<Field
					label={m.tasks_v2_form_action()}
					{...(mode === "edit" ? { hint: m.tasks_v2_form_action_fixed() } : {})}
				>
					<Select
						value={draft.actionKind}
						disabled={mode === "edit"}
						onValueChange={(value) => patch({ actionKind: value as ScheduleActionKind })}
					>
						<SelectTrigger>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="agent_turn" label={m.tasks_v2_schedule_action_agent()}>
								{m.tasks_v2_schedule_action_agent()}
							</SelectItem>
							<SelectItem value="workspace_turn" label={m.tasks_v2_schedule_action_workspace()}>
								{m.tasks_v2_schedule_action_workspace()}
							</SelectItem>
							<SelectItem value="notify" label={m.tasks_v2_schedule_action_notify()}>
								{m.tasks_v2_schedule_action_notify()}
							</SelectItem>
						</SelectContent>
					</Select>
				</Field>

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
								<div role="group" aria-label={m.tasks_weekdays()} className="flex flex-wrap gap-1.5">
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
						{recurrence === null
							? m.tasks_v2_form_invalid_time()
							: previewRuns.length > 0
								? m.tasks_v2_form_preview_prefix({
										runs: previewRuns.map((run) => formatDateTime(run)).join(", "),
									})
								: m.tasks_v2_form_preview_empty()}
					</p>
					{previewQuery.isError ? (
						<p role="alert" className="mt-1 text-xs text-destructive">
							{m.tasks_v2_form_preview_error({ reason: previewQuery.error.message })}
						</p>
					) : null}
				</div>

				<Disclosure>
					<DisclosureTrigger className="flex w-full items-start justify-between gap-2 rounded-md py-1 text-start text-sm font-medium text-ink-soft hover:text-ink">
						<span className="flex min-w-0 flex-col gap-0.5">
							<span>{m.tasks_v2_form_advanced()}</span>
							<span className="text-xs font-normal text-muted-foreground">
								{scheduleCatchUpLabel(draft.catchUp)}, {quietSummary}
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
							<Select
								value={draft.timeZone}
								onValueChange={(timeZone) => patch({ timeZone })}
							>
								<SelectTrigger>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectList>
										{timeZones.map((zone) => (
											<SelectItem key={zone} value={zone} label={zone}>
												{zone}
											</SelectItem>
										))}
									</SelectList>
								</SelectContent>
							</Select>
						</Field>
					</DisclosurePanel>
				</Disclosure>
			</div>

			<footer className="flex shrink-0 items-center justify-end gap-2 border-t border-border bg-card px-4 py-3">
				<Button type="button" variant="ghost" disabled={pending} onClick={onCancel}>
					{m.tasks_v2_form_cancel()}
				</Button>
				<Button
					type="submit"
					variant="primary"
					loading={pending}
					disabled={disconnected || invalid || pending}
				>
					{mode === "edit" ? m.tasks_v2_form_save() : m.tasks_v2_form_create()}
				</Button>
			</footer>
		</form>
	);
}
