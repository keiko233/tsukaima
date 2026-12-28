"use client";

import { useQuery } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { Check, LoaderCircle } from "lucide-react";
import { useState } from "react";
import { TERMINAL_GOAL_STATUSES, type GoalChecklistItem, type GoalRecord } from "@tsukaima/contracts";
import {
	Banner,
	ErrorState,
	PageHeader,
	SegmentedControl,
	Skeleton,
	StatusBadge,
} from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc } from "@/lib/api";
import { statusFromGoal } from "@/lib/status";
import { m } from "@/paraglide/messages";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";
import { markdownToPlainText } from "../../_modules/lib/markdown-plain";
import { Inspector, useInspectorToggle } from "../../_modules/shell/inspector-frame";
import { MessageText } from "../../(messaging)/_modules/message-text";
import { useGoalHeaderActions } from "./goal-controls";
import { GoalInspector } from "./goal-inspector";
import { GoalLedgerView } from "./goal-ledger";
import { GoalSteerBar } from "./goal-steer-bar";
import { GoalTranscript } from "./goal-transcript";

type GoalViewMode = "steps" | "transcript";

function ChecklistStrip({ items }: { readonly items: readonly GoalChecklistItem[] }) {
	const currentIndex = items.findIndex((item) => !item.done);
	return (
		<div className="space-y-1.5">
			<div className="text-xs font-medium text-muted-foreground">
				{m.tasks_v2_goal_progress()}
			</div>
			<div className="flex flex-wrap gap-1.5">
				{items.map((item, index) => {
					const isCurrent = index === currentIndex;
					return (
						<div
							key={item.id}
							className={cn(
								"flex min-w-20 flex-col items-center justify-center gap-1 rounded-lg border px-2.5 py-2 text-center text-xs",
								item.done
									? "border-success-soft bg-success-soft text-success"
									: isCurrent
										? "border-accent-line bg-accent-soft text-accent-ink"
										: "border-border bg-sunk text-muted-foreground",
							)}
						>
							{item.done ? (
								<Check aria-hidden="true" className="size-3.5" />
							) : isCurrent ? (
								<LoaderCircle aria-hidden="true" className="size-3.5 animate-spin motion-reduce:animate-none" />
							) : null}
							<span className="max-w-28 truncate font-medium">{item.label}</span>
						</div>
					);
				})}
			</div>
		</div>
	);
}

function GoalDetailLoaded({ goal }: { readonly goal: GoalRecord }) {
	const navigate = useNavigate();
	const compact = useMediaQuery("(max-width: 767px)");
	const inspectorToggle = useInspectorToggle();
	const [view, setView] = useState<GoalViewMode>("steps");
	const { actions, confirmDialog } = useGoalHeaderActions(goal);

	const terminal = TERMINAL_GOAL_STATUSES.has(goal.status);
	const statusSpec = statusFromGoal(goal.status);
	const failurePlain = goal.failureReason ? markdownToPlainText(goal.failureReason) : "";
	const failureHasMarkdown =
		goal.failureReason !== null && failurePlain !== goal.failureReason.trim();
	const metaText = goal.targetId
		? m.tasks_v2_goal_meta_detail({ target: goal.targetId })
		: m.tasks_v2_goal_meta_detail_no_target();

	return (
		<div className="flex h-full min-h-0 flex-1">
			<div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
				<PageHeader
					title={goal.title}
					meta={[
						metaText,
						<StatusBadge key="status" state={statusSpec.state} label={statusSpec.label} />,
					]}
					actions={[...actions, inspectorToggle]}
					{...(compact
						? {
								back: {
									label: m.shell_nav_tasks(),
									onBack: () => void navigate({ to: "/tasks" }),
								},
							}
						: {})}
				/>

				<div className="min-h-0 flex-1 overflow-y-auto">
					<div className="mx-auto flex h-full w-full max-w-form flex-col gap-5 px-6 py-5 max-md:px-4">
						{goal.failureReason ? (
							<Banner tone="danger" variant="block" title={failurePlain}>
								{failureHasMarkdown ? <MessageText markdown text={goal.failureReason} /> : null}
							</Banner>
						) : null}

						{goal.checklist.length > 0 ? <ChecklistStrip items={goal.checklist} /> : null}

						{goal.summary ? (
							<MessageText markdown text={goal.summary} className="text-sm text-ink-soft" />
						) : null}

						<div className="flex items-center justify-between gap-2">
							<SegmentedControl<GoalViewMode>
								size="sm"
								aria-label={m.tasks_v2_nav_goals()}
								value={view}
								onValueChange={setView}
								options={[
									{ value: "steps", label: m.tasks_v2_goal_view_steps() },
									{ value: "transcript", label: m.tasks_v2_goal_view_transcript() },
								]}
							/>
						</div>

						{view === "steps" ? (
							<GoalLedgerView goal={goal} isActive={!terminal} />
						) : (
							<div className="min-h-80 flex-1 overflow-hidden rounded-xl border border-border">
								<GoalTranscript key={goal.sessionId} sessionId={goal.sessionId} />
							</div>
						)}
					</div>
				</div>

				{terminal ? null : <GoalSteerBar goalId={goal.id} />}
			</div>

			<Inspector title={m.tasks_v2_goal_panel_title()}>
				<GoalInspector goal={goal} />
			</Inspector>

			{confirmDialog}
		</div>
	);
}

export function GoalDetailPage() {
	const { goalId = "" } = useParams({ strict: false }) as { goalId?: string };
	const navigate = useNavigate();
	const compact = useMediaQuery("(max-width: 767px)");
	const goalQuery = useQuery({
		...orpc.admin.goals.get.queryOptions({ input: { goalId } }),
		refetchInterval: 3_000,
	});

	if (goalQuery.isPending) {
		return (
			<div className="flex h-full min-h-0 flex-1 flex-col bg-background p-6">
				<Skeleton variant="form" count={4} />
			</div>
		);
	}
	if (goalQuery.isError) {
		return (
			<div className="flex h-full min-h-0 flex-1 flex-col bg-background p-6">
				<ErrorState
					variant="block"
					title={m.goals_action_failed()}
					description={goalQuery.error.message}
					onRetry={() => void goalQuery.refetch()}
				/>
			</div>
		);
	}
	if (!goalQuery.data) {
		return (
			<div className="flex h-full min-h-0 flex-1 flex-col bg-background">
				<PageHeader
					title={m.tasks_v2_nav_goals()}
					{...(compact
						? {
								back: {
									label: m.shell_nav_tasks(),
									onBack: () => void navigate({ to: "/tasks" }),
								},
							}
						: {})}
				/>
				<div className="p-6 text-sm text-muted-foreground">{m.goals_not_found()}</div>
			</div>
		);
	}

	return <GoalDetailLoaded goal={goalQuery.data} />;
}
