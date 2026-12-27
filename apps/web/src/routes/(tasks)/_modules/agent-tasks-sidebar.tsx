"use client";

import { useQuery } from "@tanstack/react-query";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@tsukaima/ui";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { Activity, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import {
	AGENT_TASK_DRIVERS,
	type AgentTaskDriver,
	type AgentTaskStatus,
} from "@tsukaima/contracts";
import { Button } from "@tsukaima/ui/components/motion/button";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc } from "@/lib/api";
import {
	agentTaskDriverLabel,
	agentTaskStatusLabel,
	agentTaskStatusTone,
	formatTaskElapsed,
	isAgentTaskTicking,
	resolveTasksTab,
	type TasksTab,
} from "@/lib/agent-task-display";
import { m } from "@/paraglide/messages";
import { TasksSidebar } from "./tasks-page";

type TasksLocationSearch = {
	readonly driver?: AgentTaskDriver;
	readonly sessionId?: string;
	readonly status?: AgentTaskStatus;
	readonly tab?: TasksTab;
	readonly taskId?: string;
};

const STATUS_FILTERS: readonly (AgentTaskStatus | "all")[] = [
	"all",
	"running",
	"waiting_input",
	"uncertain",
	"failed",
	"completed",
];

export function AgentTasksSidebar({ onNavigate }: { readonly onNavigate: () => void }) {
	const navigate = useNavigate();
	const search = useRouterState({ select: (s) => s.location.search as TasksLocationSearch });
	const query = useQuery(
		orpc.admin.tasks.list.queryOptions({
			input: {
				limit: 100,
				...(search.sessionId ? { sessionId: search.sessionId } : {}),
				...(search.driver ? { driver: search.driver } : {}),
				...(search.status ? { statuses: [search.status] } : {}),
			},
		}),
	);
	const tasks = query.data?.tasks ?? [];
	const hasTicking = tasks.some((t) => isAgentTaskTicking(t.status));
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!hasTicking) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1_000);
		return () => clearInterval(timer);
	}, [hasTicking]);

	const patchSearch = (
		patch: Partial<Pick<TasksLocationSearch, "driver" | "status" | "taskId">>,
	) => {
		const driver = "driver" in patch ? patch.driver : search.driver;
		const status = "status" in patch ? patch.status : search.status;
		const taskId = "taskId" in patch ? patch.taskId : search.taskId;
		void navigate({
			to: "/tasks",
			search: {
				tab: "live",
				...(search.sessionId ? { sessionId: search.sessionId } : {}),
				...(driver ? { driver } : {}),
				...(status ? { status } : {}),
				...(taskId ? { taskId } : {}),
			},
		});
	};

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="shrink-0 space-y-2 px-2.5 pt-2 pb-1.5">
				<div className="flex items-center justify-between gap-2">
					<span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink">
						<Activity aria-hidden="true" className="size-3.5 text-muted-foreground" />
						{m.agent_tasks_title()}
					</span>
					<button
						type="button"
						onClick={() => void query.refetch()}
						aria-label={m.agent_tasks_action_refresh()}
						className="rounded-sm p-1 text-muted-foreground hover:bg-hover hover:text-ink"
					>
						<RefreshCw className={cn("size-3.5", query.isFetching && "animate-spin")} />
					</button>
				</div>
				<div className="flex flex-wrap gap-0.5">
					{STATUS_FILTERS.map((status) => (
						<Button
							key={status}
							type="button"
							size="xs"
							variant={
								(status === "all" ? !search.status : search.status === status)
									? "secondary"
									: "ghost"
							}
							onClick={() => patchSearch({ status: status === "all" ? undefined : status })}
							className="h-6 rounded-md px-2 text-xs"
						>
							{status === "all" ? m.agent_tasks_filter_all() : agentTaskStatusLabel(status)}
						</Button>
					))}
				</div>
				<Select value={search.driver ?? "all"} onValueChange={(v) =>
						patchSearch({ driver: v === "all" ? undefined : (v as AgentTaskDriver) })}>
					<SelectTrigger aria-label={m.agent_tasks_filter_driver()}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{([
						{ label: m.agent_tasks_filter_all_drivers(), value: "all" },
						...AGENT_TASK_DRIVERS.map((d) => ({ label: agentTaskDriverLabel(d), value: d })),
					]).map((option) => (
							<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
								{option.label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>
			<div
				role="list"
				aria-label={m.agent_tasks_title()}
				className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3"
			>
				{query.isPending ? (
					<div className="px-2 py-4 text-xs text-muted-foreground">{m.loading()}</div>
				) : query.isError ? (
					<div className="px-2 py-4 text-xs text-destructive">{m.agent_tasks_load_failed()}</div>
				) : tasks.length === 0 ? (
					<div className="px-2 py-4 text-xs text-muted-foreground">{m.agent_tasks_empty()}</div>
				) : (
					tasks.map((task) => {
						const active = search.taskId === task.id;
						return (
							<button
								key={task.id}
								type="button"
								aria-current={active ? "page" : undefined}
								onClick={() => {
									onNavigate();
									patchSearch({ taskId: task.id });
								}}
								className={cn(
									"mb-0.5 flex w-full min-w-0 cursor-pointer flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left outline-none transition-colors",
									active ? "bg-line2 text-ink" : "text-ink hover:bg-hover",
								)}
							>
								<span className="flex min-w-0 items-center justify-between gap-2">
									<span className="min-w-0 truncate font-mono text-xs font-medium text-ink">
										{task.toolName}
									</span>
									<span
										className={cn(
											"shrink-0 rounded-sm px-1 py-0.5 text-xs font-medium",
											agentTaskStatusTone(task.status),
										)}
									>
										{agentTaskStatusLabel(task.status)}
									</span>
								</span>
								<span className="flex items-center justify-between gap-2 font-mono text-xs text-muted-foreground">
									<span className="truncate">{agentTaskDriverLabel(task.driver)}</span>
									<span className="shrink-0 tabular-nums">
										{formatTaskElapsed(task.startedAtMs, task.createdAtMs, task.completedAtMs, now)}
									</span>
								</span>
							</button>
						);
					})
				)}
			</div>
		</div>
	);
}

export function TasksUnifiedSidebar({
	onNavigate,
	selectedId,
}: {
	readonly onNavigate: () => void;
	readonly selectedId?: string | undefined;
}) {
	const navigate = useNavigate();
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const search = useRouterState({ select: (s) => s.location.search as TasksLocationSearch });
	const activeTab = resolveTasksTab(pathname, search.tab);
	const switchTab = (tab: TasksTab) =>
		void navigate({
			to: "/tasks",
			search: { ...(search.sessionId ? { sessionId: search.sessionId } : {}), tab },
		});
	const tabClass = (tab: TasksTab) =>
		cn(
			"cursor-pointer rounded-sm px-2 py-1 text-xs font-medium transition-colors",
			activeTab === tab
				? "bg-background text-ink shadow-raised"
				: "text-muted-foreground hover:text-ink",
		);
	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="shrink-0 border-b border-border px-2.5 pt-2 pb-1.5">
				<div className="grid grid-cols-2 gap-1 rounded-md bg-sunk p-0.5">
					<button type="button" onClick={() => switchTab("live")} className={tabClass("live")}>
						{m.agent_tasks_tab_live_short()}
					</button>
					<button
						type="button"
						onClick={() => switchTab("schedules")}
						className={tabClass("schedules")}
					>
						{m.agent_tasks_tab_schedules_short()}
					</button>
				</div>
			</div>
			{activeTab === "live" ? (
				<AgentTasksSidebar onNavigate={onNavigate} />
			) : (
				<TasksSidebar onNavigate={onNavigate} {...(selectedId ? { selectedId } : {})} />
			)}
		</div>
	);
}
