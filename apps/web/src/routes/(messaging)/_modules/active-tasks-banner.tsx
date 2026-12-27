"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Loader2, RefreshCw, RotateCcw, Square, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import type { AgentTaskSummary } from "@tsukaima/contracts";
import { Button } from "@tsukaima/ui/components/motion/button";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc } from "@/lib/api";
import {
	ACTIVE_AGENT_TASK_STATUSES,
	agentTaskStatusLabel,
	agentTaskStatusTone,
	formatTaskElapsed,
	isAgentTaskCancellable,
	isAgentTaskTicking,
} from "@/lib/agent-task-display";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { ConfirmDialog } from "../../_modules/ui/confirm-dialog";
import { TaskInputCard } from "../../_modules/ui/task-input-card";

const BANNER_STATUSES = [...ACTIVE_AGENT_TASK_STATUSES];

function TaskOutputTail({ taskId }: { readonly taskId: string }) {
	const output = useQuery(
		orpc.admin.tasks.output.queryOptions({ input: { limit: 8_192, offset: 0, taskId } }),
	);
	if (output.isPending) {
		return <p className="py-1 font-mono text-[11px] text-muted-foreground">{m.loading()}</p>;
	}
	if (output.isError) return <p className="py-1 text-[11px] text-destructive">{output.error.message}</p>;
	const page = output.data;
	return (
		<div className="mt-1.5 rounded-sm border border-border bg-sunk p-2">
			<div className="mb-1 flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
				<span className="font-mono tabular-nums">
					{m.agent_tasks_output_bytes({
						shown: String(page.content.length),
						total: String(page.totalBytes),
					})}
				</span>
				<button
					type="button"
					onClick={() => void output.refetch()}
					aria-label={m.agent_tasks_action_refresh()}
					className="inline-flex cursor-pointer items-center gap-1 hover:text-ink"
				>
					<RefreshCw className={cn("size-3", output.isFetching && "animate-spin")} />
				</button>
			</div>
			{page.content.length === 0 ? (
				<p className="text-[11px] text-muted-foreground">{m.agent_tasks_output_empty()}</p>
			) : (
				<pre className="max-h-40 overflow-auto font-mono text-[11px] leading-4 whitespace-pre-wrap break-all text-ink">
					{page.content}
				</pre>
			)}
		</div>
	);
}

