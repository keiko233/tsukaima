"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { GoalStatus, ScheduleStatus } from "@tsukaima/contracts";
import { AlertCircle, CalendarClock, Target } from "lucide-react";
import { useMemo } from "react";
import { orpc } from "@/lib/api";
import { statusFromGoal, statusFromSchedule, type StatusPresentation } from "@/lib/status";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../../lib/format";
import type { PaletteItem, StatusKey } from "@tsukaima/ui";
import type { PaletteGroupResult } from "./types";

const MAX_TASKS = 5;

function statusWord(key: StatusKey): string {
	switch (key) {
		case "run":
			return m.ui_status_run();
		case "wait":
			return m.ui_status_wait();
		case "ok":
			return m.ui_status_ok();
		case "bad":
			return m.ui_status_bad();
		case "pause":
			return m.ui_status_pause();
		case "queue":
			return m.ui_status_queue();
		case "plan":
			return m.ui_status_plan();
		case "off":
			return m.ui_status_off();
		case "unknown":
			return m.ui_status_unknown();
		case "on":
			return m.ui_status_on();
	}
}

export function formatStatusWord(presentation: StatusPresentation): string {
	return presentation.label ?? statusWord(presentation.state);
}

export interface TaskPaletteSchedule {
	readonly id: string;
	readonly title: string;
	readonly status: ScheduleStatus;
	readonly nextRunAt: string | null;
	readonly targetSessionId: string;
	readonly targetSessionTitle?: string | null;
}

export interface TaskPaletteGoal {
	readonly id: string;
	readonly title: string;
	readonly status: GoalStatus;
	readonly updatedAt: string;
}

export function buildTasksPaletteItems({
	searchText,
	schedules,
	goals,
	schedulesError,
	goalsError,
	disconnected,
	onOpenSchedule,
	onToggleSchedule,
	onRunSchedule,
	onOpenGoal,
	onToggleGoal,
	onRetrySchedules,
	onRetryGoals,
}: {
	readonly searchText: string;
	readonly schedules: readonly TaskPaletteSchedule[];
	readonly goals: readonly TaskPaletteGoal[];
	readonly schedulesError: boolean;
	readonly goalsError: boolean;
	readonly disconnected: boolean;
	readonly onOpenSchedule: (scheduleId: string) => void;
	readonly onToggleSchedule: (schedule: TaskPaletteSchedule, isPaused: boolean) => void;
	readonly onRunSchedule: (schedule: { readonly id: string; readonly title: string }) => void;
	readonly onOpenGoal: (goalId: string) => void;
	readonly onToggleGoal: (goal: TaskPaletteGoal, isPaused: boolean) => void;
	readonly onRetrySchedules: () => void;
	readonly onRetryGoals: () => void;
}): PaletteItem[] {
	const needle = searchText.trim().toLowerCase();
	const results: PaletteItem[] = [];

	if (!schedulesError) {
		for (const schedule of schedules) {
			if (results.length >= MAX_TASKS) break;
			if (needle.length > 0 && !schedule.title.toLowerCase().includes(needle)) continue;
			const openSchedule = () => onOpenSchedule(schedule.id);
			const isPaused = schedule.status === "paused";
			results.push({
				id: `schedule:${schedule.id}`,
				group: "tasks",
				icon: <CalendarClock aria-hidden="true" />,
				title: schedule.title,
				detail: m.shell_palette_schedule_detail({
					next: schedule.nextRunAt
						? formatTimestamp(schedule.nextRunAt)
						: formatStatusWord(statusFromSchedule(schedule.status)),
					target: schedule.targetSessionTitle ?? schedule.targetSessionId,
				}),
				actions: [
					{
						id: `schedule:${schedule.id}:open`,
						label: m.shell_palette_action_open(),
						run: openSchedule,
					},
					{
						id: `schedule:${schedule.id}:toggle`,
						label: isPaused ? m.shell_palette_action_resume() : m.shell_palette_action_pause(),
						disabled: disconnected,
						run: () => onToggleSchedule(schedule, isPaused),
					},
					{
						id: `schedule:${schedule.id}:run`,
						label: m.shell_palette_action_run_now(),
						disabled: disconnected,
						run: () => onRunSchedule({ id: schedule.id, title: schedule.title }),
					},
				],
				run: openSchedule,
			});
		}
	}

	if (!goalsError) {
		for (const goal of goals) {
			if (results.length >= MAX_TASKS) break;
			if (needle.length > 0 && !goal.title.toLowerCase().includes(needle)) continue;
			const openGoal = () => onOpenGoal(goal.id);
			const isPaused = goal.status === "paused";
			const canPause = goal.status === "running" || goal.status === "waiting";
			results.push({
				id: `goal:${goal.id}`,
				group: "tasks",
				icon: <Target aria-hidden="true" />,
				title: goal.title,
				detail: m.shell_palette_goal_detail({
					status: formatStatusWord(statusFromGoal(goal.status)),
					time: formatTimestamp(goal.updatedAt),
				}),
				actions: [
					{
						id: `goal:${goal.id}:open`,
						label: m.shell_palette_action_open(),
						run: openGoal,
					},
					...(isPaused || canPause
						? [
								{
									id: `goal:${goal.id}:toggle`,
									label: isPaused
										? m.shell_palette_action_resume()
										: m.shell_palette_action_pause(),
									disabled: disconnected,
									run: () => onToggleGoal(goal, isPaused),
								},
							]
						: []),
				],
				run: openGoal,
			});
		}
	}

	if (schedulesError || goalsError) {
		results.push({
			id: "tasks:error",
			group: "tasks",
			icon: <AlertCircle aria-hidden="true" />,
			title: m.shell_palette_group_failed(),
			detail: m.shell_palette_retry(),
			matched: true,
			keepOpen: true,
			run: () => {
				if (schedulesError) onRetrySchedules();
				if (goalsError) onRetryGoals();
			},
		});
	}

	return results;
}

