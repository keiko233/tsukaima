"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ExternalLink, RefreshCw, RotateCcw, Square } from "lucide-react";
import { useEffect, useState } from "react";
import type { AgentTaskEvent, AgentTaskRecord } from "@tsukaima/contracts";
import {
	Button,
	CodeBlock,
	ConfirmDialog,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	ErrorState,
	IconButton,
	KeyValue,
	Meter,
	RunLedger,
	Skeleton,
	StatusBadge,
	type LedgerStep,
	type StatusKey,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import {
	agentTaskDriverLabel,
	agentTaskEventKindLabel,
	agentTaskStatusLabel,
	formatJsonBlock,
	isAgentTaskCancellable,
	isAgentTaskTicking,
} from "@/lib/agent-task-display";
import { runtimeUrl } from "@/lib/runtime-url";
import { statusFromAgentTask } from "@/lib/status";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatDateTime, formatTimestamp } from "../../_modules/lib/format";
import { TaskInputCard } from "../../_modules/ui/task-input-card";
import { useChatTitleLookup, useTickingNow } from "./tasks-data";
import {
	formatDurationCompact,
	taskSideEffectLabel,
	taskWakeupLabel,
} from "./tasks-format";

const OUTPUT_PAGE_LIMIT = 8_192;

function eventKindToStatus(
	kind: AgentTaskEvent["kind"],
	isLatest: boolean,
	taskActive: boolean,
): StatusKey {
	switch (kind) {
		case "completed":
		case "input_supplied":
		case "wakeup_sent":
		case "reconciled":
			return "ok";
		case "failed":
		case "timed_out":
			return "bad";
		case "cancelled":
			return "off";
		case "input_required":
			return "wait";
		case "uncertain":
			return "unknown";
		case "created":
			return isLatest && taskActive ? "queue" : "ok";
		case "started":
		case "detached":
		case "progress":
		case "heartbeat":
			return isLatest && taskActive ? "run" : "ok";
	}
}

function buildEventSteps(
	events: readonly AgentTaskEvent[],
	taskActive: boolean,
): LedgerStep[] {
	return events.map((event, index) => {
		const isLatest = index === events.length - 1;
		const hasPayload = Object.keys(event.payload).length > 0;
		const message =
			typeof event.payload.message === "string" ? event.payload.message : undefined;
		return {
			id: event.id,
			state: eventKindToStatus(event.kind, isLatest, taskActive),
			title: agentTaskEventKindLabel(event.kind),
			meta: formatTimestamp(new Date(event.createdAtMs).toISOString()),
			...(message ? { detail: message } : {}),
			...(hasPayload && !message
				? {
						output: <CodeBlock code={formatJsonBlock(event.payload)} maxHeight={160} />,
						outputKind: event.kind === "failed" ? "failure" : "raw",
					}
				: {}),
		};
	});
}

function TaskOutputSection({ taskId }: { readonly taskId: string }) {
	const [chunks, setChunks] = useState("");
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
		if (!page || page.taskId !== taskId) return;
		if (page.offset === 0) setChunks(page.content);
		else if (page.offset === offset && page.content.length > 0) {
			setChunks((current) => current + page.content);
		}
	}, [offset, output.data, taskId]);

	const page = output.data;
	return (
		<div className="space-y-2">
			<div className="flex items-center justify-between gap-2">
				<span className="text-xs font-medium text-muted-foreground">
					{m.tasks_v2_panel_raw_output()}
				</span>
				<div className="flex items-center gap-2 text-xs text-muted-foreground">
					{page ? (
						<span className="tabular-nums">
							{m.agent_tasks_output_bytes({
								shown: String(chunks.length),
								total: String(page.totalBytes),
							})}
						</span>
					) : null}
					{page?.truncated ? (
						<span className="text-warning">{m.agent_tasks_output_truncated()}</span>
					) : null}
					<IconButton
						size="sm"
						label={m.agent_tasks_action_refresh()}
						loading={output.isFetching}
						icon={<RefreshCw aria-hidden="true" />}
						onClick={() => void output.refetch()}
					/>
				</div>
			</div>
			{output.isPending && chunks.length === 0 ? (
				<Skeleton variant="text" count={2} />
			) : output.isError ? (
				<ErrorState
					variant="row"
					title={m.agent_tasks_load_failed()}
					description={output.error.message}
					onRetry={() => void output.refetch()}
				/>
			) : chunks.length === 0 ? (
				<p className="text-xs text-muted-foreground">{m.agent_tasks_output_empty()}</p>
			) : (
				<div className="space-y-2">
					<CodeBlock code={chunks} maxHeight={240} copyable />
					{page?.hasMore && page.nextOffset !== null ? (
						<div className="flex justify-end">
							<Button
								size="sm"
								variant="secondary"
								disabled={output.isFetching}
								onClick={() => setOffset(page.nextOffset ?? 0)}
							>
								{m.agent_tasks_action_load_more()}
							</Button>
						</div>
					) : null}
				</div>
			)}
		</div>
	);
}

