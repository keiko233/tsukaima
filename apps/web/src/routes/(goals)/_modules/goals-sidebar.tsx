import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Plus, RefreshCw, Target } from "lucide-react";
import { useState } from "react";
import type { GoalStatus } from "@tsukaima/contracts";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";

const STATUS_FILTERS: readonly (GoalStatus | "all")[] = [
	"all",
	"running",
	"waiting",
	"paused",
	"needs_attention",
	"completed",
];

function statusTone(status: GoalStatus): string {
	switch (status) {
		case "running":
		case "pending":
			return "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300";
		case "waiting":
			return "bg-sky-500/15 text-sky-700 dark:text-sky-300";
		case "paused":
			return "bg-amber-500/15 text-amber-700 dark:text-amber-300";
		case "needs_attention":
			return "bg-orange-500/15 text-orange-700 dark:text-orange-300";
		case "failed":
		case "cancelling":
		case "cancelled":
			return "bg-rose-500/15 text-rose-700 dark:text-rose-300";
		case "completed":
			return "bg-muted text-muted-foreground";
	}
}

export function GoalsSidebar({
	onNavigate,
	selectedId,
}: {
	readonly onNavigate?: () => void;
	readonly selectedId?: string;
}) {
	const navigate = useNavigate();
	const [statusFilter, setStatusFilter] = useState<GoalStatus | "all">("all");
	const goals = useQuery({
		...orpc.admin.goals.list.queryOptions({
			input: statusFilter === "all" ? { limit: 100 } : { limit: 100, status: statusFilter },
		}),
		refetchInterval: 4_000,
	});
	const rows = goals.data ?? [];

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2.5">
				<div className="flex items-center gap-2">
					<Target className="size-4 text-primary" aria-hidden="true" />
					<span className="text-xs font-semibold tracking-wide uppercase">{m.tab_goals()}</span>
				</div>
				<div className="flex items-center gap-1">
					<button
						type="button"
						onClick={() => void goals.refetch()}
						aria-label={m.goals_refresh()}
						className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
					>
						<RefreshCw className={cn("size-3.5", goals.isFetching && "animate-spin")} />
					</button>
					<button
						type="button"
						onClick={() => {
							void navigate({ to: "/goals" });
							onNavigate?.();
						}}
						aria-label={m.goals_new()}
						className="inline-flex items-center gap-1 rounded bg-primary px-2 py-1 text-[11px] font-medium text-primary-foreground hover:opacity-90"
					>
						<Plus className="size-3" />
						{m.goals_new()}
					</button>
				</div>
			</div>

			<div className="flex flex-wrap gap-1 border-b border-border/70 px-2.5 py-2">
				{STATUS_FILTERS.map((filter) => (
					<button
						key={filter}
						type="button"
						onClick={() => setStatusFilter(filter)}
						className={cn(
							"rounded px-2 py-0.5 text-[11px] transition-colors",
							statusFilter === filter
								? "bg-foreground text-background font-medium"
								: "bg-muted/60 text-muted-foreground hover:bg-muted",
						)}
					>
						{filter === "all" ? m.goals_filter_all() : filter}
					</button>
				))}
			</div>

			<div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
				{goals.isPending ? (
					<div className="px-2 py-4 text-xs text-muted-foreground">{m.goals_loading()}</div>
				) : rows.length === 0 ? (
					<div className="px-2 py-6 text-center text-xs text-muted-foreground">
						{m.goals_empty()}
					</div>
				) : (
					rows.map((goal) => {
						const active = selectedId === goal.id;
						return (
							<button
								key={goal.id}
								type="button"
								onClick={() => {
									void navigate({ params: { goalId: goal.id }, to: "/goals/$goalId" });
									onNavigate?.();
								}}
								className={cn(
									"w-full rounded-md border px-2.5 py-2 text-left transition-colors",
									active
										? "border-primary/50 bg-primary/10"
										: "border-transparent hover:border-border hover:bg-muted/50",
								)}
							>
								<div className="flex items-center justify-between gap-2">
									<span className="truncate text-xs font-medium text-foreground">
										{goal.title}
									</span>
									<span
										className={cn(
											"shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px]",
											statusTone(goal.status),
										)}
									>
										{goal.status}
									</span>
								</div>
								<div className="mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
									<span className="rounded bg-muted px-1 font-mono text-[10px]">
										{goal.adapterKind}
									</span>
									{goal.targetId ? (
										<span className="truncate font-mono text-[10px]">{goal.targetId}</span>
									) : null}
									<span className="ml-auto font-mono text-[10px] tabular-nums">
										{goal.usage.modelTurns}/{goal.budget.maxModelTurns}
									</span>
								</div>
							</button>
						);
					})
				)}
			</div>
		</div>
	);
}
