"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { CalendarClock, ChevronRight, History, ListChecks, RotateCcw } from "lucide-react";
import { useMemo, useRef } from "react";
import {
	Button,
	EmptyState,
	ErrorState,
	ListRow,
	SectionBand,
	Skeleton,
	StatusIcon,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { agentTaskDriverLabel } from "@/lib/agent-task-display";
import { statusFromAgentTask, statusFromGoal, statusFromSchedule } from "@/lib/status";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatTimestamp, joinList } from "../../_modules/lib/format";
import { markdownToPlainText } from "../../_modules/lib/markdown-plain";
import {
	HISTORY_SOURCE_LIMIT,
	activeSchedulesListQueryOptions,
	goalsListQueryOptions,
	schedulesListQueryOptions,
	tasksHistoryListQueryOptions,
	tasksNowListQueryOptions,
	useChatTitleLookup,
	useTickingNow,
} from "./tasks-data";
import {
	buildHistoryGroups,
	buildNowGroups,
	formatDurationCompact,
	formatNextRunTime,
	formatRecurrence,
	formatRelativeFromNow,
	taskProgressSummary,
} from "./tasks-format";
import { MobileGoalsList } from "./tasks-mobile-goals";

export { MobileGoalsList };

export type TasksCompactSection = "now" | "schedules" | "goals" | "history";

export function TasksMobileList({
	section,
	onNavigate,
}: {
	readonly section: TasksCompactSection;
	readonly onNavigate: () => void;
}) {
	if (section === "schedules") return <MobileSchedulesList onNavigate={onNavigate} />;
	if (section === "goals") return <MobileGoalsList onNavigate={onNavigate} />;
	if (section === "history") return <MobileHistoryList onNavigate={onNavigate} />;
	return <MobileNowList onNavigate={onNavigate} />;
}

