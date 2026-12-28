"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import {
	CalendarClock,
	Filter,
	ListChecks,
	Plus,
	RotateCcw,
	Target,
} from "lucide-react";
import { useMemo } from "react";
import {
	AGENT_TASK_DRIVERS,
	AGENT_TASK_STATUSES,
	type AgentTaskDriver,
	type AgentTaskStatus,
} from "@tsukaima/contracts";
import {
	Button,
	Chip,
	EmptyState,
	ErrorState,
	IconButton,
	ListRow,
	Menu,
	MenuContent,
	MenuGroup,
	MenuGroupLabel,
	MenuRadioGroup,
	MenuRadioItem,
	MenuSeparator,
	MenuTrigger,
	PageHeader,
	SectionBand,
	Skeleton,
	StatusIcon,
	type PageHeaderAction,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import {
	agentTaskDriverLabel,
	agentTaskStatusLabel,
	isAgentTaskTicking,
} from "@/lib/agent-task-display";
import { statusFromAgentTask, statusFromGoal } from "@/lib/status";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../../_modules/lib/format";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";
import { Inspector, useInspectorToggle } from "../../_modules/shell/inspector-frame";
import { TaskPanel } from "./task-panel";
import {
	activeSchedulesListQueryOptions,
	goalsListQueryOptions,
	tasksNowListQueryOptions,
	useChatTitleLookup,
	useDeferredGroups,
	useTickingNow,
} from "./tasks-data";
import {
	buildNowGroups,
	formatDurationCompact,
	formatRecurrence,
	formatRelativeFromNow,
	taskProgressSummary,
	type TasksSourceFilter,
} from "./tasks-format";

type NowSearch = {
	driver?: AgentTaskDriver;
	sessionId?: string;
	source?: TasksSourceFilter;
	status?: AgentTaskStatus;
	taskId?: string;
};

function renderGroupError(onRetry: () => void) {
	return <ErrorState variant="row" title={m.tasks_v2_group_failed()} onRetry={onRetry} />;
}

export function NowPage() {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const toast = useToast();
	const { disconnected } = useConnection();
	const compact = useMediaQuery("(max-width: 767px)");
	const inspectorToggle = useInspectorToggle();
	const search = useSearch({ strict: false }) as NowSearch;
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
				void navigate({
					to: "/tasks",
					search: { ...search, taskId: created.id },
				});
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
	const needsYouCount = waitingCount;
	const inProgressCount = runningCount;
	const hasAnyRow =
		needsYouCount > 0 ||
		inProgressCount > 0 ||
		upcomingCount > 0 ||
		groups.justFinished.length > 0;
	const hasActiveFilters = Boolean(
		search.status || search.driver || search.sessionId || (search.source && search.source !== "all"),
	);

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
		...(search.taskId ? [inspectorToggle] : []),
	];

	const filterExtra = (
		<div className="flex items-center gap-2">
			{search.sessionId ? (
				<Chip
					selected
					onRemove={() => patchSearch({ sessionId: undefined })}
					removeLabel={m.tasks_v2_remove_session_filter()}
				>
					{m.tasks_v2_filter_session({
						session: chatLookup.get(search.sessionId)?.title ?? search.sessionId,
					})}
				</Chip>
			) : null}
			<Menu>
				<MenuTrigger
					render={
						<IconButton
							label={m.tasks_v2_filter_menu()}
							size="sm"
							pressed={Boolean(search.status || search.driver)}
							icon={<Filter aria-hidden="true" />}
						/>
					}
				/>
				<MenuContent align="end">
					<MenuGroup>
						<MenuGroupLabel>{m.agent_tasks_filter_status()}</MenuGroupLabel>
						<MenuRadioGroup
							value={search.status ?? "all"}
							onValueChange={(value) =>
								patchSearch({
									status: value === "all" ? undefined : (value as AgentTaskStatus),
								})
							}
						>
							<MenuRadioItem value="all">{m.agent_tasks_filter_all()}</MenuRadioItem>
							{AGENT_TASK_STATUSES.map((status) => (
								<MenuRadioItem key={status} value={status}>
									{agentTaskStatusLabel(status)}
								</MenuRadioItem>
							))}
						</MenuRadioGroup>
					</MenuGroup>
					<MenuSeparator />
					<MenuGroup>
						<MenuGroupLabel>{m.agent_tasks_filter_driver()}</MenuGroupLabel>
						<MenuRadioGroup
							value={search.driver ?? "all"}
							onValueChange={(value) =>
								patchSearch({
									driver: value === "all" ? undefined : (value as AgentTaskDriver),
								})
							}
						>
							<MenuRadioItem value="all">{m.agent_tasks_filter_all_drivers()}</MenuRadioItem>
							{AGENT_TASK_DRIVERS.map((driver) => (
								<MenuRadioItem key={driver} value={driver}>
									{agentTaskDriverLabel(driver)}
								</MenuRadioItem>
							))}
						</MenuRadioGroup>
					</MenuGroup>
				</MenuContent>
			</Menu>
		</div>
	);

	const anyError = tasksQuery.isError || goalsQuery.isError || schedulesQuery.isError;
	const allLoading = tasksQuery.isPending && goalsQuery.isPending && schedulesQuery.isPending;

	const taskDescription = (task: (typeof groups.needsYouTasks)[number]) => {
		const chatTitle = chatLookup.get(task.ownerSessionId)?.title ?? agentTaskDriverLabel(task.driver);
		const prog = taskProgressSummary(task);
		return prog ? `${chatTitle}, ${prog}` : chatTitle;
	};

	const rowVariant = compact ? "page" : "page";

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
					extra={filterExtra}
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
								description={hasActiveFilters ? undefined : m.tasks_v2_empty_now_description()}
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
						<div className="pb-6">
							{needsYouCount > 0 || tasksQuery.isError || goalsQuery.isError ? (
								<section aria-label={m.tasks_v2_group_needs_you()}>
									<SectionBand count={needsYouCount}>{m.tasks_v2_group_needs_you()}</SectionBand>
									{tasksQuery.isError ? renderGroupError(() => void tasksQuery.refetch()) : null}
									{goalsQuery.isError ? renderGroupError(() => void goalsQuery.refetch()) : null}
									<ul className="flex flex-col">
										{groups.needsYouTasks.map((task) => {
											const pres = statusFromAgentTask(task.status);
											return (
												<ListRow
													key={task.id}
													variant={rowVariant}
													selected={search.taskId === task.id}
													leading={<StatusIcon state={pres.state} size={18} />}
													title={task.toolName}
													description={taskDescription(task)}
													render={
														<Link
															to="/tasks"
															search={{ ...search, taskId: task.id }}
														/>
													}
													actions={
														<Button
															size="sm"
															variant="secondary"
															render={
																<Link
																	to="/inbox/$itemId"
																	params={{ itemId: `task:${task.id}` }}
																/>
															}
														>
															{m.tasks_v2_open_inbox()}
														</Button>
													}
												/>
											);
										})}
										{groups.needsYouGoals.map((goal) => {
											const pres = statusFromGoal(goal.status);
											return (
												<ListRow
													key={goal.id}
													variant={rowVariant}
													leading={<StatusIcon state={pres.state} size={18} />}
													title={goal.title}
													description={goal.summary ?? goal.targetId ?? goal.stage}
													render={
														<Link
															to="/tasks/goals/$goalId"
															params={{ goalId: goal.id }}
														/>
													}
													actions={
														<Button
															size="sm"
															variant="secondary"
															render={
																<Link
																	to="/inbox/$itemId"
																	params={{ itemId: `goal:${goal.id}` }}
																/>
															}
														>
															{m.tasks_v2_open_inbox()}
														</Button>
													}
												/>
											);
										})}
									</ul>
								</section>
							) : null}

							{inProgressCount > 0 ? (
								<section aria-label={m.tasks_v2_group_in_progress()}>
									<SectionBand count={inProgressCount}>{m.tasks_v2_group_in_progress()}</SectionBand>
									<ul className="flex flex-col">
										{groups.inProgressTasks.map((task) => {
											const pres = statusFromAgentTask(task.status);
											const elapsed = formatDurationCompact(
												nowMs - (task.startedAtMs ?? task.createdAtMs),
											);
											return (
												<ListRow
													key={task.id}
													variant={rowVariant}
													selected={search.taskId === task.id}
													leading={<StatusIcon state={pres.state} size={18} />}
													title={task.toolName}
													description={taskDescription(task)}
													meta={
														<span className="tabular-nums">{elapsed}</span>
													}
													render={
														<Link
															to="/tasks"
															search={{ ...search, taskId: task.id }}
														/>
													}
												/>
											);
										})}
										{groups.inProgressGoals.map((goal) => {
											const pres = statusFromGoal(goal.status);
											return (
												<ListRow
													key={goal.id}
													variant={rowVariant}
													leading={<StatusIcon state={pres.state} size={18} />}
													title={goal.title}
													description={goal.summary ?? goal.targetId ?? goal.stage}
													meta={
														<span className="tabular-nums">
															{m.tasks_v2_goal_turns({
																current: goal.usage.modelTurns,
																max: goal.budget.maxModelTurns,
															})}
														</span>
													}
													render={
														<Link
															to="/tasks/goals/$goalId"
															params={{ goalId: goal.id }}
														/>
													}
												/>
											);
										})}
									</ul>
								</section>
							) : null}

							{upcomingCount > 0 || schedulesQuery.isError ? (
								<section aria-label={m.tasks_v2_group_upcoming()}>
									<SectionBand count={upcomingCount}>{m.tasks_v2_group_upcoming()}</SectionBand>
									{schedulesQuery.isError
										? renderGroupError(() => void schedulesQuery.refetch())
										: null}
									<ul className="flex flex-col">
										{groups.upcomingSchedules.map((schedule) => (
											<ListRow
												key={schedule.id}
												variant={rowVariant}
												leading={
													<CalendarClock
														aria-hidden="true"
														className="size-4.5 text-muted-foreground"
													/>
												}
												title={schedule.title}
												description={`${schedule.targetSessionTitle}, ${formatRecurrence(schedule.recurrence)}`}
												meta={
													schedule.nextRunAt ? (
														<div className="flex flex-col items-end tabular-nums">
															<span className="text-sm text-ink">
																{formatTimestamp(schedule.nextRunAt)}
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
									<ul className="flex flex-col">
										{groups.justFinished.map((entry) => {
											if (entry.kind === "task") {
												const task = entry.item;
												const pres = statusFromAgentTask(task.status);
												return (
													<ListRow
														key={`task:${task.id}`}
														variant={rowVariant}
														selected={search.taskId === task.id}
														leading={<StatusIcon state={pres.state} size={18} />}
														title={task.toolName}
														description={task.errorMessage ?? taskDescription(task)}
														meta={
															<span className="tabular-nums">
																{formatTimestamp(new Date(entry.finishedAtMs).toISOString())}
															</span>
														}
														render={
															<Link
																to="/tasks"
																search={{ ...search, taskId: task.id }}
															/>
														}
														actions={
															task.canRetry ? (
																<Button
																	size="sm"
																	variant="secondary"
																	disabled={disconnected || retryTask.isPending}
																	leadingIcon={<RotateCcw aria-hidden="true" />}
																	onClick={() => retryTask.mutate({ taskId: task.id })}
																>
																	{m.agent_tasks_action_retry()}
																</Button>
															) : undefined
														}
													/>
												);
											}
											const goal = entry.item;
											const pres = statusFromGoal(goal.status);
											return (
												<ListRow
													key={`goal:${goal.id}`}
													variant={rowVariant}
													leading={<StatusIcon state={pres.state} size={18} />}
													title={goal.title}
													description={goal.failureReason ?? goal.summary ?? goal.stage}
													meta={
														<span className="tabular-nums">
															{formatTimestamp(goal.updatedAt)}
														</span>
													}
													render={
														<Link
															to="/tasks/goals/$goalId"
															params={{ goalId: goal.id }}
														/>
													}
												/>
											);
										})}
									</ul>
								</section>
							) : null}
						</div>
					)}
				</div>
			</div>

			{search.taskId ? (
				<Inspector title={m.tasks_v2_panel_title()}>
					<TaskPanel
						taskId={search.taskId}
						onRetried={(newTaskId) => patchSearch({ taskId: newTaskId })}
					/>
				</Inspector>
			) : null}
		</div>
	);
}
