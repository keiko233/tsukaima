"use client";

import { Link } from "@tanstack/react-router";
import { CalendarClock, Filter, RotateCcw } from "lucide-react";
import {
	AGENT_TASK_DRIVERS,
	AGENT_TASK_STATUSES,
	type AgentTaskDriver,
	type AgentTaskStatus,
	type AgentTaskSummary,
} from "@tsukaima/contracts";
import {
	Button,
	Chip,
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
	SectionBand,
	StatusIcon,
} from "@tsukaima/ui";
import { agentTaskDriverLabel, agentTaskStatusLabel } from "@/lib/agent-task-display";
import { statusFromAgentTask, statusFromGoal } from "@/lib/status";
import { m } from "@/paraglide/messages";
import { formatTimestamp, joinList } from "../../_modules/lib/format";
import { markdownToPlainText } from "../../_modules/lib/markdown-plain";
import {
	formatDurationCompact,
	formatNextRunTime,
	formatRecurrence,
	formatRelativeFromNow,
	taskProgressSummary,
	type NowRowGroups,
	type TasksSourceFilter,
} from "./tasks-format";

export type NowSearch = {
	driver?: AgentTaskDriver;
	sessionId?: string;
	source?: TasksSourceFilter;
	status?: AgentTaskStatus;
	taskId?: string;
};

function renderGroupError(onRetry: () => void) {
	return <ErrorState variant="row" title={m.tasks_v2_group_failed()} onRetry={onRetry} />;
}

