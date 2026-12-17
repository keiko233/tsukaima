"use client";

import { useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { ChevronLeft, PanelRight } from "lucide-react";
import { useState } from "react";
import { TERMINAL_GOAL_STATUSES } from "@tsukaima/contracts";
import { Button } from "@tsukaima/ui/components/motion/button";
import {
	Resizable,
	ResizableHandle,
	ResizablePanel,
} from "@tsukaima/ui/components/editorial/resizable";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";
import { useShellNavigation } from "../../_modules/shell/admin-shell";
import { GoalControls } from "./goal-controls";
import { GoalInspector } from "./goal-inspector";
import { GoalSteerBar } from "./goal-steer-bar";
import { GoalTranscript } from "./goal-transcript";

/**
 * Goal run view laid out like the chat and workspace pages: header, live transcript with the
 * steer composer underneath, and a right-hand inspector for objective, budget and events.
 */
export function GoalDetailPage() {
	const { goalId } = useParams({ from: "/(goals)/goals/$goalId" });
	const { mobile, showSidebar } = useShellNavigation();
	const wide = useMediaQuery("(min-width: 1024px)");
	const [inspectorOpen, setInspectorOpen] = useState(true);
	const [drawerOpen, setDrawerOpen] = useState(false);
	const goalQuery = useQuery({
		...orpc.admin.goals.get.queryOptions({ input: { goalId } }),
		refetchInterval: 3_000,
	});

	if (goalQuery.isPending) {
		return <div className="p-6 text-xs text-muted-foreground">{m.goals_loading()}</div>;
	}
	const goal = goalQuery.data;
	if (goal === null || goal === undefined) {
		return <div className="p-6 text-xs text-muted-foreground">{m.goals_not_found()}</div>;
	}
	const terminal = TERMINAL_GOAL_STATUSES.has(goal.status);
	const open = wide ? inspectorOpen : drawerOpen;
	const toggleInspector = () => {
		if (wide) setInspectorOpen((current) => !current);
		else setDrawerOpen((current) => !current);
	};

	return (
		<div className="flex h-full min-h-0 flex-col">
			<header className="flex h-12 min-h-12 shrink-0 items-center gap-2 border-b border-border px-2.5 sm:px-3.5">
				{mobile ? (
					<Button
						variant="ghost"
						size="icon"
						onClick={showSidebar}
						aria-label={m.topbar_back_to_sidebar()}
						className="size-7 rounded-md"
					>
						<ChevronLeft className="size-4" />
					</Button>
				) : null}
				<h1 className="min-w-0 shrink truncate text-[14px] leading-6 font-semibold text-ink">
					{goal.title}
				</h1>
				<span className="shrink-0 rounded bg-primary/15 px-2 py-0.5 font-mono text-[11px] font-medium text-primary">
					{goal.status}
				</span>
				<span className="hidden shrink-0 font-mono text-[11px] text-muted-foreground sm:inline">
					{goal.adapterKind}
					{goal.targetId ? ` · ${goal.targetId}` : ""} · {goal.stage}
				</span>
				<div className="flex-1" />
				<GoalControls goal={goal} />
				<Button
					type="button"
					variant={open ? "secondary" : "ghost"}
					size="xs"
					className="h-7 shrink-0 gap-1 rounded-md px-1.5"
					aria-pressed={open}
					aria-label={m.inspector_action()}
					title={m.inspector_action()}
					onClick={toggleInspector}
				>
					<PanelRight className="size-3.5" />
				</Button>
			</header>

			<Resizable
				orientation="horizontal"
				autoSaveId="tsukaima.webui.goal-inspector-width"
				className="min-h-0 flex-1"
			>
				<ResizablePanel id="goal-content" minSize="320px" className="flex min-w-0 flex-col">
					<div className="relative min-h-0 flex-1">
						<GoalTranscript key={goal.sessionId} sessionId={goal.sessionId} />
					</div>
					{terminal ? null : <GoalSteerBar goalId={goal.id} />}
				</ResizablePanel>
				{wide && inspectorOpen ? (
					<>
						<ResizableHandle
							aria-label={m.inspector_resize()}
							className="-mx-[2px] w-[5px] cursor-col-resize bg-transparent outline-none transition-colors hover:bg-[var(--accent-ink)]/25 focus-visible:bg-[var(--accent-ink)]/35"
						/>
						<ResizablePanel
							id="goal-inspector"
							defaultSize="320px"
							minSize="260px"
							maxSize="480px"
							className="min-w-0"
						>
							<aside
								aria-label={m.inspector_title()}
								className="h-full min-w-0 border-l border-border bg-sidebar"
							>
								<GoalInspector goal={goal} onClose={() => setInspectorOpen(false)} />
							</aside>
						</ResizablePanel>
					</>
				) : null}
			</Resizable>

			{!wide && drawerOpen ? (
				<div className="fixed inset-0 z-40 flex justify-end">
					<button
						type="button"
						aria-label={m.inspector_close()}
						onClick={() => setDrawerOpen(false)}
						className="absolute inset-0 bg-black/40 backdrop-blur-[1px]"
					/>
					<aside
						aria-label={m.inspector_title()}
						className="relative z-10 h-full w-[320px] max-w-[90vw] border-l border-border bg-sidebar shadow-xl"
					>
						<GoalInspector goal={goal} onClose={() => setDrawerOpen(false)} />
					</aside>
				</div>
			) : null}
		</div>
	);
}
