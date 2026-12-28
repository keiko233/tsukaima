"use client";

import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { History } from "lucide-react";
import { useMemo } from "react";
import {
	Button,
	EmptyState,
	ErrorState,
	ListRow,
	PageHeader,
	SectionBand,
	Skeleton,
	StatusIcon,
} from "@tsukaima/ui";
import { agentTaskDriverLabel } from "@/lib/agent-task-display";
import { statusFromAgentTask, statusFromGoal } from "@/lib/status";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../../_modules/lib/format";
import { markdownToPlainText } from "../../_modules/lib/markdown-plain";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";
import { TaskPanelShell } from "./task-panel-shell";
import {
	HISTORY_SOURCE_LIMIT,
	goalsListQueryOptions,
	tasksHistoryListQueryOptions,
	useChatTitleLookup,
} from "./tasks-data";
import { buildHistoryGroups, type TasksSourceFilter } from "./tasks-format";

type HistorySearch = {
	source?: TasksSourceFilter;
	taskId?: string;
};

export function HistoryPage() {
	const navigate = useNavigate();
	const compact = useMediaQuery("(max-width: 767px)");
	const search = useSearch({ strict: false }) as HistorySearch;
	const sourceFilter: TasksSourceFilter = search.source ?? "all";

	const tasksQuery = useQuery(tasksHistoryListQueryOptions());
	const goalsQuery = useQuery(goalsListQueryOptions(HISTORY_SOURCE_LIMIT));
	const chatLookup = useChatTitleLookup();

	const groups = useMemo(
		() =>
			buildHistoryGroups({
				tasks: tasksQuery.data?.tasks ?? [],
				goals: goalsQuery.data ?? [],
				sourceFilter,
			}),
		[goalsQuery.data, sourceFilter, tasksQuery.data?.tasks],
	);

	const totalCount = useMemo(
		() => groups.reduce((acc, group) => acc + group.entries.length, 0),
		[groups],
	);

	const truncated =
		(tasksQuery.data?.tasks.length ?? 0) >= HISTORY_SOURCE_LIMIT ||
		(goalsQuery.data?.length ?? 0) >= HISTORY_SOURCE_LIMIT;

	const metaLabel =
		totalCount === 1
			? m.tasks_v2_history_meta_count_one()
			: m.tasks_v2_history_meta_count({ count: totalCount });

	return (
		<div className="flex h-full min-h-0 flex-1">
			<div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
				<PageHeader
					title={m.tasks_v2_nav_history()}
					meta={[metaLabel]}
					{...(compact
						? {
								back: {
									label: m.shell_nav_tasks(),
									onBack: () => void navigate({ to: "/tasks" }),
								},
							}
						: {})}
				/>

				<div className="min-h-0 flex-1 overflow-y-auto">
					{tasksQuery.isPending && goalsQuery.isPending ? (
						<div className="p-6">
							<Skeleton variant="rows" count={6} />
						</div>
					) : tasksQuery.isError && goalsQuery.isError ? (
						<div className="p-6">
							<ErrorState
								variant="block"
								title={m.tasks_v2_group_failed()}
								onRetry={() => {
									void tasksQuery.refetch();
									void goalsQuery.refetch();
								}}
							/>
						</div>
					) : groups.length === 0 ? (
						<div className="grid h-full place-items-center p-6">
							<EmptyState
								icon={<History aria-hidden="true" />}
								title={
									sourceFilter !== "all"
										? m.tasks_no_results()
										: m.tasks_v2_empty_history_title()
								}
								description={
									sourceFilter !== "all"
										? undefined
										: m.tasks_v2_empty_history_description()
								}
								action={
									sourceFilter !== "all" ? (
										<Button
											variant="secondary"
											onClick={() => void navigate({ to: "/tasks/history" })}
										>
											{m.tasks_v2_clear_filters()}
										</Button>
									) : undefined
								}
							/>
						</div>
					) : (
						<div className="pb-6">
							{tasksQuery.isError ? (
								<ErrorState
									variant="row"
									title={m.tasks_v2_group_failed()}
									onRetry={() => void tasksQuery.refetch()}
								/>
							) : null}
							{goalsQuery.isError ? (
								<ErrorState
									variant="row"
									title={m.tasks_v2_group_failed()}
									onRetry={() => void goalsQuery.refetch()}
								/>
							) : null}

							{groups.map((group) => (
								<section key={group.dayKey} aria-label={group.label}>
									<SectionBand count={group.entries.length}>{group.label}</SectionBand>
									<ul className="flex flex-col">
										{group.entries.map((entry) => {
											if (entry.kind === "task") {
												const task = entry.item;
												const pres = statusFromAgentTask(task.status);
												const chatTitle =
													chatLookup.get(task.ownerSessionId)?.title ??
													agentTaskDriverLabel(task.driver);
												return (
													<ListRow
														key={`task:${task.id}`}
														variant="page"
														selected={search.taskId === task.id}
														leading={<StatusIcon state={pres.state} size={18} />}
														title={task.toolName}
														description={task.errorMessage ?? chatTitle}
														meta={
															<span className="tabular-nums">
																{formatTimestamp(new Date(entry.timestampMs).toISOString())}
															</span>
														}
														render={
															<Link
																to="/tasks/history"
																search={{ ...search, taskId: task.id }}
															/>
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
													description={(() => {
														for (const raw of [goal.failureReason, goal.summary, goal.targetId]) {
															const trimmed = raw?.trim();
															if (trimmed) return markdownToPlainText(trimmed) || undefined;
														}
														return undefined;
													})()}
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
							))}

							{truncated ? (
								<p className="px-6 pt-4 text-center text-xs text-muted-foreground">
									{m.tasks_v2_history_recent_only()}
								</p>
							) : null}
						</div>
					)}
				</div>
			</div>

			<TaskPanelShell
				taskId={search.taskId}
				onClose={() =>
					void navigate({
						to: "/tasks/history",
						search: sourceFilter !== "all" ? { source: sourceFilter } : {},
					})
				}
				onRetried={(newTaskId) =>
					void navigate({ to: "/tasks", search: { taskId: newTaskId } })
				}
			/>
		</div>
	);
}