export function NowFilterControls({
	search,
	chatLookup,
	onPatchSearch,
}: {
	readonly search: NowSearch;
	readonly chatLookup: ReadonlyMap<string, { title: string; kind: string }>;
	readonly onPatchSearch: (patch: Partial<NowSearch>) => void;
}) {
	return (
		<div className="flex items-center gap-2">
			{search.sessionId ? (
				<Chip
					selected
					onRemove={() => onPatchSearch({ sessionId: undefined })}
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
								onPatchSearch({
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
								onPatchSearch({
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
}

export function NowGroupsList({
	groups,
	search,
	chatLookup,
	nowMs,
	disconnected,
	retryPending,
	tasksError,
	goalsError,
	schedulesError,
	onRetryTasks,
	onRetryGoals,
	onRetrySchedules,
	onRetryTask,
}: {
	readonly groups: NowRowGroups;
	readonly search: NowSearch;
	readonly chatLookup: ReadonlyMap<string, { title: string; kind: string }>;
	readonly nowMs: number;
	readonly disconnected: boolean;
	readonly retryPending: boolean;
	readonly tasksError: boolean;
	readonly goalsError: boolean;
	readonly schedulesError: boolean;
	readonly onRetryTasks: () => void;
	readonly onRetryGoals: () => void;
	readonly onRetrySchedules: () => void;
	readonly onRetryTask: (taskId: string) => void;
}) {
	const needsYouCount = groups.needsYouTasks.length + groups.needsYouGoals.length;
	const inProgressCount = groups.inProgressTasks.length + groups.inProgressGoals.length;
	const upcomingCount = groups.upcomingSchedules.length;

	const goalPlainDescription = (...candidates: readonly (string | null | undefined)[]) => {
		for (const candidate of candidates) {
			const trimmed = candidate?.trim();
			if (trimmed) return markdownToPlainText(trimmed) || undefined;
		}
		return undefined;
	};

	const taskDescription = (task: AgentTaskSummary) => {
		const chatTitle =
			chatLookup.get(task.ownerSessionId)?.title ?? agentTaskDriverLabel(task.driver);
		const prog = taskProgressSummary(task);
		return joinList([chatTitle, prog]);
	};

	return (
		<div className="pb-6">
			{needsYouCount > 0 || tasksError || goalsError ? (
				<section aria-label={m.tasks_v2_group_needs_you()}>
					<SectionBand count={needsYouCount}>{m.tasks_v2_group_needs_you()}</SectionBand>
					{tasksError ? renderGroupError(onRetryTasks) : null}
					{goalsError ? renderGroupError(onRetryGoals) : null}
					<ul className="flex flex-col">
						{groups.needsYouTasks.map((task) => {
							const pres = statusFromAgentTask(task.status);
							return (
								<ListRow
									key={task.id}
									variant="page"
									selected={search.taskId === task.id}
									leading={<StatusIcon state={pres.state} size={18} />}
									title={task.toolName}
									description={taskDescription(task)}
									render={<Link to="/tasks" search={{ ...search, taskId: task.id }} />}
									actions={
										<Button
											size="sm"
											variant="secondary"
											render={
												<Link to="/inbox/$itemId" params={{ itemId: `task:${task.id}` }} />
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
									variant="page"
									leading={<StatusIcon state={pres.state} size={18} />}
									title={goal.title}
									description={goalPlainDescription(goal.failureReason, goal.summary, goal.targetId)}
									render={<Link to="/tasks/goals/$goalId" params={{ goalId: goal.id }} />}
									actions={
										<Button
											size="sm"
											variant="secondary"
											render={
												<Link to="/inbox/$itemId" params={{ itemId: `goal:${goal.id}` }} />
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
									variant="page"
									selected={search.taskId === task.id}
									leading={<StatusIcon state={pres.state} size={18} />}
									title={task.toolName}
									description={taskDescription(task)}
									meta={<span className="tabular-nums">{elapsed}</span>}
									render={<Link to="/tasks" search={{ ...search, taskId: task.id }} />}
								/>
							);
						})}
						{groups.inProgressGoals.map((goal) => {
							const pres = statusFromGoal(goal.status);
							return (
								<ListRow
									key={goal.id}
									variant="page"
									leading={<StatusIcon state={pres.state} size={18} />}
									title={goal.title}
									description={goalPlainDescription(goal.summary, goal.targetId)}
									meta={
										<span className="tabular-nums">
											{m.tasks_v2_goal_turns({
												current: goal.usage.modelTurns,
												max: goal.budget.maxModelTurns,
											})}
										</span>
									}
									render={<Link to="/tasks/goals/$goalId" params={{ goalId: goal.id }} />}
								/>
							);
						})}
					</ul>
				</section>
			) : null}

			{upcomingCount > 0 || schedulesError ? (
				<section aria-label={m.tasks_v2_group_upcoming()}>
					<SectionBand count={upcomingCount}>{m.tasks_v2_group_upcoming()}</SectionBand>
					{schedulesError ? renderGroupError(onRetrySchedules) : null}
					<ul className="flex flex-col">
						{groups.upcomingSchedules.map((schedule) => (
							<ListRow
								key={schedule.id}
								variant="page"
								leading={
									<CalendarClock
										aria-hidden="true"
										className="size-4.5 text-muted-foreground"
									/>
								}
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
										variant="page"
										selected={search.taskId === task.id}
										leading={<StatusIcon state={pres.state} size={18} />}
										title={task.toolName}
										description={task.errorMessage ?? taskDescription(task)}
										meta={
											<span className="tabular-nums">
												{formatTimestamp(new Date(entry.finishedAtMs).toISOString())}
											</span>
										}
										render={<Link to="/tasks" search={{ ...search, taskId: task.id }} />}
										actions={
											task.canRetry ? (
												<Button
													size="sm"
													variant="secondary"
													disabled={disconnected || retryPending}
													leadingIcon={<RotateCcw aria-hidden="true" />}
													onClick={() => onRetryTask(task.id)}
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
									variant="page"
									leading={<StatusIcon state={pres.state} size={18} />}
									title={goal.title}
									description={goalPlainDescription(goal.failureReason, goal.summary, goal.targetId)}
									meta={
										<span className="tabular-nums">{formatTimestamp(goal.updatedAt)}</span>
									}
									render={<Link to="/tasks/goals/$goalId" params={{ goalId: goal.id }} />}
								/>
							);
						})}
					</ul>
				</section>
			) : null}
		</div>
	);
}
