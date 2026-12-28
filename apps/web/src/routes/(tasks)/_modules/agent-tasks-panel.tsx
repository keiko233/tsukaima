"use client";

import { useQuery } from "@tanstack/react-query";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@tsukaima/ui";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@tsukaima/ui";
import {
	AGENT_TASK_DRIVERS,
	AGENT_TASK_STATUSES,
	type AgentTaskDriver,
	type AgentTaskLinkedAgentProjection,
	type AgentTaskStatus,
} from "@tsukaima/contracts";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc } from "@/lib/api";
import {
	agentTaskDriverLabel,
	agentTaskStatusLabel,
	agentTaskStatusTone,
	formatTaskElapsed,
	isAgentTaskTicking,
	type TasksTab,
} from "@/lib/agent-task-display";
import { m } from "@/paraglide/messages";
import { useShellNavigation } from "../../_modules/shell/shell-navigation";
import { AgentTaskDetail } from "./agent-task-detail";

export function TasksTabBar({
	activeTab,
	sessionId,
}: {
	readonly activeTab: TasksTab;
	readonly sessionId?: string | undefined;
}) {
	const navigate = useNavigate();
	const go = (tab: TasksTab) => {
		void navigate({
			search: {
				...(sessionId === undefined ? {} : { sessionId }),
				tab,
			},
			to: "/tasks",
		});
	};
	return (
		<div className="shrink-0 border-b border-border bg-background px-4 sm:px-5">
			<div className="mx-auto flex w-full max-w-5xl items-center gap-1 pt-2" role="tablist">
				<button
					type="button"
					role="tab"
					aria-selected={activeTab === "live"}
					onClick={() => go("live")}
					className={cn(
						"cursor-pointer border-b-2 px-3 pb-2 text-sm font-medium transition-colors",
						activeTab === "live"
							? "border-ink text-ink"
							: "border-transparent text-muted-foreground hover:text-ink",
					)}
				>
					{m.agent_tasks_tab_live()}
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={activeTab === "schedules"}
					onClick={() => go("schedules")}
					className={cn(
						"cursor-pointer border-b-2 px-3 pb-2 text-sm font-medium transition-colors",
						activeTab === "schedules"
							? "border-ink text-ink"
							: "border-transparent text-muted-foreground hover:text-ink",
					)}
				>
					{m.agent_tasks_tab_schedules()}
				</button>
			</div>
		</div>
	);
}

function linkedKindLabel(kind: AgentTaskLinkedAgentProjection["kind"]): string {
	switch (kind) {
		case "workspace":
			return m.agent_tasks_linked_workspace();
		case "goal":
			return m.agent_tasks_linked_goal();
		case "subagent":
			return m.agent_tasks_linked_subagent();
	}
}

function LinkedAgentRow({ agent }: { readonly agent: AgentTaskLinkedAgentProjection }) {
	const content = (
		<>
			<span className="shrink-0 rounded-sm bg-sunk px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
				{linkedKindLabel(agent.kind)}
			</span>
			<span className="min-w-0 flex-1 truncate text-xs font-medium text-ink">
				{agent.title}
			</span>
			<span className="shrink-0 font-mono text-xs text-muted-foreground">{agent.status}</span>
		</>
	);
	if (agent.kind === "workspace") {
		return (
			<Link
				to="/workspace/$sessionId"
				params={{ sessionId: agent.sessionId }}
				className="flex items-center gap-2 rounded-md px-2.5 py-1.5 hover:bg-hover"
			>
				{content}
			</Link>
		);
	}
	if (agent.kind === "goal") {
		return (
			<Link
				to="/tasks/goals/$goalId"
				params={{ goalId: agent.id }}
				className="flex items-center gap-2 rounded-md px-2.5 py-1.5 hover:bg-hover"
			>
				{content}
			</Link>
		);
	}
	return (
		<Link
			to="/chat/$sessionId"
			params={{ sessionId: agent.sessionId }}
			className="flex items-center gap-2 rounded-md px-2.5 py-1.5 hover:bg-hover"
		>
			{content}
		</Link>
	);
}

