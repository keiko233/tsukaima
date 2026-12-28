"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type {
	ScheduleActionKind,
	ScheduleDetail,
} from "@tsukaima/contracts";
import {
	Button,
	Field,
	Input,
	Select,
	SelectContent,
	SelectEmpty,
	SelectItem,
	SelectList,
	SelectSearch,
	SelectTrigger,
	SelectValue,
	Textarea,
	isSaveShortcut,
	useUnsavedChanges,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import {
	COMMON_TIME_ZONES,
	buildInitialScheduleDraft,
	buildScheduleRecurrence,
	scheduleDraftEqual,
	type ScheduleDraft,
} from "./schedule-form-helpers";
import { ScheduleAdvancedDisclosure, ScheduleRecurrenceFields } from "./schedule-form-fields";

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

				<ScheduleRecurrenceFields
					draft={draft}
					patch={patch}
					intervalInvalid={intervalInvalid}
					weeklyInvalid={weeklyInvalid}
					hasRecurrence={recurrence !== null}
					previewRuns={previewRuns}
					previewError={previewQuery.isError ? previewQuery.error.message : null}
				/>

				<ScheduleAdvancedDisclosure draft={draft} patch={patch} timeZones={timeZones} />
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
