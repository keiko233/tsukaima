"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ExternalLink, RotateCcw, Square } from "lucide-react";
import { useRef, useState } from "react";
import type { AgentTaskRecord } from "@tsukaima/contracts";
import {
	Button,
	CodeBlock,
	ConfirmDialog,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	ErrorState,
	KeyValue,
	Meter,
	RunLedger,
	Skeleton,
	StatusBadge,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import {
	agentTaskDriverLabel,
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
import { formatDateTime } from "../../_modules/lib/format";
import { TaskInputCard } from "../../_modules/ui/task-input-card";
import { TaskOutputSection, buildEventSteps } from "./task-panel-output";
import { useChatTitleLookup, useTickingNow } from "./tasks-data";
import {
	formatDurationCompact,
	taskSideEffectLabel,
	taskWakeupLabel,
} from "./tasks-format";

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
	const inFlightRef = useRef(false);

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
							<p className="wrap-anywhere text-xs text-muted-foreground">{progress.message}</p>
						) : null}
					</div>
				) : progress?.message ? (
					<p className="wrap-anywhere text-xs text-muted-foreground">{progress.message}</p>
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
							onClick={() => {
								if (disconnected || inFlightRef.current || retry.isPending) return;
								inFlightRef.current = true;
								void retry.mutateAsync({ taskId: task.id }).finally(() => {
									inFlightRef.current = false;
								});
							}}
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
					if (inFlightRef.current || cancel.isPending) return;
					inFlightRef.current = true;
					try {
						await cancel.mutateAsync({ taskId: task.id });
					} finally {
						inFlightRef.current = false;
					}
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
