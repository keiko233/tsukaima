"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { ListChecks, Plus, Target } from "lucide-react";
import { useMemo, useRef } from "react";
import {
	Button,
	EmptyState,
	PageHeader,
	Skeleton,
	type PageHeaderAction,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { isAgentTaskTicking } from "@/lib/agent-task-display";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";
import { NowFilterControls, NowGroupsList, type NowSearch } from "./now-page-sections";
import { TaskPanelShell } from "./task-panel-shell";
import {
	activeSchedulesListQueryOptions,
	goalsListQueryOptions,
	tasksNowListQueryOptions,
	useChatTitleLookup,
	useDeferredGroups,
	useTickingNow,
} from "./tasks-data";
import { buildNowGroups, type TasksSourceFilter } from "./tasks-format";

export function NowPage() {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const toast = useToast();
	const { disconnected } = useConnection();
	const compact = useMediaQuery("(max-width: 767px)");
	const search = useSearch({ strict: false }) as NowSearch;
	const retryingRef = useRef(false);
	const sourceFilter: TasksSourceFilter = search.source ?? "all";

	const tasksQuery = useQuery(
		tasksNowListQueryOptions({
			...(search.driver ? { driver: search.driver } : {}),
			...(search.sessionId ? { sessionId: search.sessionId } : {}),
			...(search.status ? { status: search.status } : {}),
		}),
	);
	const goalsQuery = useQuery(goalsListQueryOptions());
	const schedulesQuery = useQuery(activeSchedulesListQueryOptions());
	const chatLookup = useChatTitleLookup();

	const hasTicking = useMemo(
		() =>
			(tasksQuery.data?.tasks ?? []).some((t) => isAgentTaskTicking(t.status)) ||
			(goalsQuery.data ?? []).some(
				(g) => g.status === "running" || g.status === "waiting" || g.status === "cancelling",
			),
		[goalsQuery.data, tasksQuery.data?.tasks],
	);
	const nowMs = useTickingNow(hasTicking);

	const rawGroups = useMemo(
		() =>
			buildNowGroups({
				tasks: tasksQuery.data?.tasks ?? [],
				goals: goalsQuery.data ?? [],
				schedules: schedulesQuery.data?.schedules ?? [],
				sourceFilter,
				nowMs,
			}),
		[goalsQuery.data, nowMs, schedulesQuery.data?.schedules, sourceFilter, tasksQuery.data?.tasks],
	);

	const groupsSignature = useMemo(
		() =>
			[
				rawGroups.needsYouTasks.map((t) => t.id).join(","),
				rawGroups.needsYouGoals.map((g) => g.id).join(","),
				rawGroups.inProgressTasks.map((t) => t.id).join(","),
				rawGroups.inProgressGoals.map((g) => g.id).join(","),
				rawGroups.upcomingSchedules.map((s) => s.id).join(","),
				rawGroups.justFinished.map((e) => `${e.kind}:${e.item.id}`).join(","),
			].join("|"),
		[rawGroups],
	);
	const dataReady = !tasksQuery.isPending || !goalsQuery.isPending || !schedulesQuery.isPending;

	// P-TK-03: rows switching groups wait 1 s and never move while focused.
	const deferred = useDeferredGroups(rawGroups, groupsSignature, dataReady, 1_000);
	const groups = deferred.value;

	const retryTask = useMutation(
		orpc.admin.tasks.retry.mutationOptions({
			onError: (error) =>
				toast.error(m.agent_tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async (created) => {
				toast.success(m.agent_tasks_retried());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.tasks.key() });
				void navigate({ to: "/tasks", search: { ...search, taskId: created.id } });
			},
		}),
	);

	const patchSearch = (patch: Partial<NowSearch>) => {
		const next: NowSearch = { ...search, ...patch };
		for (const key of Object.keys(next) as (keyof NowSearch)[]) {
			if (next[key] === undefined) delete next[key];
		}
		void navigate({ to: "/tasks", search: next });
	};

	const runningCount = groups.inProgressTasks.length + groups.inProgressGoals.length;
	const waitingCount = groups.needsYouTasks.length + groups.needsYouGoals.length;
	const upcomingCount = groups.upcomingSchedules.length;
	const hasAnyRow =
		waitingCount > 0 || runningCount > 0 || upcomingCount > 0 || groups.justFinished.length > 0;
	const hasActiveFilters = Boolean(
		search.status || search.driver || search.sessionId || (search.source && search.source !== "all"),
	);
	const anyError = tasksQuery.isError || goalsQuery.isError || schedulesQuery.isError;
	const allLoading = tasksQuery.isPending && goalsQuery.isPending && schedulesQuery.isPending;

	const headerActions: PageHeaderAction[] = [
		{
			id: "new-schedule",
			label: m.tasks_v2_new_schedule(),
			icon: <Plus aria-hidden="true" />,
			disabled: disconnected,
			onSelect: () => void navigate({ to: "/tasks/schedules", search: { create: true } }),
		},
		{
			id: "start-goal",
			label: m.tasks_v2_start_goal(),
			icon: <Target aria-hidden="true" />,
			primary: true,
			disabled: disconnected,
			onSelect: () => void navigate({ to: "/tasks/goals" }),
		},
	];

	return (
		<div className="flex h-full min-h-0 flex-1">
			<div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
				<PageHeader
					title={m.tasks_v2_nav_now()}
					meta={[
						m.tasks_v2_now_meta({
							running: runningCount,
							waiting: waitingCount,
							upcoming: upcomingCount,
						}),
					]}
					actions={headerActions}
					extra={
						<NowFilterControls
							search={search}
							chatLookup={chatLookup}
							onPatchSearch={patchSearch}
						/>
					}
					{...(compact
						? {
								back: {
									label: m.shell_nav_tasks(),
									onBack: () => void navigate({ to: "/tasks" }),
								},
							}
						: {})}
				/>

				<div
					className="min-h-0 flex-1 overflow-y-auto"
					onFocusCapture={deferred.onFocusCapture}
					onBlurCapture={deferred.onBlurCapture}
				>
					{allLoading ? (
						<div className="p-6">
							<Skeleton variant="rows" count={6} />
						</div>
					) : !hasAnyRow && !anyError ? (
						<div className="grid h-full place-items-center p-6">
							<EmptyState
								icon={<ListChecks aria-hidden="true" />}
								title={
									hasActiveFilters ? m.tasks_no_results() : m.tasks_v2_empty_now_title()
								}
								{...(hasActiveFilters
									? {}
									: { description: m.tasks_v2_empty_now_description() })}
								action={
									hasActiveFilters ? (
										<Button
											variant="secondary"
											onClick={() => void navigate({ to: "/tasks" })}
										>
											{m.tasks_v2_clear_filters()}
										</Button>
									) : (
										<Button
											variant="primary"
											disabled={disconnected}
											onClick={() =>
												void navigate({ to: "/tasks/schedules", search: { create: true } })
											}
										>
											{m.tasks_v2_new_schedule()}
										</Button>
									)
								}
							/>
						</div>
					) : (
						<NowGroupsList
							groups={groups}
							search={search}
							chatLookup={chatLookup}
							nowMs={nowMs}
							disconnected={disconnected}
							retryPending={retryTask.isPending}
							tasksError={tasksQuery.isError}
							goalsError={goalsQuery.isError}
							schedulesError={schedulesQuery.isError}
							onRetryTasks={() => void tasksQuery.refetch()}
							onRetryGoals={() => void goalsQuery.refetch()}
							onRetrySchedules={() => void schedulesQuery.refetch()}
							onRetryTask={(taskId) => {
								if (disconnected || retryingRef.current || retryTask.isPending) return;
								retryingRef.current = true;
								void retryTask.mutateAsync({ taskId }).finally(() => {
									retryingRef.current = false;
								});
							}}
						/>
					)}
				</div>
			</div>

			<TaskPanelShell
				taskId={search.taskId}
				onClose={() => patchSearch({ taskId: undefined })}
				onRetried={(newTaskId) => patchSearch({ taskId: newTaskId })}
			/>
		</div>
	);
}
