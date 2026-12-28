"use client";

import { ChevronDown } from "lucide-react";
import { type ReactNode, useState } from "react";
import { StatusIcon } from "@tsukaima/ui/components/status";
import { cn } from "@tsukaima/ui/lib/utils";
import { useRunCardDefault } from "@/lib/run-card-preference";
import type { SubagentActivityContent } from "@/lib/tanstack-ai/tsukaima-messages";

/**
 * A child Coding Agent turn as one run-card row with its own expandable steps, indented one
 * level. The child's parts render in normal document flow inside the parent transcript; the row
 * never owns a scroll region, so a long subagent turn grows the parent instead of trapping a
 * scroller.
 */
export function SubagentCard({
	children,
	content,
}: {
	/** Nested `LiveTurnPartsView` for the child's own reasoning/tools/text. */
	readonly children?: ReactNode;
	readonly content: SubagentActivityContent;
}) {
	const preference = useRunCardDefault();
	const [userOpen, setUserOpen] = useState<boolean | undefined>(undefined);
	const expandable = children !== undefined && children !== null;
	const defaultOpen =
		preference === "expanded" || (preference === "current" && content.status === "running");
	const open = expandable && (userOpen ?? (defaultOpen || content.status === "failed"));
	const header = (
		<>
			<StatusIcon
				aria-hidden
				size={14}
				state={
					content.status === "running"
						? "run"
						: content.status === "failed"
							? "bad"
							: "ok"
				}
			/>
			<span
				className={cn(
					"min-w-0 truncate font-mono",
					content.status === "failed" ? "text-destructive" : "text-ink-soft",
				)}
			>
				{content.name}
			</span>
			{expandable ? (
				<ChevronDown
					aria-hidden="true"
					className={cn("ms-auto size-3 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")}
				/>
			) : null}
		</>
	);
	const headerClass =
		"flex min-h-6 w-full min-w-0 items-center gap-2 rounded-sm px-1.5 text-left text-xs leading-5";
	return (
		<div className="flex w-full min-w-0 flex-col gap-0.5">
			{expandable ? (
				<button
					type="button"
					aria-expanded={open}
					onClick={() => setUserOpen(!open)}
					className={cn(
						headerClass,
						"text-muted-foreground outline-none hover:bg-line2 focus-visible:ring-2 focus-visible:ring-ring",
					)}
				>
					{header}
				</button>
			) : (
				<div className={cn(headerClass, "text-muted-foreground")}>{header}</div>
			)}
			{content.error === undefined ? null : (
				<p className="max-w-full ps-6 text-left text-xs leading-5 text-destructive">{content.error}</p>
			)}
			{open ? <div className="ps-4">{children}</div> : null}
		</div>
	);
}