export function useTasksPaletteProvider(
	searchText: string,
	enabled: boolean,
	onRequestRunSchedule: (schedule: { readonly id: string; readonly title: string }) => void,
): PaletteGroupResult {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const toast = useToast();
	const { disconnected } = useConnection();

	const schedulesQuery = useQuery({
		...orpc.admin.schedules.list.queryOptions({ input: { limit: 500 } }),
		enabled,
		placeholderData: keepPreviousData,
	});
	const goalsQuery = useQuery({
		...orpc.admin.goals.list.queryOptions({ input: { limit: 200 } }),
		enabled,
		placeholderData: keepPreviousData,
	});

	const pauseSchedule = useMutation(
		orpc.admin.schedules.pause.mutationOptions({
			onError: (error) =>
				toast.error(m.shell_palette_action_failed(), { description: errorMessage(error) }),
			onSuccess: () => void queryClient.invalidateQueries({ queryKey: orpc.admin.schedules.key() }),
		}),
	);
	const resumeSchedule = useMutation(
		orpc.admin.schedules.resume.mutationOptions({
			onError: (error) =>
				toast.error(m.shell_palette_action_failed(), { description: errorMessage(error) }),
			onSuccess: () => void queryClient.invalidateQueries({ queryKey: orpc.admin.schedules.key() }),
		}),
	);
	const pauseGoal = useMutation(
		orpc.admin.goals.pause.mutationOptions({
			onError: (error) =>
				toast.error(m.shell_palette_action_failed(), { description: errorMessage(error) }),
			onSuccess: () => void queryClient.invalidateQueries({ queryKey: orpc.admin.goals.key() }),
		}),
	);
	const resumeGoal = useMutation(
		orpc.admin.goals.resume.mutationOptions({
			onError: (error) =>
				toast.error(m.shell_palette_action_failed(), { description: errorMessage(error) }),
			onSuccess: () => void queryClient.invalidateQueries({ queryKey: orpc.admin.goals.key() }),
		}),
	);

	const items = useMemo<PaletteItem[]>(
		() =>
			buildTasksPaletteItems({
				searchText,
				schedules: schedulesQuery.data?.schedules ?? [],
				goals: goalsQuery.data ?? [],
				schedulesError: schedulesQuery.isError,
				goalsError: goalsQuery.isError,
				disconnected,
				onOpenSchedule: (scheduleId) =>
					void navigate({
						params: { scheduleId },
						to: "/tasks/schedules/$scheduleId",
					}),
				onToggleSchedule: (schedule, isPaused) => {
					if (isPaused) {
						void resumeSchedule.mutateAsync({ scheduleId: schedule.id }).then(() => {
							toast.show({
								title: m.shell_palette_schedule_resumed({ title: schedule.title }),
								undo: async () => {
									await pauseSchedule.mutateAsync({ scheduleId: schedule.id });
								},
							});
						});
					} else {
						void pauseSchedule.mutateAsync({ scheduleId: schedule.id }).then(() => {
							toast.show({
								title: m.shell_palette_schedule_paused({ title: schedule.title }),
								undo: async () => {
									await resumeSchedule.mutateAsync({ scheduleId: schedule.id });
								},
							});
						});
					}
				},
				onRunSchedule: onRequestRunSchedule,
				onOpenGoal: (goalId) =>
					void navigate({ params: { goalId }, to: "/tasks/goals/$goalId" }),
				onToggleGoal: (goal, isPaused) => {
					if (isPaused) {
						void resumeGoal.mutateAsync({ goalId: goal.id }).then(() => {
							toast.success(m.shell_palette_goal_resumed({ title: goal.title }));
						});
					} else {
						void pauseGoal.mutateAsync({ goalId: goal.id }).then(() => {
							toast.success(m.shell_palette_goal_paused({ title: goal.title }));
						});
					}
				},
				onRetrySchedules: () => void schedulesQuery.refetch(),
				onRetryGoals: () => void goalsQuery.refetch(),
			}),
		[
			disconnected,
			goalsQuery,
			navigate,
			onRequestRunSchedule,
			pauseGoal,
			pauseSchedule,
			resumeGoal,
			resumeSchedule,
			schedulesQuery,
			searchText,
			toast,
		],
	);

	return { items, loading: schedulesQuery.isFetching || goalsQuery.isFetching };
}
