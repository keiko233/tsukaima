"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, RotateCcw, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { AgentTaskSummary } from "@tsukaima/contracts";
import {
	Button,
	CodeBlock,
	ConfirmDialog,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	ErrorState,
	IconButton,
	Meter,
	Spinner,
	StatusBadge,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import {
	ACTIVE_AGENT_TASK_STATUSES,
	agentTaskStatusLabel,
	formatTaskElapsed,
	isAgentTaskCancellable,
	isAgentTaskTicking,
} from "@/lib/agent-task-display";
import { statusFromAgentTask } from "@/lib/status";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { TaskInputCard } from "../../_modules/ui/task-input-card";

const BANNER_STATUSES = [...ACTIVE_AGENT_TASK_STATUSES];

function TaskOutputTail({ taskId }: { readonly taskId: string }) {
	const output = useQuery(
		orpc.admin.tasks.output.queryOptions({ input: { limit: 8_192, offset: 0, taskId } }),
	);
	if (output.isPending) {
		return <Spinner size={14} label={m.loading()} showLabel />;
	}
	if (output.isError) {
		return (
			<ErrorState
				variant="row"
				title={output.error.message}
				onRetry={() => void output.refetch()}
			/>
		);
	}
	const page = output.data;
	return (
		<div className="mt-2 space-y-1.5">
			<div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
				<span className="tabular-nums">
					{m.agent_tasks_output_bytes({
						shown: String(page.content.length),
						total: String(page.totalBytes),
					})}
				</span>
				<IconButton
					size="sm"
					label={m.agent_tasks_action_refresh()}
					loading={output.isFetching}
					icon={<RefreshCw aria-hidden="true" />}
					onClick={() => void output.refetch()}
				/>
			</div>
			{page.content.length === 0 ? (
				<p className="text-xs text-muted-foreground">{m.agent_tasks_output_empty()}</p>
			) : (
				<CodeBlock code={page.content} maxHeight={160} />
			)}
		</div>
	);
}

function BackgroundTaskRow({
	task,
	now,
	expanded,
	onToggleOutput,
	onInvalidate,
}: {
	readonly task: AgentTaskSummary;
	readonly now: number;
	readonly expanded: boolean;
	readonly onToggleOutput: () => void;
	readonly onInvalidate: () => Promise<void>;
}) {
	const toast = useToast();
	const { disconnected } = useConnection();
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

	const statusSpec = statusFromAgentTask(task.status);
	const progress = task.progress;
	const hasTotal =
		progress !== null &&
		typeof progress.current === "number" &&
		typeof progress.total === "number" &&
		progress.total > 0;

	return (
		<div className="space-y-2 py-2.5 first:pt-0 last:pb-0">
			<div className="flex flex-wrap items-center gap-2 text-sm">
				<span className="min-w-0 truncate font-mono font-medium text-ink">{task.toolName}</span>
				<StatusBadge
					state={statusSpec.state}
					label={statusSpec.label ?? agentTaskStatusLabel(task.status)}
				/>
				<span className="shrink-0 text-xs text-muted-foreground tabular-nums">
					{formatTaskElapsed(task.startedAtMs, task.createdAtMs, task.completedAtMs, now)}
				</span>
				<span className="flex-1" />
				<Button size="sm" variant="ghost" onClick={onToggleOutput}>
					{expanded ? m.agent_tasks_action_hide_output() : m.agent_tasks_action_output()}
				</Button>
				{isAgentTaskCancellable(task.status) ? (
					<Button
						size="sm"
						variant="danger"
						disabled={disconnected || cancel.isPending}
						leadingIcon={<Square aria-hidden="true" />}
						onClick={() => setCancelOpen(true)}
					>
						{m.agent_tasks_action_cancel()}
					</Button>
				) : null}
				{task.canRetry ? (
					<Button
						size="sm"
						variant="secondary"
						disabled={disconnected || retry.isPending}
						leadingIcon={<RotateCcw aria-hidden="true" />}
						onClick={() => retry.mutate({ taskId: task.id })}
					>
						{m.agent_tasks_action_retry()}
					</Button>
				) : null}
			</div>
			{hasTotal ? (
				<div className="space-y-1">
					<Meter
						label={task.toolName}
						value={progress.current ?? 0}
						max={progress.total ?? 1}
						size={4}
					/>
					<div className="flex items-center justify-between text-xs text-muted-foreground tabular-nums">
						<span>{progress.message ?? ""}</span>
						<span>
							{progress.current}/{progress.total}
						</span>
					</div>
				</div>
			) : progress?.message ? (
				<p className="text-xs text-muted-foreground">{progress.message}</p>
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
				confirmLabel={m.agent_tasks_action_cancel()}
				loading={cancel.isPending}
				confirmDisabled={disconnected}
				onConfirm={() => cancel.mutate({ taskId: task.id })}
			/>
		</div>
	);
}

/**
 * Returns whether the background tasks disclosure should auto-open for newly waiting tasks (C12).
 * Mutates `seenWaitingIds` to remember ids that have already triggered an auto-open and forgets
 * ids that are no longer waiting.
 */
export function detectNewlyWaitingTask(
	waitingIds: readonly string[],
	seenWaitingIds: Set<string>,
): boolean {
	const currentSet = new Set(waitingIds);
	for (const id of seenWaitingIds) {
		if (!currentSet.has(id)) seenWaitingIds.delete(id);
	}
	let hasNew = false;
	for (const id of waitingIds) {
		if (!seenWaitingIds.has(id)) {
			seenWaitingIds.add(id);
			hasNew = true;
		}
	}
	return hasNew;
}

export function ChatsBackgroundTasks({ sessionId }: { readonly sessionId: string }) {
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
	const seenWaitingIdsRef = useRef<Set<string>>(new Set());
	const query = useQuery(
		orpc.admin.tasks.list.queryOptions({
			input: { limit: 10, sessionId, statuses: BANNER_STATUSES },
		}),
	);
	const tasks = query.data?.tasks ?? [];
	const waitingTasks = tasks.filter((task) => task.status === "waiting_input");
	const waitingCount = waitingTasks.length;
	const waitingKey = waitingTasks.map((task) => task.id).join(",");
	const hasTicking = tasks.some((task) => isAgentTaskTicking(task.status));
	const [now, setNow] = useState(() => Date.now());

	useEffect(() => {
		const ids = waitingKey.length === 0 ? [] : waitingKey.split(",");
		if (detectNewlyWaitingTask(ids, seenWaitingIdsRef.current)) {
			setOpen(true);
		}
	}, [waitingKey]);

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
			className="shrink-0 border-t border-border bg-sidebar"
		>
			<div className="mx-auto w-full max-w-transcript px-6 py-2 max-md:px-4">
				<Disclosure open={open} onOpenChange={setOpen}>
					<DisclosureTrigger className="flex w-full items-center gap-2 rounded-md py-1 text-start text-sm text-ink-soft hover:text-ink">
						<span>{m.chats_tasks_summary({ count: tasks.length })}</span>
						{waitingCount > 0 ? (
							<StatusBadge state="wait" label={m.chats_tasks_waiting({ count: waitingCount })} />
						) : null}
					</DisclosureTrigger>
					<DisclosurePanel className="divide-y divide-border pt-2">
						{tasks.map((task) => (
							<BackgroundTaskRow
								key={task.id}
								task={task}
								now={now}
								expanded={expandedIds.has(task.id)}
								onToggleOutput={() => toggleOutput(task.id)}
								onInvalidate={invalidate}
							/>
						))}
					</DisclosurePanel>
				</Disclosure>
			</div>
		</section>
	);
}