function TaskPanelBody({
	task,
	onRetried,
}: {
	readonly task: AgentTaskRecord;
	readonly onRetried?: (newTaskId: string) => void;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const chatLookup = useChatTitleLookup();
	const [cancelOpen, setCancelOpen] = useState(false);

	const ticking = isAgentTaskTicking(task.status);
	const now = useTickingNow(ticking);

	const events = useQuery(orpc.admin.tasks.events.queryOptions({ input: { limit: 200, taskId: task.id } }));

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

	const presentation = statusFromAgentTask(task.status);
	const elapsedMs = (task.completedAtMs ?? now) - (task.startedAtMs ?? task.createdAtMs);
	const progress = task.progress;
	const hasTotal =
		progress !== null &&
		typeof progress.current === "number" &&
		typeof progress.total === "number" &&
		progress.total > 0;
	const firstMediaId = task.outputMediaIds[0];
	const chatInfo = chatLookup.get(task.ownerSessionId);
	const sessionTo =
		task.ownerSurface === "workspace" ? "/workspace/$sessionId" : "/chat/$sessionId";
	const openLabel =
		task.ownerSurface === "workspace"
			? m.tasks_v2_panel_open_workspace()
			: m.tasks_v2_panel_open_chat();
	const driverText = task.serverId
		? `${agentTaskDriverLabel(task.driver)} (${task.serverId})`
		: agentTaskDriverLabel(task.driver);

	const facts = [
		{
			id: "from",
			label: m.tasks_v2_panel_fact_from(),
			value: chatInfo?.title ?? task.ownerSessionId,
		},
		{
			id: "after",
			label: m.tasks_v2_panel_fact_after(),
			value: taskWakeupLabel(task.wakeupPolicy),
		},
		{
			id: "driver",
			label: m.tasks_v2_panel_fact_driver(),
			value: driverText,
		},
		{
			id: "effect",
			label: m.tasks_v2_panel_fact_effect(),
			value: taskSideEffectLabel(task.sideEffect),
		},
		{
			id: "deadline",
			label: m.tasks_v2_panel_fact_deadline(),
			value: formatDateTime(new Date(task.deadlineAtMs).toISOString()),
		},
	];

	const steps = buildEventSteps(events.data ?? [], ticking);
	const hasArgs = Object.keys(task.argsSummary).length > 0;

	return (
		<div className="flex flex-col gap-5 p-4">
			{firstMediaId ? (
				<div className="aspect-video w-full overflow-hidden rounded-lg border border-border bg-sunk">
					<img
						src={runtimeUrl(`/media/${encodeURIComponent(firstMediaId)}`)}
						alt={m.tasks_v2_panel_media_alt({ name: task.toolName })}
						className="size-full object-cover"
					/>
				</div>
			) : null}

			<div className="space-y-3">
				<div className="flex items-center justify-between gap-2">
					<StatusBadge
						state={presentation.state}
						label={presentation.label ?? agentTaskStatusLabel(task.status)}
					/>
					<span className="text-xs text-muted-foreground tabular-nums">
						{m.tasks_v2_elapsed({ duration: formatDurationCompact(elapsedMs) })}
					</span>
				</div>
				{hasTotal ? (
					<div className="space-y-1.5">
						<Meter
							kind="progress"
							label={task.toolName}
							value={progress.current ?? 0}
							max={progress.total ?? 1}
							size={6}
						/>
						{progress.message ? (
							<p className="text-xs text-muted-foreground">{progress.message}</p>
						) : null}
					</div>
				) : progress?.message ? (
					<p className="text-xs text-muted-foreground">{progress.message}</p>
				) : null}

				<div className="flex flex-wrap items-center gap-2">
					{isAgentTaskCancellable(task.status) ? (
						<Button
							size="sm"
							variant="danger"
							disabled={disconnected || cancel.isPending}
							leadingIcon={<Square aria-hidden="true" />}
							onClick={() => setCancelOpen(true)}
						>
							{m.tasks_v2_panel_stop()}
						</Button>
					) : null}
					{task.canRetry ? (
						<Button
							size="sm"
							variant="secondary"
							disabled={disconnected || retry.isPending}
							loading={retry.isPending}
							leadingIcon={<RotateCcw aria-hidden="true" />}
							onClick={() => retry.mutate({ taskId: task.id })}
						>
							{m.agent_tasks_action_retry()}
						</Button>
					) : null}
					<Button
						size="sm"
						variant="ghost"
						leadingIcon={<ExternalLink aria-hidden="true" />}
						render={<Link to={sessionTo} params={{ sessionId: task.ownerSessionId }} />}
					>
						{openLabel}
					</Button>
				</div>
			</div>

			{task.status === "waiting_input" && task.inputRequest !== null ? (
				<TaskInputCard task={task} onSubmitted={invalidate} />
			) : null}

			{task.errorMessage ? (
				<ErrorState
					variant="row"
					title={task.errorCode ?? m.agent_tasks_meta_error()}
					description={task.errorMessage}
				/>
			) : null}

			<div className="border-t border-border pt-3">
				<KeyValue items={facts} />
			</div>

			<section className="space-y-2 border-t border-border pt-3">
				<h3 className="text-sm font-semibold text-ink">{m.tasks_v2_panel_process()}</h3>
				{events.isPending ? (
					<Skeleton variant="text" count={3} />
				) : events.isError ? (
					<ErrorState
						variant="row"
						title={m.agent_tasks_load_failed()}
						description={events.error.message}
						onRetry={() => void events.refetch()}
					/>
				) : steps.length === 0 ? (
					<p className="text-xs text-muted-foreground">{m.agent_tasks_events_empty()}</p>
				) : (
					<RunLedger label={m.tasks_v2_panel_process()} steps={steps} density="standard" />
				)}
			</section>

			<div className="border-t border-border pt-3">
				<Disclosure>
					<DisclosureTrigger className="flex w-full items-center gap-1.5 text-sm font-medium text-ink-soft hover:text-ink">
						{m.tasks_v2_panel_raw()}
					</DisclosureTrigger>
					<DisclosurePanel className="mt-3 space-y-4">
						{hasArgs ? (
							<div className="space-y-1">
								<span className="text-xs font-medium text-muted-foreground">
									{m.tasks_v2_panel_raw_args()}
								</span>
								<CodeBlock code={formatJsonBlock(task.argsSummary)} maxHeight={180} copyable />
							</div>
						) : null}
						{task.resultSummary !== null ? (
							<div className="space-y-1">
								<span className="text-xs font-medium text-muted-foreground">
									{m.tasks_v2_panel_raw_result()}
								</span>
								<CodeBlock code={formatJsonBlock(task.resultSummary)} maxHeight={180} copyable />
							</div>
						) : null}
						<TaskOutputSection taskId={task.id} />
						{task.externalTaskId || task.parentTaskId ? (
							<KeyValue
								items={[
									...(task.externalTaskId
										? [
												{
													id: "external",
													label: m.agent_tasks_meta_external_id(),
													value: task.externalTaskId,
													mono: true,
												},
											]
										: []),
									...(task.parentTaskId
										? [
												{
													id: "parent",
													label: m.agent_tasks_meta_parent(),
													value: task.parentTaskId,
													mono: true,
												},
											]
										: []),
								]}
							/>
						) : null}
					</DisclosurePanel>
				</Disclosure>
			</div>

			<ConfirmDialog
				open={cancelOpen}
				onOpenChange={setCancelOpen}
				title={m.tasks_v2_panel_stop_title({ name: task.toolName })}
				description={m.tasks_v2_panel_stop_body()}
				confirmLabel={m.tasks_v2_panel_stop()}
				confirmDisabled={disconnected}
				loading={cancel.isPending}
				onConfirm={async () => {
					await cancel.mutateAsync({ taskId: task.id });
				}}
			/>
		</div>
	);
}

export function TaskPanel({
	taskId,
	onRetried,
}: {
	readonly taskId: string;
	readonly onRetried?: (newTaskId: string) => void;
}) {
	const detail = useQuery(orpc.admin.tasks.get.queryOptions({ input: { taskId } }));

	if (detail.isPending) {
		return (
			<div className="p-4">
				<Skeleton variant="text" count={5} />
			</div>
		);
	}
	if (detail.isError) {
		return (
			<div className="p-4">
				<ErrorState
					variant="block"
					title={m.agent_tasks_load_failed()}
					description={detail.error.message}
					onRetry={() => void detail.refetch()}
				/>
			</div>
		);
	}
	if (!detail.data) {
		return (
			<div className="p-6 text-center text-sm text-muted-foreground">
				{m.agent_tasks_not_found()}
			</div>
		);
	}
	return <TaskPanelBody task={detail.data} {...(onRetried ? { onRetried } : {})} />;
}
