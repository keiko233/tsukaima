"use client";

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { GOAL_STEP_EVENT_MAX_PER_GOAL, type GoalRecord } from "@tsukaima/contracts";
import {
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	KeyValue,
	Meter,
	TextLink,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { formatDateTime, joinList } from "../../_modules/lib/format";
import { markdownToPlainText } from "../../_modules/lib/markdown-plain";
import { formatDurationCompact } from "../../(tasks)/_modules/tasks-format";
import { GoalFastPathModelHeader } from "./goal-timeline";

function nextRetryLabel(goal: GoalRecord): string {
	const recovery = goal.checkpoint.recovery;
	if (recovery?.pending !== true) return m.goals_recovery_not_scheduled();
	const targetMs =
		recovery.nextResumeAtMs ??
		(goal.nextRunAt === null ? undefined : Date.parse(goal.nextRunAt));
	if (targetMs === undefined || !Number.isFinite(targetMs)) {
		return m.goals_recovery_not_scheduled();
	}
	return m.goals_recovery_retry_at({ time: formatDateTime(new Date(targetMs).toISOString()) });
}

function budgetExhaustedNote(mode: GoalRecord["stopPolicy"]["onBudgetExhausted"]): string {
	switch (mode) {
		case "needs_attention":
			return m.tasks_v2_goal_budget_note_attention();
		case "complete":
			return m.tasks_v2_goal_budget_note_complete();
		default:
			return m.tasks_v2_goal_budget_note_pause();
	}
}

function GoalNotebookSection({ notebookKey }: { readonly notebookKey: string }) {
	const projectId = `goal-${notebookKey}`;
	const memoriesQuery = useQuery(
		orpc.admin.memory.list.queryOptions({
			input: { scope: "project", projectId, limit: 10 },
		}),
	);
	const rows = memoriesQuery.data ?? [];
	const total = rows.length;
	const topThree = rows.slice(0, 3);

	return (
		<section className="space-y-2 border-t border-border pt-4">
			<div className="flex items-center justify-between gap-2">
				<h3 className="text-sm font-semibold text-ink">{m.tasks_v2_goal_section_notes()}</h3>
				<TextLink
					render={
						<Link
							to="/library/memories"
							search={{ scope: "project", projectId }}
						/>
					}
				>
					{total === 1
						? m.tasks_v2_goal_notes_all_one()
						: total > 0
							? m.tasks_v2_goal_notes_all({ count: total })
							: m.goals_notebook_open()}
				</TextLink>
			</div>
			{topThree.length === 0 ? (
				<p className="text-xs text-muted-foreground">{notebookKey}</p>
			) : (
				<ul className="space-y-1.5 text-sm text-ink-soft">
					{topThree.map((memory) => (
						<li key={memory.id} className="line-clamp-2 wrap-anywhere">
							{markdownToPlainText(memory.summary)}
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

function GoalFastPathDetails({ goal }: { readonly goal: GoalRecord }) {
	const eventsQuery = useQuery({
		...orpc.admin.goals.events.queryOptions({
			input: { goalId: goal.id, limit: GOAL_STEP_EVENT_MAX_PER_GOAL, tail: true },
		}),
		enabled: goal.adapterKind === "device",
		staleTime: 30_000,
	});
	const routingQuery = useQuery({
		...orpc.admin.modelRouting.get.queryOptions(),
		enabled: goal.adapterKind === "device",
		staleTime: 30_000,
	});
	return (
		<div className="space-y-2">
			{goal.adapterKind === "device" ? (
				<GoalFastPathModelHeader events={eventsQuery.data ?? []} routing={routingQuery.data} />
			) : null}
			<KeyValue
				items={[
					{
						id: "fastPathSteps",
						label: m.goals_usage_fast_path_steps(),
						value: String(goal.usage.fastPathSteps),
					},
					{
						id: "fastPathTurns",
						label: m.goals_usage_fast_path_turns(),
						value: String(goal.usage.fastPathTurns),
					},
				]}
			/>
		</div>
	);
}

/**
 * Goal right-hand inspector panel (P-TK-09..P-TK-11).
 * Note: accepts optional `onClose` so existing unit tests can render it standalone.
 */
export function GoalInspector({
	goal,
}: {
	readonly goal: GoalRecord;
	readonly onClose?: () => void;
}) {
	const { budget, usage } = goal;
	const policy = goal.stopPolicy.autoRecover;
	const recovery = goal.checkpoint.recovery;
	const showRecovery = policy?.enabled === true || recovery !== undefined;
	const attempts = recovery?.attempts ?? 0;
	const recoveryReason = recovery?.lastReason?.trim();

	const recoveryFactItems = showRecovery
		? [
				{
					id: "recovery",
					label: m.tasks_v2_goal_fact_recovery(),
					value:
						policy?.maxAttempts !== undefined
							? m.tasks_v2_goal_fact_recovery_value({
									attempts: String(attempts),
									max: String(policy.maxAttempts),
								})
							: m.tasks_v2_goal_fact_recovery_attempts_only({
									attempts: String(attempts),
								}),
				},
				...(recovery !== undefined
					? [
							{
								id: "nextRetry",
								label: m.goals_recovery_next_retry(),
								value: nextRetryLabel(goal),
							},
							...(recoveryReason
								? [
										{
											id: "recoveryReason",
											label: m.goals_recovery_reason(),
											value: markdownToPlainText(recoveryReason),
										},
									]
								: []),
						]
					: []),
			]
		: [];

	const factItems = [
		...(goal.targetId
			? [{ id: "target", label: m.tasks_v2_goal_fact_target(), value: goal.targetId }]
			: []),
		{
			id: "stop",
			label: m.tasks_v2_goal_fact_stop(),
			value:
				goal.stopPolicy.mode === "open_ended"
					? m.tasks_v2_goal_fact_stop_open()
					: m.tasks_v2_goal_fact_stop_done(),
		},
		...recoveryFactItems,
		...(goal.allowedCapabilities.length > 0
			? [
					{
						id: "capabilities",
						label: m.tasks_v2_goal_fact_capabilities(),
						value: joinList(goal.allowedCapabilities),
					},
				]
			: []),
		{
			id: "created",
			label: m.tasks_v2_goal_fact_created(),
			value: formatDateTime(goal.createdAt),
		},
		...(goal.lastHeartbeatAt
			? [
					{
						id: "heartbeat",
						label: m.tasks_v2_goal_fact_heartbeat(),
						value: formatDateTime(goal.lastHeartbeatAt),
					},
				]
			: []),
	];

	return (
		<div className="flex flex-col gap-5 p-4">
			<section className="space-y-1.5">
				<h3 className="text-sm font-semibold text-ink">{m.tasks_v2_goal_section_objective()}</h3>
				<p className="text-sm whitespace-pre-wrap wrap-anywhere text-ink-soft">{goal.objective}</p>
				{goal.constraints.length > 0 ? (
					<div className="pt-2">
						<div className="text-xs font-medium text-muted-foreground">
							{m.tasks_v2_goal_section_constraints()}
						</div>
						<ul className="mt-1 list-disc space-y-0.5 ps-4 text-xs text-ink-soft">
							{goal.constraints.map((item) => (
								<li key={item} className="wrap-anywhere">{item}</li>
							))}
						</ul>
					</div>
				) : null}
			</section>

			<section className="space-y-3 border-t border-border pt-4">
				<h3 className="text-sm font-semibold text-ink">{m.tasks_v2_goal_section_budget()}</h3>
				<Meter
					kind="level"
					label={m.tasks_v2_goal_budget_turns()}
					value={usage.modelTurns}
					max={Math.max(1, budget.maxModelTurns)}
					valueText={`${usage.modelTurns} / ${budget.maxModelTurns}`}
					size={6}
				/>
				<Meter
					kind="level"
					label={m.tasks_v2_goal_budget_time()}
					value={usage.wallTimeMs}
					max={Math.max(1, budget.maxWallTimeMs)}
					valueText={`${formatDurationCompact(usage.wallTimeMs)} / ${formatDurationCompact(budget.maxWallTimeMs)}`}
					size={6}
				/>
				<Meter
					kind="level"
					label={m.tasks_v2_goal_budget_actions()}
					value={usage.actions}
					max={Math.max(1, budget.maxActions)}
					valueText={`${usage.actions} / ${budget.maxActions}`}
					size={6}
				/>
				{budget.maxCostUsd !== undefined ? (
					<Meter
						kind="level"
						label={m.tasks_v2_goal_budget_cost()}
						value={usage.estimatedCostUsd}
						max={budget.maxCostUsd}
						valueText={`$${usage.estimatedCostUsd.toFixed(2)} / $${budget.maxCostUsd.toFixed(2)}`}
						size={6}
					/>
				) : null}
				<div className="flex items-center justify-between text-sm">
					<span className="text-muted-foreground">{m.tasks_v2_goal_budget_tool_calls()}</span>
					<span className="tabular-nums text-ink">{usage.toolCalls}</span>
				</div>
				<p className="text-xs text-muted-foreground">
					{budgetExhaustedNote(goal.stopPolicy.onBudgetExhausted)}
				</p>
				<Disclosure>
					<DisclosureTrigger className="flex w-full items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-ink">
						{m.tasks_v2_goal_budget_details()}
					</DisclosureTrigger>
					<DisclosurePanel className="mt-2">
						<GoalFastPathDetails goal={goal} />
					</DisclosurePanel>
				</Disclosure>
			</section>

			{goal.notebookKey ? <GoalNotebookSection notebookKey={goal.notebookKey} /> : null}

			<div className="border-t border-border pt-3">
				<KeyValue items={factItems} />
			</div>
		</div>
	);
}
