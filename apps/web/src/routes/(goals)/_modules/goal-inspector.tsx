import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { X } from "lucide-react";
import { useState } from "react";
import type { GoalRecord } from "@tsukaima/contracts";
import { Button } from "@tsukaima/ui/components/motion/button";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { GoalRecoveryCard } from "./goal-recovery-card";
import { GoalFastPathModelHeader, GoalTimeline } from "./goal-timeline";

type GoalInspectorTab = "overview" | "events";

function BudgetRow({ label, value }: { label: string; value: string }) {
	return (
		<div className="flex justify-between font-mono text-[11px]">
			<span>{label}</span>
			<span>{value}</span>
		</div>
	);
}

function Overview({ goal }: { goal: GoalRecord }) {
	const { budget, usage } = goal;
	const notebookLink =
		goal.notebookKey === null
			? null
			: {
					key: goal.notebookKey,
					search: { scope: "project" as const, projectId: `goal-${goal.notebookKey}` },
				};
	return (
		<div className="space-y-4 p-3.5 text-xs">
			<section>
				<div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
					{m.goals_field_objective()}
				</div>
				<p className="mt-1.5 whitespace-pre-wrap leading-relaxed">{goal.objective}</p>
				{goal.summary ? (
					<p className="mt-2 rounded bg-muted/60 px-2.5 py-1.5 text-muted-foreground">
						{goal.summary}
					</p>
				) : null}
				{goal.failureReason ? (
					<p className="mt-2 rounded bg-destructive/10 px-2.5 py-1.5 font-mono text-[11px] text-destructive">
						{goal.failureReason}
					</p>
				) : null}
			</section>
			{notebookLink ? (
				<section className="space-y-1.5">
					<div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
						{m.goals_notebook_label()}
					</div>
					<div className="flex items-center justify-between gap-2">
						<code className="min-w-0 break-all font-mono text-[11px] text-ink">
							{notebookLink.key}
						</code>
						<Link
							to="/memories"
							search={notebookLink.search}
							className="shrink-0 text-[11px] font-medium text-accent-ink underline-offset-4 hover:underline"
						>
							{m.goals_notebook_open()}
						</Link>
					</div>
				</section>
			) : null}
			<GoalRecoveryCard goal={goal} />
			<section className="space-y-1.5">
				<div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
					{m.goals_budget_heading()}
				</div>
				<BudgetRow label="turns" value={`${usage.modelTurns} / ${budget.maxModelTurns}`} />
				<BudgetRow label="actions" value={`${usage.actions} / ${budget.maxActions}`} />
				<BudgetRow
					label="wallTime"
					value={`${Math.round(usage.wallTimeMs / 1000)}s / ${Math.round(budget.maxWallTimeMs / 1000)}s`}
				/>
				<BudgetRow
					label="failures"
					value={`${usage.consecutiveFailures} / ${budget.maxConsecutiveFailures}`}
				/>
				<BudgetRow label={m.goals_usage_fast_path_steps()} value={String(usage.fastPathSteps)} />
				<BudgetRow label={m.goals_usage_fast_path_turns()} value={String(usage.fastPathTurns)} />
				<BudgetRow label={m.goals_usage_tool_calls()} value={String(usage.toolCalls)} />
			</section>
		</div>
	);
}

function Events({ goal }: { goal: GoalRecord }) {
	const events = useQuery({
		...orpc.admin.goals.events.queryOptions({ input: { goalId: goal.id, limit: 200, tail: true } }),
		refetchInterval: 3_000,
	});
	const routing = useQuery({
		...orpc.admin.modelRouting.get.queryOptions(),
		enabled: goal.adapterKind === "device",
		staleTime: 30_000,
	});
	const rows = events.data ?? [];
	return (
		<div className="space-y-2 p-3.5">
			{goal.adapterKind === "device" ? (
				<GoalFastPathModelHeader events={rows} routing={routing.data} />
			) : null}
			{rows.length === 0 ? (
				<p className="text-xs text-muted-foreground">{m.goals_events_empty()}</p>
			) : (
				<GoalTimeline events={rows} />
			)}
		</div>
	);
}

export function GoalInspector({ goal, onClose }: { goal: GoalRecord; onClose: () => void }) {
	const [tab, setTab] = useState<GoalInspectorTab>("overview");
	const tabs: readonly { id: GoalInspectorTab; label: string }[] = [
		{ id: "overview", label: m.goals_tab_overview() },
		{ id: "events", label: m.goals_events_heading() },
	];
	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex h-12 shrink-0 items-center gap-1 border-b border-border px-2.5">
				{tabs.map((entry) => (
					<button
						key={entry.id}
						type="button"
						aria-pressed={tab === entry.id}
						onClick={() => setTab(entry.id)}
						className={cn(
							"h-7 rounded-lg px-2.5 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
							tab === entry.id
								? "bg-line2 text-ink"
								: "text-muted-foreground hover:bg-line2/60 hover:text-ink",
						)}
					>
						{entry.label}
					</button>
				))}
				<div className="flex-1" />
				<Button
					type="button"
					variant="ghost"
					size="icon"
					aria-label={m.inspector_close()}
					onClick={onClose}
					className="size-7 rounded-md"
				>
					<X className="size-4" />
				</Button>
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto">
				{tab === "overview" ? <Overview goal={goal} /> : <Events goal={goal} />}
			</div>
		</div>
	);
}
