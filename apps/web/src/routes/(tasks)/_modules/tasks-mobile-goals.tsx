"use client";

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronRight, Target } from "lucide-react";
import {
	EmptyState,
	ErrorState,
	ListRow,
	Meter,
	SectionBand,
	Skeleton,
	StatusIcon,
} from "@tsukaima/ui";
import { statusFromGoal } from "@/lib/status";
import { m } from "@/paraglide/messages";
import { goalsListQueryOptions } from "./tasks-data";
import { isGoalTerminal } from "./tasks-format";

export function MobileGoalsList({ onNavigate }: { readonly onNavigate: () => void }) {
	const query = useQuery(goalsListQueryOptions());
	const goals = query.data ?? [];
	const active = goals.filter((g) => !isGoalTerminal(g.status));
	const finished = goals.filter((g) => isGoalTerminal(g.status));

	if (query.isPending) {
		return (
			<div className="p-4">
				<Skeleton variant="rows" count={4} />
			</div>
		);
	}
	if (query.isError) {
		return (
			<ErrorState
				variant="row"
				title={m.tasks_v2_group_failed()}
				onRetry={() => void query.refetch()}
			/>
		);
	}
	if (goals.length === 0) {
		return (
			<div className="p-6">
				<EmptyState icon={<Target aria-hidden="true" />} title={m.goals_empty()} />
			</div>
		);
	}
	const renderGoal = (goal: (typeof goals)[number]) => (
		<ListRow
			key={goal.id}
			variant="page"
			leading={<StatusIcon state={statusFromGoal(goal.status).state} size={18} />}
			title={goal.title}
			description={
				<div className="space-y-1">
					{goal.targetId ? <span className="block truncate">{goal.targetId}</span> : null}
					<Meter
						kind="level"
						label={m.tasks_v2_goal_budget_turns()}
						value={goal.usage.modelTurns}
						max={Math.max(1, goal.budget.maxModelTurns)}
						size={4}
					/>
				</div>
			}
			status={<ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />}
			render={<Link to="/tasks/goals/$goalId" params={{ goalId: goal.id }} onClick={onNavigate} />}
		/>
	);
	return (
		<div className="pb-4">
			{active.length > 0 ? (
				<section>
					<SectionBand count={active.length}>{m.tasks_v2_goal_group_active()}</SectionBand>
					<ul>{active.map(renderGoal)}</ul>
				</section>
			) : null}
			{finished.length > 0 ? (
				<section>
					<SectionBand count={finished.length}>{m.tasks_v2_goal_group_finished()}</SectionBand>
					<ul>{finished.map(renderGoal)}</ul>
				</section>
			) : null}
		</div>
	);
}