function MobileNowList({ onNavigate }: { readonly onNavigate: () => void }) {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const toast = useToast();
	const { disconnected } = useConnection();
	const retryingRef = useRef(false);
	const tasksQuery = useQuery(tasksNowListQueryOptions());
	const goalsQuery = useQuery(goalsListQueryOptions());
	const schedulesQuery = useQuery(activeSchedulesListQueryOptions());
	const chatLookup = useChatTitleLookup();
	const nowMs = useTickingNow(true, 1_000);

	const retryTask = useMutation(
		orpc.admin.tasks.retry.mutationOptions({
			onError: (error) =>
				toast.error(m.agent_tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async (created) => {
				toast.success(m.agent_tasks_retried());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.tasks.key() });
				onNavigate();
				void navigate({ to: "/tasks", search: { taskId: created.id } });
			},
		}),
	);

	const handleRetry = (taskId: string) => {
		if (disconnected || retryingRef.current || retryTask.isPending) return;
		retryingRef.current = true;
		void retryTask.mutateAsync({ taskId }).finally(() => {
			retryingRef.current = false;
		});
	};

	const groups = useMemo(
		() =>
			buildNowGroups({
				tasks: tasksQuery.data?.tasks ?? [],
				goals: goalsQuery.data ?? [],
				schedules: schedulesQuery.data?.schedules ?? [],
				sourceFilter: "all",
				nowMs,
			}),
		[goalsQuery.data, nowMs, schedulesQuery.data?.schedules, tasksQuery.data?.tasks],
	);

	if (tasksQuery.isPending && goalsQuery.isPending && schedulesQuery.isPending) {
		return <div className="p-4"><Skeleton variant="rows" count={5} /></div>;
	}
	const empty =
		groups.needsYouTasks.length === 0 &&
		groups.needsYouGoals.length === 0 &&
		groups.inProgressTasks.length === 0 &&
		groups.inProgressGoals.length === 0 &&
		groups.upcomingSchedules.length === 0 &&
		groups.justFinished.length === 0;
	if (empty) {
		return (
			<div className="p-6">
				<EmptyState
					icon={<ListChecks aria-hidden="true" />}
					title={m.tasks_v2_empty_now_title()}
					description={m.tasks_v2_empty_now_description()}
				/>
			</div>
		);
	}

	return (
		<div className="pb-4">
			{groups.needsYouTasks.length + groups.needsYouGoals.length > 0 ? (
				<section aria-label={m.tasks_v2_group_needs_you()}>
					<SectionBand count={groups.needsYouTasks.length + groups.needsYouGoals.length}>
						{m.tasks_v2_group_needs_you()}
					</SectionBand>
					<ul>
						{groups.needsYouTasks.map((task) => (
							<ListRow
								key={task.id}
								variant="page"
								leading={<StatusIcon state={statusFromAgentTask(task.status).state} size={18} />}
								title={task.toolName}
								description={taskProgressSummary(task) ?? chatLookup.get(task.ownerSessionId)?.title}
								actions={
									<Button
										size="sm"
										variant="secondary"
										render={
											<Link
												to="/inbox/$itemId"
												params={{ itemId: `task:${task.id}` }}
												onClick={onNavigate}
											/>
										}
									>
										{m.tasks_v2_open_inbox()}
									</Button>
								}
								render={<Link to="/tasks" search={{ taskId: task.id }} onClick={onNavigate} />}
							/>
						))}
						{groups.needsYouGoals.map((goal) => (
							<ListRow
								key={goal.id}
								variant="page"
								leading={<StatusIcon state={statusFromGoal(goal.status).state} size={18} />}
								title={goal.title}
								description={(() => {
									for (const raw of [goal.failureReason, goal.summary, goal.targetId]) {
										const trimmed = raw?.trim();
										if (trimmed) return markdownToPlainText(trimmed) || undefined;
									}
									return undefined;
								})()}
								actions={
									<Button
										size="sm"
										variant="secondary"
										render={
											<Link
												to="/inbox/$itemId"
												params={{ itemId: `goal:${goal.id}` }}
												onClick={onNavigate}
											/>
										}
									>
										{m.tasks_v2_open_inbox()}
									</Button>
								}
								render={<Link to="/tasks/goals/$goalId" params={{ goalId: goal.id }} onClick={onNavigate} />}
							/>
						))}
					</ul>
				</section>
			) : null}

			{groups.inProgressTasks.length + groups.inProgressGoals.length > 0 ? (
				<section aria-label={m.tasks_v2_group_in_progress()}>
					<SectionBand count={groups.inProgressTasks.length + groups.inProgressGoals.length}>
						{m.tasks_v2_group_in_progress()}
					</SectionBand>
					<ul>
						{groups.inProgressTasks.map((task) => {
							const elapsed = formatDurationCompact(nowMs - (task.startedAtMs ?? task.createdAtMs));
							return (
								<ListRow
									key={task.id}
									variant="page"
									leading={<StatusIcon state={statusFromAgentTask(task.status).state} size={18} />}
									title={task.toolName}
									description={taskProgressSummary(task) ?? agentTaskDriverLabel(task.driver)}
									meta={<span className="tabular-nums">{elapsed}</span>}
									render={<Link to="/tasks" search={{ taskId: task.id }} onClick={onNavigate} />}
								/>
							);
						})}
						{groups.inProgressGoals.map((goal) => (
							<ListRow
								key={goal.id}
								variant="page"
								leading={<StatusIcon state={statusFromGoal(goal.status).state} size={18} />}
								title={goal.title}
								description={goal.targetId ?? undefined}
								status={<ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />}
								render={<Link to="/tasks/goals/$goalId" params={{ goalId: goal.id }} onClick={onNavigate} />}
							/>
						))}
					</ul>
				</section>
			) : null}

			{groups.upcomingSchedules.length > 0 ? (
				<section aria-label={m.tasks_v2_group_upcoming()}>
					<SectionBand count={groups.upcomingSchedules.length}>
						{m.tasks_v2_group_upcoming()}
					</SectionBand>
					<ul>
						{groups.upcomingSchedules.map((schedule) => (
							<ListRow
								key={schedule.id}
								variant="page"
								leading={<CalendarClock aria-hidden="true" className="size-4.5 text-muted-foreground" />}
								title={schedule.title}
								description={formatRecurrence(schedule.recurrence)}
								status={
									schedule.nextRunAt ? (
										<div className="flex flex-col items-end tabular-nums">
											<span className="text-sm text-ink">
												{formatNextRunTime(schedule.nextRunAt, new Date(nowMs))}
											</span>
											<span className="text-xs text-muted-foreground">
												{formatRelativeFromNow(schedule.nextRunAt, nowMs)}
											</span>
										</div>
									) : undefined
								}
								render={
									<Link
										to="/tasks/schedules/$scheduleId"
										params={{ scheduleId: schedule.id }}
										onClick={onNavigate}
									/>
								}
							/>
						))}
					</ul>
				</section>
			) : null}

			{groups.justFinished.length > 0 ? (
				<section aria-label={m.tasks_v2_group_just_finished()}>
					<SectionBand count={groups.justFinished.length}>
						{m.tasks_v2_group_just_finished()}
					</SectionBand>
					<ul>
						{groups.justFinished.map((entry) =>
							entry.kind === "task" ? (
								<ListRow
									key={`task:${entry.item.id}`}
									variant="page"
									leading={<StatusIcon state={statusFromAgentTask(entry.item.status).state} size={18} />}
									title={entry.item.toolName}
									description={entry.item.errorMessage ?? agentTaskDriverLabel(entry.item.driver)}
									meta={<span className="tabular-nums">{formatTimestamp(new Date(entry.finishedAtMs).toISOString())}</span>}
									actions={
										entry.item.canRetry ? (
											<Button
												size="sm"
												variant="secondary"
												disabled={disconnected || retryTask.isPending}
												leadingIcon={<RotateCcw aria-hidden="true" />}
												onClick={() => handleRetry(entry.item.id)}
											>
												{m.agent_tasks_action_retry()}
											</Button>
										) : undefined
									}
									render={<Link to="/tasks" search={{ taskId: entry.item.id }} onClick={onNavigate} />}
								/>
							) : (
								<ListRow
									key={`goal:${entry.item.id}`}
									variant="page"
									leading={<StatusIcon state={statusFromGoal(entry.item.status).state} size={18} />}
									title={entry.item.title}
									description={(() => {
										for (const raw of [
											entry.item.failureReason,
											entry.item.summary,
											entry.item.targetId,
										]) {
											const trimmed = raw?.trim();
											if (trimmed) return markdownToPlainText(trimmed) || undefined;
										}
										return undefined;
									})()}
									meta={<span className="tabular-nums">{formatTimestamp(entry.item.updatedAt)}</span>}
									render={<Link to="/tasks/goals/$goalId" params={{ goalId: entry.item.id }} onClick={onNavigate} />}
								/>
							),
						)}
					</ul>
				</section>
			) : null}
		</div>
	);
}

