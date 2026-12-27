"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ExternalLink, RefreshCw, RotateCcw, Square } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@tsukaima/ui/components/motion/button";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc } from "@/lib/api";
import {
	agentTaskDriverLabel,
	agentTaskEventKindLabel,
	agentTaskStatusLabel,
	agentTaskStatusTone,
	formatJsonBlock,
	formatTaskElapsed,
	isAgentTaskCancellable,
	isAgentTaskTicking,
} from "@/lib/agent-task-display";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { formatDateTime } from "../../_modules/lib/format";
import { ConfirmDialog } from "../../_modules/ui/confirm-dialog";
import { TaskInputCard } from "../../_modules/ui/task-input-card";

const OUTPUT_PAGE_LIMIT = 8_192;

function TaskOutputViewer({ taskId }: { readonly taskId: string }) {
	const [chunks, setChunks] = useState<string>("");
	const [offset, setOffset] = useState(0);
	const output = useQuery(
		orpc.admin.tasks.output.queryOptions({
			input: { limit: OUTPUT_PAGE_LIMIT, offset, taskId },
		}),
	);

	useEffect(() => {
		setChunks("");
		setOffset(0);
	}, [taskId]);

	useEffect(() => {
		const page = output.data;
		if (page === undefined || page.taskId !== taskId) return;
		if (page.offset === 0) setChunks(page.content);
		else if (page.offset === offset && page.content.length > 0) {
			setChunks((current) => current + page.content);
		}
	}, [offset, output.data, taskId]);

	const page = output.data;
	return (
		<section className="space-y-2">
			<div className="flex items-center justify-between gap-2">
				<h3 className="text-[12px] font-medium text-muted-foreground">
					{m.agent_tasks_action_output()}
				</h3>
				<div className="flex items-center gap-2 text-[11px] text-muted-foreground">
					{page !== undefined ? (
						<span className="font-mono tabular-nums">
							{m.agent_tasks_output_bytes({
								shown: String(chunks.length),
								total: String(page.totalBytes),
							})}
						</span>
					) : null}
					{page?.truncated ? (
						<span className="rounded bg-warning-soft px-1.5 py-0.5 text-[10px] text-warning">
							{m.agent_tasks_output_truncated()}
						</span>
					) : null}
					<button
						type="button"
						onClick={() => void output.refetch()}
						aria-label={m.agent_tasks_action_refresh()}
						className="rounded p-1 hover:bg-hover hover:text-ink"
					>
						<RefreshCw className={cn("size-3", output.isFetching && "animate-spin")} />
					</button>
				</div>
			</div>
			{output.isPending && chunks.length === 0 ? (
				<p className="text-[12px] text-muted-foreground">{m.loading()}</p>
			) : output.isError ? (
				<p className="text-[12px] text-destructive">{output.error.message}</p>
			) : chunks.length === 0 ? (
				<p className="rounded-lg border border-border bg-sidebar px-3 py-2.5 text-[12px] text-muted-foreground">
					{m.agent_tasks_output_empty()}
				</p>
			) : (
				<div className="rounded-lg border border-border bg-sidebar p-3">
					<pre className="max-h-72 overflow-auto font-mono text-[11px] leading-5 whitespace-pre-wrap break-all text-ink">
						{chunks}
					</pre>
					{page?.hasMore && page.nextOffset !== null ? (
						<div className="mt-2 flex justify-end">
							<Button
								type="button"
								size="xs"
								variant="outline"
								disabled={output.isFetching}
								onClick={() => setOffset(page.nextOffset ?? 0)}
							>
								{m.agent_tasks_action_load_more()}
							</Button>
						</div>
					) : null}
				</div>
			)}
		</section>
	);
}