function ActiveTaskRow({
	expanded,
	now,
	onInvalidate,
	onToggleOutput,
	task,
}: {
	readonly expanded: boolean;
	readonly now: number;
	readonly onInvalidate: () => Promise<void>;
	readonly onToggleOutput: () => void;
	readonly task: AgentTaskSummary;
}) {
	const toast = useToast();
	const [cancelOpen, setCancelOpen] = useState(false);
	const cancel = useMutation(
		orpc.admin.tasks.cancel.mutationOptions({
			onError: (error) =>
				toast.error(m.agent_tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				setCancelOpen(false);
				toast.success(m.agent_tasks_cancelled());
				await onInvalidate();
			},
		}),
	);
	const retry = useMutation(
		orpc.admin.tasks.retry.mutationOptions({
			onError: (error) =>
				toast.error(m.agent_tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.agent_tasks_retried());
				await onInvalidate();
			},
		}),
	);
	const progress = task.progress;
	const hasRatio =
		progress !== null &&
		typeof progress.current === "number" &&
		typeof progress.total === "number" &&
		progress.total > 0;
	const pct = hasRatio
		? Math.min(
				100,
				Math.max(0, Math.round(((progress.current ?? 0) / (progress.total ?? 1)) * 100)),
			)
		: null;

	return (
		<div className="py-1.5 first:pt-0 last:pb-0">
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
				{task.status === "running" || task.status === "queued" ? (
					<Loader2
						aria-hidden="true"
						className="size-3 shrink-0 animate-spin text-emerald-600 dark:text-emerald-400"
					/>
				) : (
					<TriangleAlert
						aria-hidden="true"
						className="size-3 shrink-0 text-amber-600 dark:text-amber-400"
					/>
				)}
				<span className="min-w-0 truncate font-mono font-medium text-ink">{task.toolName}</span>
				<span
					className={cn(
						"shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium",
						agentTaskStatusTone(task.status),
					)}
				>
					{agentTaskStatusLabel(task.status)}
				</span>
				<span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
					{formatTaskElapsed(task.startedAtMs, task.createdAtMs, task.completedAtMs, now)}
				</span>
				{hasRatio ? (
					<span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
						{progress.current}/{progress.total}
					</span>
				) : null}
				{progress?.message ? (
					<span className="min-w-0 flex-1 truncate text-muted-foreground">{progress.message}</span>
				) : (
					<span className="flex-1" />
				)}
				<div className="flex shrink-0 items-center gap-1">
					<button
						type="button"
						aria-expanded={expanded}
						onClick={onToggleOutput}
						className="inline-flex cursor-pointer items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-hover hover:text-ink"
					>
						<ChevronDown className={cn("size-3 transition-transform", expanded && "rotate-180")} />
						{expanded ? m.agent_tasks_action_hide_output() : m.agent_tasks_action_output()}
					</button>
					{isAgentTaskCancellable(task.status) ? (
						<Button
							type="button"
							size="xs"
							variant="ghost"
							disabled={cancel.isPending}
							onClick={() => setCancelOpen(true)}
							className="h-6 gap-1 px-1.5 text-[10px] text-destructive hover:text-destructive"
						>
							<Square aria-hidden="true" className="size-2.5" />
							{m.agent_tasks_action_cancel()}
						</Button>
					) : null}
					{task.canRetry ? (
						<Button
							type="button"
							size="xs"
							variant="ghost"
							disabled={retry.isPending}
							onClick={() => retry.mutate({ taskId: task.id })}
							className="h-6 gap-1 px-1.5 text-[10px]"
						>
							<RotateCcw aria-hidden="true" className="size-2.5" />
							{m.agent_tasks_action_retry()}
						</Button>
					) : null}
				</div>
			</div>
			{pct !== null ? (
				<div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-sunk">
					<div
						className="h-full rounded-full bg-primary transition-all"
						style={{ width: `${pct}%` }}
					/>
				</div>
			) : null}
			{task.status === "waiting_input" && task.inputRequest !== null ? (
				<TaskInputCard compact task={task} onSubmitted={onInvalidate} />
			) : null}
			{expanded ? <TaskOutputTail taskId={task.id} /> : null}
			<ConfirmDialog
				open={cancelOpen}
				onOpenChange={setCancelOpen}
				title={m.agent_tasks_action_cancel()}
				description={m.agent_tasks_cancel_confirm()}
				actionLabel={m.agent_tasks_action_cancel()}
				loading={cancel.isPending}
				onConfirm={() => cancel.mutate({ taskId: task.id })}
			/>
		</div>
	);
}

export function ActiveTasksBanner({ sessionId }: { readonly sessionId: string }) {
	const queryClient = useQueryClient();
	const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
	const query = useQuery(
		orpc.admin.tasks.list.queryOptions({
			input: { limit: 10, sessionId, statuses: BANNER_STATUSES },
		}),
	);
	const tasks = query.data?.tasks ?? [];
	const hasTicking = tasks.some((task) => isAgentTaskTicking(task.status));
	const [now, setNow] = useState(() => Date.now());

	useEffect(() => {
		if (!hasTicking) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1_000);
		return () => clearInterval(timer);
	}, [hasTicking]);

	if (tasks.length === 0) return null;

	const invalidate = async () => {
		await queryClient.invalidateQueries({ queryKey: orpc.admin.tasks.key() });
	};
	const toggleOutput = (taskId: string) => {
		setExpandedIds((current) => {
			const next = new Set(current);
			if (next.has(taskId)) next.delete(taskId);
			else next.add(taskId);
			return next;
		});
	};

	return (
		<section
			aria-label={m.agent_tasks_banner_label()}
			aria-live="polite"
			className="mx-auto w-full max-w-4xl shrink-0 px-3 pt-2 pb-1 sm:px-5"
		>
			<div className="divide-y divide-border rounded-lg border border-border bg-card px-3 py-2">
				{tasks.map((task) => (
					<ActiveTaskRow
						key={task.id}
						expanded={expandedIds.has(task.id)}
						now={now}
						task={task}
						onInvalidate={invalidate}
						onToggleOutput={() => toggleOutput(task.id)}
					/>
				))}
			</div>
		</section>
	);
}