function MobileSchedulesList({ onNavigate }: { readonly onNavigate: () => void }) {
	const query = useQuery(schedulesListQueryOptions());
	const nowMs = useTickingNow(true, 60_000);
	const schedules = query.data?.schedules ?? [];

	if (query.isPending) return <div className="p-4"><Skeleton variant="rows" count={5} /></div>;
	if (query.isError) {
		return <ErrorState variant="row" title={m.tasks_load_failed()} onRetry={() => void query.refetch()} />;
	}
	if (schedules.length === 0) {
		return (
			<div className="p-6">
				<EmptyState icon={<CalendarClock aria-hidden="true" />} title={m.tasks_empty_title()} description={m.tasks_empty()} />
			</div>
		);
	}
	return (
		<ul className="pb-4">
			{schedules.map((schedule) => (
				<ListRow
					key={schedule.id}
					variant="page"
					leading={<StatusIcon state={statusFromSchedule(schedule.status).state} size={18} />}
					title={schedule.title}
					description={joinList([
						schedule.targetSessionTitle,
						formatRecurrence(schedule.recurrence),
					])}
					status={
						schedule.nextRunAt ? (
							<div className="flex flex-col items-end tabular-nums">
								<span className="text-sm text-ink">
									{formatNextRunTime(schedule.nextRunAt, new Date(nowMs))}
								</span>
								<span className="text-xs text-muted-foreground">
									{formatRelativeFromNow(schedule.nextRunAt, nowMs)}
								</span>
							</div>
						) : undefined
					}
					render={
						<Link
							to="/tasks/schedules/$scheduleId"
							params={{ scheduleId: schedule.id }}
							onClick={onNavigate}
						/>
					}
				/>
			))}
		</ul>
	);
}

export function MobileHistoryList({ onNavigate }: { readonly onNavigate: () => void }) {
	const tasksQuery = useQuery(tasksHistoryListQueryOptions());
	const goalsQuery = useQuery(goalsListQueryOptions(HISTORY_SOURCE_LIMIT));
	const groups = useMemo(
		() =>
			buildHistoryGroups({
				tasks: tasksQuery.data?.tasks ?? [],
				goals: goalsQuery.data ?? [],
				sourceFilter: "all",
			}),
		[goalsQuery.data, tasksQuery.data?.tasks],
	);
	if (tasksQuery.isPending && goalsQuery.isPending) {
		return <div className="p-4"><Skeleton variant="rows" count={5} /></div>;
	}
	if (groups.length === 0) {
		return (
			<div className="p-6">
				<EmptyState icon={<History aria-hidden="true" />} title={m.tasks_v2_empty_history_title()} />
			</div>
		);
	}
	return (
		<div className="pb-4">
			{groups.map((group) => (
				<section key={group.dayKey}>
					<SectionBand count={group.entries.length}>{group.label}</SectionBand>
					<ul>
						{group.entries.map((entry) =>
							entry.kind === "task" ? (
								<ListRow
									key={`task:${entry.item.id}`}
									variant="page"
									leading={<StatusIcon state={statusFromAgentTask(entry.item.status).state} size={18} />}
									title={entry.item.toolName}
									meta={<span className="tabular-nums">{formatTimestamp(new Date(entry.timestampMs).toISOString())}</span>}
									render={<Link to="/tasks/history" search={{ taskId: entry.item.id }} onClick={onNavigate} />}
								/>
							) : (
								<ListRow
									key={`goal:${entry.item.id}`}
									variant="page"
									leading={<StatusIcon state={statusFromGoal(entry.item.status).state} size={18} />}
									title={entry.item.title}
									meta={<span className="tabular-nums">{formatTimestamp(entry.item.updatedAt)}</span>}
									render={<Link to="/tasks/goals/$goalId" params={{ goalId: entry.item.id }} onClick={onNavigate} />}
								/>
							),
						)}
					</ul>
				</section>
			))}
		</div>
	);
}