export function AgentTaskDetail({
	onRetried,
	taskId,
}: {
	readonly onRetried?: (newTaskId: string) => void;
	readonly taskId: string;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const [cancelOpen, setCancelOpen] = useState(false);
	const detail = useQuery(orpc.admin.tasks.get.queryOptions({ input: { taskId } }));
	const events = useQuery(orpc.admin.tasks.events.queryOptions({ input: { limit: 200, taskId } }));
	const task = detail.data ?? null;
	const ticking = task !== null && isAgentTaskTicking(task.status);
	const [now, setNow] = useState(() => Date.now());

	useEffect(() => {
		if (!ticking) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1_000);
		return () => clearInterval(timer);
	}, [ticking]);

	const invalidate = async () => {
		await queryClient.invalidateQueries({ queryKey: orpc.admin.tasks.key() });
	};

	const cancel = useMutation(
		orpc.admin.tasks.cancel.mutationOptions({
			onError: (error) =>
				toast.error(m.agent_tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				setCancelOpen(false);
				toast.success(m.agent_tasks_cancelled());
				await invalidate();
			},
		}),
	);

	const retry = useMutation(
		orpc.admin.tasks.retry.mutationOptions({
			onError: (error) =>
				toast.error(m.agent_tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async (created) => {
				toast.success(m.agent_tasks_retried());
				await invalidate();
				onRetried?.(created.id);
			},
		}),
	);

	if (detail.isPending) {
		return <p className="py-6 text-[12px] text-muted-foreground">{m.loading()}</p>;
	}
	if (detail.isError) {
		return <p className="py-6 text-[12px] text-destructive">{detail.error.message}</p>;
	}
	if (task === null) {
		return <p className="py-6 text-[12px] text-muted-foreground">{m.agent_tasks_not_found()}</p>;
	}

	const sessionTo =
		task.ownerSurface === "workspace" ? "/workspace/$sessionId" : "/chat/$sessionId";
	const meta: [string, string][] = [
		[m.agent_tasks_meta_driver(), agentTaskDriverLabel(task.driver)],
		[m.agent_tasks_meta_surface(), task.ownerSurface],
		[m.agent_tasks_meta_side_effect(), task.sideEffect],
		[
			m.agent_tasks_meta_elapsed(),
			formatTaskElapsed(task.startedAtMs, task.createdAtMs, task.completedAtMs, now),
		],
		[m.agent_tasks_meta_wakeup(), task.wakeupPolicy],
		...(task.externalTaskId
			? [[m.agent_tasks_meta_external_id(), task.externalTaskId] as [string, string]]
			: []),
		...(task.parentTaskId
			? [[m.agent_tasks_meta_parent(), task.parentTaskId] as [string, string]]
			: []),
	];
	const hasArgs = Object.keys(task.argsSummary).length > 0;

	return (
		<div className="space-y-5">
			<div className="flex flex-wrap items-center gap-2 border-b border-border pb-3">
				<h2 className="min-w-0 truncate font-mono text-[15px] font-semibold text-ink">
					{task.toolName}
				</h2>
				<span
					className={cn(
						"shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium",
						agentTaskStatusTone(task.status),
					)}
				>
					{agentTaskStatusLabel(task.status)}
				</span>
				<span className="font-mono text-[11px] text-muted-foreground">{task.id}</span>
				<div className="ms-auto flex flex-wrap items-center gap-1.5">
					<Link
						to={sessionTo}
						params={{ sessionId: task.ownerSessionId }}
						className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12px] text-muted-foreground hover:text-ink"
					>
						<ExternalLink aria-hidden="true" className="size-3" />
						{m.agent_tasks_action_open_session()}
					</Link>
					{isAgentTaskCancellable(task.status) ? (
						<Button
							type="button"
							size="xs"
							variant="outline"
							disabled={cancel.isPending}
							onClick={() => setCancelOpen(true)}
							className="text-destructive"
						>
							<Square aria-hidden="true" className="size-3" />
							{m.agent_tasks_action_cancel()}
						</Button>
					) : null}
					{task.canRetry ? (
						<Button
							type="button"
							size="xs"
							disabled={retry.isPending}
							onClick={() => retry.mutate({ taskId: task.id })}
						>
							<RotateCcw aria-hidden="true" className="size-3" />
							{m.agent_tasks_action_retry()}
						</Button>
					) : null}
				</div>
			</div>

			{task.status === "waiting_input" && task.inputRequest !== null ? (
				<TaskInputCard task={task} onSubmitted={invalidate} />
			) : null}

			{task.errorMessage ? (
				<div className="rounded-lg border border-destructive bg-destructive-soft px-3 py-2 text-[12px] text-destructive">
					<span className="font-mono text-[11px] font-medium">
						{task.errorCode ?? m.agent_tasks_meta_error()}:{" "}
					</span>
					{task.errorMessage}
				</div>
			) : null}

			<dl className="flex flex-wrap gap-x-7 gap-y-2 text-[12px]">
				{meta.map(([label, value]) => (
					<div key={label} className="min-w-0">
						<dt className="text-[11px] text-muted-foreground">{label}</dt>
						<dd className="truncate font-mono text-ink tabular-nums">{value}</dd>
					</div>
				))}
			</dl>

			{hasArgs ? (
				<section className="space-y-1.5">
					<h3 className="text-[12px] font-medium text-muted-foreground">
						{m.agent_tasks_args_heading()}
					</h3>
					<pre className="max-h-40 overflow-auto rounded-lg border border-border bg-sidebar p-2.5 font-mono text-[11px] text-ink">
						{formatJsonBlock(task.argsSummary)}
					</pre>
				</section>
			) : null}

			{task.resultSummary !== null ? (
				<section className="space-y-1.5">
					<h3 className="text-[12px] font-medium text-muted-foreground">
						{m.agent_tasks_result_heading()}
					</h3>
					<pre className="max-h-40 overflow-auto rounded-lg border border-border bg-sidebar p-2.5 font-mono text-[11px] text-ink">
						{formatJsonBlock(task.resultSummary)}
					</pre>
				</section>
			) : null}

			<TaskOutputViewer taskId={task.id} />

			<section className="space-y-2">
				<h3 className="text-[12px] font-medium text-muted-foreground">
					{m.agent_tasks_events_heading()}
				</h3>
				{(events.data ?? []).length === 0 ? (
					<p className="text-[12px] text-muted-foreground">{m.agent_tasks_events_empty()}</p>
				) : (
					<div className="divide-y divide-border rounded-lg border border-border">
						{(events.data ?? []).map((event) => (
							<div
								key={event.id}
								className="flex flex-wrap items-baseline gap-2 px-3 py-2 text-[12px]"
							>
								<span className="font-mono text-[10px] tabular-nums text-muted-foreground">#{event.seq}</span>
								<span className="font-medium text-ink">{agentTaskEventKindLabel(event.kind)}</span>
								<span className="font-mono text-[10px] text-muted-foreground">
									{formatDateTime(new Date(event.createdAtMs).toISOString())}
								</span>
								{Object.keys(event.payload).length > 0 ? (
									<span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
										{JSON.stringify(event.payload)}
									</span>
								) : null}
							</div>
						))}
					</div>
				)}
			</section>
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
