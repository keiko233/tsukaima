"use client";

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import { useMemo, useState } from "react";
import { TERMINAL_GOAL_STATUSES, type GoalRecord } from "@tsukaima/contracts";
import {
	Button,
	ErrorState,
	ListRow,
	Meter,
	SectionLabel,
	Skeleton,
	StatusIcon,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { statusFromGoal } from "@/lib/status";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { GoalCreateDialog } from "./goal-create-dialog";

function GoalSidebarRow({
	goal,
	selected,
	onNavigate,
}: {
	readonly goal: GoalRecord;
	readonly selected: boolean;
	readonly onNavigate?: () => void;
}) {
	const pres = statusFromGoal(goal.status);
	return (
		<ListRow
			variant="item"
			selected={selected}
			leading={<StatusIcon state={pres.state} size={14} />}
			title={goal.title}
			description={
				<div className="space-y-1">
					<span className="block truncate">
						{goal.targetId ? `${goal.targetId}, ${goal.stage}` : goal.stage}
					</span>
					<Meter
						kind="level"
						label={m.tasks_v2_goal_budget_turns()}
						value={goal.usage.modelTurns}
						max={Math.max(1, goal.budget.maxModelTurns)}
						tone={pres.state === "wait" ? "warning" : "accent"}
						size={4}
					/>
				</div>
			}
			render={
				<Link
					to="/tasks/goals/$goalId"
					params={{ goalId: goal.id }}
					{...(onNavigate ? { onClick: onNavigate } : {})}
				/>
			}
		/>
	);
}

export function GoalsSidebar({
	onNavigate,
	selectedId,
}: {
	readonly onNavigate?: () => void;
	readonly selectedId?: string;
}) {
	const { disconnected } = useConnection();
	const [createOpen, setCreateOpen] = useState(false);
	const goalsQuery = useQuery({
		...orpc.admin.goals.list.queryOptions({ input: { limit: 200 } }),
		refetchInterval: 4_000,
	});

	const { active, finished } = useMemo(() => {
		const list = goalsQuery.data ?? [];
		return {
			active: list.filter((goal) => !TERMINAL_GOAL_STATUSES.has(goal.status)),
			finished: list.filter((goal) => TERMINAL_GOAL_STATUSES.has(goal.status)),
		};
	}, [goalsQuery.data]);

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="shrink-0 px-3 py-2.5">
				<Button
					fullWidth
					size="sm"
					variant="secondary"
					disabled={disconnected}
					leadingIcon={<Plus aria-hidden="true" />}
					onClick={() => setCreateOpen(true)}
				>
					{m.tasks_v2_start_goal()}
				</Button>
			</div>

			<div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
				{goalsQuery.isPending ? (
					<div className="p-2">
						<Skeleton variant="rows" count={4} />
					</div>
				) : goalsQuery.isError ? (
					<ErrorState
						variant="row"
						title={m.tasks_v2_group_failed()}
						onRetry={() => void goalsQuery.refetch()}
					/>
				) : active.length === 0 && finished.length === 0 ? (
					<p className="px-2 py-6 text-center text-xs text-muted-foreground">{m.goals_empty()}</p>
				) : (
					<>
						{active.length > 0 ? (
							<div>
								<SectionLabel count={active.length}>
									{m.tasks_v2_goal_group_active()}
								</SectionLabel>
								<ul className="flex flex-col gap-0.5">
									{active.map((goal) => (
										<GoalSidebarRow
											key={goal.id}
											goal={goal}
											selected={selectedId === goal.id}
											{...(onNavigate ? { onNavigate } : {})}
										/>
									))}
								</ul>
							</div>
						) : null}
						{finished.length > 0 ? (
							<div className="mt-2">
								<SectionLabel count={finished.length}>
									{m.tasks_v2_goal_group_finished()}
								</SectionLabel>
								<ul className="flex flex-col gap-0.5">
									{finished.map((goal) => (
										<GoalSidebarRow
											key={goal.id}
											goal={goal}
											selected={selectedId === goal.id}
											{...(onNavigate ? { onNavigate } : {})}
										/>
									))}
								</ul>
							</div>
						) : null}
					</>
				)}
			</div>

			<GoalCreateDialog open={createOpen} onOpenChange={setCreateOpen} />
		</div>
	);
}
