"use client";

import { Bot } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@tsukaima/ui/lib/utils";
import type { SubagentActivityContent } from "@/lib/tanstack-ai/tsukaima-messages";
import { m } from "@/paraglide/messages";

function subagentStatusLabel(status: SubagentActivityContent["status"]): string {
	switch (status) {
		case "running":
			return m.live_run_working();
		case "failed":
			return m.live_run_failed();
		case "done":
			return m.live_run_phase_settled();
	}
}

function subagentStatusClass(status: SubagentActivityContent["status"]): string {
	switch (status) {
		case "running":
			return "text-primary";
		case "failed":
			return "text-destructive";
		case "done":
			return "text-muted-foreground";
	}
}

/**
 * Compact nested card for a child Coding Agent turn.
 *
 * Child parts render in normal document flow inside the parent transcript; the card never owns
 * its own scroll region, so a long subagent turn grows the parent instead of trapping a scroller.
 */
export function SubagentCard({
	children,
	content,
}: {
	/** Nested `LiveTurnPartsView` for the child's own reasoning/tools/text. */
	readonly children?: ReactNode;
	readonly content: SubagentActivityContent;
}) {
	return (
		<div className="flex w-full min-w-0 flex-col items-start gap-1 rounded-md border border-border/60 bg-muted/20 px-2 py-1">
			<div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px] leading-5 text-muted-foreground">
				<Bot aria-hidden="true" className="size-3 shrink-0" />
				<span className="min-w-0 truncate font-medium text-foreground/85">{content.name}</span>
				<span aria-hidden="true" className="text-muted-foreground/40">
					·
				</span>
				<span className={cn("shrink-0", subagentStatusClass(content.status))}>
					{subagentStatusLabel(content.status)}
				</span>
			</div>
			{content.error === undefined ? null : (
				<p className="max-w-full text-left text-[11px] leading-5 text-destructive">
					{content.error}
				</p>
			)}
			{children}
		</div>
	);
}