export function AgentTasksPanel() {
	const navigate = useNavigate();
	const { mobile, showSidebar } = useShellNavigation();
	const search = useSearch({ strict: false }) as {
		driver?: AgentTaskDriver;
		sessionId?: string;
		status?: AgentTaskStatus;
		taskId?: string;
	};
	const query = useQuery(
		orpc.admin.tasks.list.queryOptions({
			input: {
				includeLinkedAgents: true,
				limit: 100,
				...(search.sessionId === undefined ? {} : { sessionId: search.sessionId }),
				...(search.driver === undefined ? {} : { driver: search.driver }),
				...(search.status === undefined ? {} : { statuses: [search.status] }),
			},
		}),
	);
	const tasks = query.data?.tasks ?? [];
	const linkedAgents = query.data?.linkedAgents ?? [];
	const hasTicking = tasks.some((task) => isAgentTaskTicking(task.status));
	const [now, setNow] = useState(() => Date.now());

	useEffect(() => {
		if (!hasTicking) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1_000);
		return () => clearInterval(timer);
	}, [hasTicking]);

	const updateSearch = (patch: {
		driver?: AgentTaskDriver | undefined;
		status?: AgentTaskStatus | undefined;
		taskId?: string | undefined;
	}) => {
		const nextDriver = "driver" in patch ? patch.driver : search.driver;
		const nextStatus = "status" in patch ? patch.status : search.status;
		const nextTaskId = "taskId" in patch ? patch.taskId : search.taskId;
		void navigate({
			search: {
				...(search.sessionId === undefined ? {} : { sessionId: search.sessionId }),
				tab: "live",
				...(nextDriver === undefined ? {} : { driver: nextDriver }),
				...(nextStatus === undefined ? {} : { status: nextStatus }),
				...(nextTaskId === undefined ? {} : { taskId: nextTaskId }),
			},
			to: "/tasks",
		});
	};

	const selectedTaskId = search.taskId ?? tasks[0]?.id;

	return (
		<div className="mx-auto flex w-full max-w-5xl flex-col gap-5 px-4 py-5 sm:px-5">
			{mobile ? (
				<Button
					className="-ml-2 self-start"
					leadingIcon={<ArrowLeft aria-hidden="true" />}
					onClick={showSidebar}
					size="sm"
					variant="ghost"
				>
					{m.shell_nav_tasks()}
				</Button>
			) : null}
			<div className="flex flex-wrap items-center gap-2">
				<h1 className="text-xl font-semibold text-ink">{m.agent_tasks_title()}</h1>
				<div className="ms-auto flex flex-wrap items-center gap-2">
					<div className="w-36">
						<Select value={search.status ?? "all"} onValueChange={(value) =>
								updateSearch({
									status: value === "all" ? undefined : (value as AgentTaskStatus),
								})}>
							<SelectTrigger aria-label={m.agent_tasks_filter_status()}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{([
								{ label: m.agent_tasks_filter_all(), value: "all" },
								...AGENT_TASK_STATUSES.map((status) => ({
									label: agentTaskStatusLabel(status),
									value: status,
								})),
							]).map((option) => (
									<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
										{option.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
					<div className="w-36">
						<Select value={search.driver ?? "all"} onValueChange={(value) =>
								updateSearch({
									driver: value === "all" ? undefined : (value as AgentTaskDriver),
								})}>
							<SelectTrigger aria-label={m.agent_tasks_filter_driver()}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{([
								{ label: m.agent_tasks_filter_all_drivers(), value: "all" },
								...AGENT_TASK_DRIVERS.map((driver) => ({
									label: agentTaskDriverLabel(driver),
									value: driver,
								})),
							]).map((option) => (
									<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
										{option.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
					<button
						type="button"
						onClick={() => void query.refetch()}
						aria-label={m.agent_tasks_action_refresh()}
						className="grid size-8 place-items-center rounded-md border border-border text-muted-foreground hover:bg-hover hover:text-ink"
					>
						<RefreshCw className={cn("size-3.5", query.isFetching && "animate-spin")} />
					</button>
				</div>
			</div>

			{linkedAgents.length > 0 ? (
				<section className="rounded-xl border border-border bg-card p-3">
					<h2 className="mb-1.5 text-xs font-medium text-muted-foreground">
						{m.agent_tasks_linked_heading()}
					</h2>
					<div className="divide-y divide-border">
						{linkedAgents.map((agent) => (
							<LinkedAgentRow key={`${agent.kind}:${agent.id}`} agent={agent} />
						))}
					</div>
				</section>
			) : null}

			{query.isPending ? (
				<p className="text-sm text-muted-foreground">{m.loading()}</p>
			) : query.isError ? (
				<p className="text-sm text-destructive">{m.agent_tasks_load_failed()}</p>
			) : tasks.length === 0 && selectedTaskId === undefined ? (
				<div className="rounded-xl border border-dashed border-border py-10 text-center">
					<p className="text-base font-semibold text-ink">{m.agent_tasks_empty_title()}</p>
					<p className="mt-1 text-xs text-muted-foreground">{m.agent_tasks_empty()}</p>
				</div>
			) : (
				<div className="grid gap-5 lg:grid-cols-[minmax(0,260px)_minmax(0,1fr)]">
					<div className="divide-y divide-border self-start rounded-xl border border-border">
						{tasks.map((task) => {
							const active = selectedTaskId === task.id;
							return (
								<button
									key={task.id}
									type="button"
									aria-current={active ? "true" : undefined}
									onClick={() => updateSearch({ taskId: task.id })}
									className={cn(
										"flex w-full cursor-pointer flex-col gap-1 px-3 py-2.5 text-left transition-colors",
										active ? "bg-line2" : "hover:bg-hover",
									)}
								>
									<div className="flex items-center justify-between gap-2">
										<span className="min-w-0 truncate font-mono text-xs font-medium text-ink">
											{task.toolName}
										</span>
										<span
											className={cn(
												"shrink-0 rounded-sm px-1.5 py-0.5 text-xs font-medium",
												agentTaskStatusTone(task.status),
											)}
										>
											{agentTaskStatusLabel(task.status)}
										</span>
									</div>
									<div className="flex items-center justify-between gap-2 font-mono text-xs text-muted-foreground">
										<span className="truncate">{agentTaskDriverLabel(task.driver)}</span>
										<span className="shrink-0 tabular-nums">
											{formatTaskElapsed(
												task.startedAtMs,
												task.createdAtMs,
												task.completedAtMs,
												now,
											)}
										</span>
									</div>
								</button>
							);
						})}
					</div>
					<div className="min-w-0">
						{selectedTaskId === undefined ? (
							<p className="py-6 text-xs text-muted-foreground">
								{m.agent_tasks_select_hint()}
							</p>
						) : (
							<AgentTaskDetail
								taskId={selectedTaskId}
								onRetried={(newTaskId) => updateSearch({ taskId: newTaskId })}
							/>
						)}
					</div>
				</div>
			)}
		</div>
	);
}
