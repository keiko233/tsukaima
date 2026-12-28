"use client";

import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import type { AgentTaskEvent } from "@tsukaima/contracts";
import {
	Button,
	CodeBlock,
	ErrorState,
	IconButton,
	Skeleton,
	type LedgerStep,
	type StatusKey,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { agentTaskEventKindLabel, formatJsonBlock } from "@/lib/agent-task-display";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../../_modules/lib/format";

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

export function buildEventSteps(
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

export function TaskOutputSection({ taskId }: { readonly taskId: string }) {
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
