"use client";

import { useQuery } from "@tanstack/react-query";
import {
	GOAL_STEP_EVENT_MAX_PER_GOAL,
	goalStepEventPayloadSchema,
	type GoalEvent,
	type GoalRecord,
} from "@tsukaima/contracts";
import { ErrorState, RunLedger, Skeleton, type LedgerStep, type StatusKey } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../../_modules/lib/format";
import { formatDurationCompact } from "../../(tasks)/_modules/tasks-format";
import { GoalFastPathModelHeader } from "./goal-timeline";

function eventToStatus(event: GoalEvent): StatusKey {
	if (event.eventType === "step") {
		const parsed = goalStepEventPayloadSchema.safeParse(event.payload);
		if (parsed.success) {
			if (parsed.data.ok === false) return "bad";
			if (parsed.data.source === "recovery") return "wait";
			return "ok";
		}
	}
	switch (event.eventType) {
		case "completed":
			return "ok";
		case "failed":
		case "budget_exhausted":
			return "bad";
		case "cancelled":
			return "off";
		case "needs_attention":
			return "wait";
		case "pause_requested":
			return "pause";
		case "started":
		case "progress":
		case "waiting":
		case "resume_requested":
		case "action_started":
		case "action_finished":
		case "observation_requested":
		case "watcher_triggered":
		case "human_intervened":
		case "steer_received":
			return "run";
		case "created":
		case "step":
			return "queue";
	}
}

function buildGoalSteps(events: readonly GoalEvent[], isActive: boolean): LedgerStep[] {
	return events.map((event, index) => {
		const isLatest = index === events.length - 1;
		const baseState = eventToStatus(event);
		const state: StatusKey = baseState === "run" && (!isActive || !isLatest) ? "ok" : baseState;

		if (event.eventType === "step") {
			const parsed = goalStepEventPayloadSchema.safeParse(event.payload);
			if (parsed.success) {
				const p = parsed.data;
				const metaParts = [formatTimestamp(event.createdAt)];
				if (p.durationMs > 0) metaParts.push(formatDurationCompact(p.durationMs));
				return {
					id: event.id,
					state,
					title: p.toolName ? `${p.kind}: ${p.toolName}` : p.summary,
					meta: metaParts.join(" · "),
					...(p.toolName ? { detail: p.summary } : {}),
				};
			}
		}

		const reason =
			typeof event.payload.reason === "string"
				? event.payload.reason
				: typeof event.payload.message === "string"
					? event.payload.message
					: undefined;
		return {
			id: event.id,
			state,
			title: event.eventType.replace(/_/g, " "),
			meta: formatTimestamp(event.createdAt),
			...(reason ? { detail: reason } : {}),
		};
	});
}

export function GoalLedgerView({
	goal,
	isActive,
}: {
	readonly goal: GoalRecord;
	readonly isActive: boolean;
}) {
	const eventsQuery = useQuery({
		...orpc.admin.goals.events.queryOptions({
			input: { goalId: goal.id, limit: GOAL_STEP_EVENT_MAX_PER_GOAL, tail: true },
		}),
		refetchInterval: isActive ? 3_000 : false,
	});
	const routingQuery = useQuery({
		...orpc.admin.modelRouting.get.queryOptions(),
		enabled: goal.adapterKind === "device",
		staleTime: 30_000,
	});

	if (eventsQuery.isPending) {
		return (
			<div className="p-6">
				<Skeleton variant="rows" count={4} />
			</div>
		);
	}
	if (eventsQuery.isError) {
		return (
			<div className="p-6">
				<ErrorState
					variant="row"
					title={m.goals_action_failed()}
					description={eventsQuery.error.message}
					onRetry={() => void eventsQuery.refetch()}
				/>
			</div>
		);
	}

	const rows = eventsQuery.data ?? [];
	const steps = buildGoalSteps(rows, isActive);
	const capped = rows.length >= GOAL_STEP_EVENT_MAX_PER_GOAL;

	return (
		<div className="space-y-4">
			{goal.adapterKind === "device" ? (
				<GoalFastPathModelHeader events={rows} routing={routingQuery.data} />
			) : null}
			{steps.length === 0 ? (
				<p className="text-sm text-muted-foreground">{m.goals_events_empty()}</p>
			) : (
				<RunLedger label={m.tasks_v2_goal_view_steps()} steps={steps} density="standard" />
			)}
			{capped ? (
				<p className="text-xs text-muted-foreground">{m.tasks_v2_goal_steps_capped()}</p>
			) : null}
		</div>
	);
}
