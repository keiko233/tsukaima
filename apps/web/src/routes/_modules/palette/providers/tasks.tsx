"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { AlertCircle, CalendarClock, Target } from "lucide-react";
import { useMemo } from "react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../../lib/format";
import type { PaletteItem } from "@tsukaima/ui";
import type { PaletteGroupResult } from "./types";

const MAX_TASKS = 5;

export function useTasksPaletteProvider(
	debouncedQuery: string,
	enabled: boolean,
	onRequestRunSchedule: (schedule: { readonly id: string; readonly title: string }) => void,
): PaletteGroupResult {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const toast = useToast();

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

	const items = useMemo<PaletteItem[]>(() => {
		if (schedulesQuery.isError && goalsQuery.isError) {
			return [
				{
					id: "tasks:error",
					group: "tasks",
					icon: <AlertCircle aria-hidden="true" />,
					title: m.shell_palette_group_failed(),
					detail: m.shell_palette_retry(),
					matched: true,
					keepOpen: true,
					run: () => {
						void schedulesQuery.refetch();
						void goalsQuery.refetch();
					},
				},
			];
		}

		const needle = debouncedQuery.trim().toLowerCase();
		const results: PaletteItem[] = [];

		for (const schedule of schedulesQuery.data?.schedules ?? []) {
			if (needle.length > 0 && !schedule.title.toLowerCase().includes(needle)) continue;
			const openSchedule = () =>
				void navigate({
					params: { scheduleId: schedule.id },
					to: "/tasks/schedules/$scheduleId",
				});
			const isPaused = schedule.status === "paused";
			results.push({
				id: `schedule:${schedule.id}`,
				group: "tasks",
				icon: <CalendarClock aria-hidden="true" />,
				title: schedule.title,
				detail: m.shell_palette_schedule_detail({
					next: schedule.nextRunAt ? formatTimestamp(schedule.nextRunAt) : schedule.status,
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
						run: () => {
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
					},
					{
						id: `schedule:${schedule.id}:run`,
						label: m.shell_palette_action_run_now(),
						run: () => onRequestRunSchedule({ id: schedule.id, title: schedule.title }),
					},
				],
				run: openSchedule,
			});
			if (results.length >= MAX_TASKS) return results;
		}

		for (const goal of goalsQuery.data ?? []) {
			if (needle.length > 0 && !goal.title.toLowerCase().includes(needle)) continue;
			const openGoal = () =>
				void navigate({ params: { goalId: goal.id }, to: "/tasks/goals/$goalId" });
			const isPaused = goal.status === "paused";
			const canPause = goal.status === "running" || goal.status === "waiting";
			results.push({
				id: `goal:${goal.id}`,
				group: "tasks",
				icon: <Target aria-hidden="true" />,
				title: goal.title,
				detail: m.shell_palette_goal_detail({
					status: goal.status,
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
									run: () => {
										if (isPaused) {
											void resumeGoal.mutateAsync({ goalId: goal.id }).then(() => {
												toast.success(
													m.shell_palette_goal_resumed({ title: goal.title }),
												);
											});
										} else {
											void pauseGoal.mutateAsync({ goalId: goal.id }).then(() => {
												toast.success(
													m.shell_palette_goal_paused({ title: goal.title }),
												);
											});
										}
									},
								},
							]
						: []),
				],
				run: openGoal,
			});
			if (results.length >= MAX_TASKS) return results;
		}

		return results;
	}, [
		debouncedQuery,
		goalsQuery,
		navigate,
		onRequestRunSchedule,
		pauseGoal,
		pauseSchedule,
		resumeGoal,
		resumeSchedule,
		schedulesQuery,
		toast,
	]);

	return { items, loading: schedulesQuery.isFetching || goalsQuery.isFetching };
}
