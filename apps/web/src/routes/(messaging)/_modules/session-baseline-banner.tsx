"use client";

import { Link } from "@tanstack/react-router";
import { ChevronDown, History, Loader2, TriangleAlert } from "lucide-react";
import { useState } from "react";
import type { SessionBaseline } from "@tsukaima/contracts";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";
import { ExpandableText } from "./expandable-text";

function methodLabel(baseline: SessionBaseline): string {
	switch (baseline.method) {
		case "llm":
			return m.baseline_method_llm();
		case "carry-forward":
			return m.baseline_method_carry_forward();
		case "fallback":
			return m.baseline_method_fallback();
		case "none":
			return m.baseline_method_none();
	}
}

/**
 * Banner for a session's cross-day handoff: the summary this session inherited from the session
 * that preceded it, or the fact that the compaction is still running.
 *
 * Nothing renders when a session carries no baseline at all, which is every session that did not
 * come from a rollover.
 */
export function SessionBaselineBanner({
	baseline,
}: {
	baseline: SessionBaseline | null | undefined;
}) {
	const [open, setOpen] = useState(false);
	if (baseline === null || baseline === undefined) return null;
	if (baseline.status === "none") return null;

	const sourceTitle = baseline.sourceSessionTitle?.trim();
	const summary = baseline.summaryText?.trim() ?? "";

	return (
		<section
			aria-live="polite"
			className={cn(
				"mx-auto w-full max-w-4xl shrink-0 px-3 pt-2 sm:px-5",
				baseline.status === "failed" && "text-warning",
			)}
		>
			<div className="rounded-lg border border-border bg-card px-2.5 py-1.5 text-[11px]">
				<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
					{baseline.status === "compacting" ? (
						<Loader2 aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-accent-ink" />
					) : baseline.status === "failed" ? (
						<TriangleAlert aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
					) : (
						<History aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
					)}
					<span className="font-medium text-ink">{m.baseline_title()}</span>
					{baseline.status === "compacting" ? (
						<span className="text-muted-foreground">{m.baseline_compacting()}</span>
					) : baseline.status === "failed" ? (
						<span className="text-muted-foreground">{m.baseline_failed()}</span>
					) : (
						<>
							<span className="text-muted-foreground">{m.baseline_ready()}</span>
							<span className="rounded-full border border-accent-line bg-accent-soft px-1.5 leading-4 text-[10px] font-medium text-accent-ink">
								{methodLabel(baseline)}
							</span>
							<span className="font-mono text-[10px] tabular-nums text-muted-foreground">
								{m.baseline_chars({ chars: String(baseline.summaryChars) })}
							</span>
						</>
					)}
					{baseline.sourceSessionId !== null &&
					sourceTitle !== undefined &&
					sourceTitle.length > 0 ? (
						<Link
							className="min-w-0 truncate text-accent-ink hover:underline"
							params={{ sessionId: baseline.sourceSessionId }}
							title={m.baseline_source_link()}
							to="/chat/$sessionId"
						>
							{m.baseline_source({ title: sourceTitle })}
						</Link>
					) : null}
					{summary.length > 0 ? (
						<button
							type="button"
							aria-expanded={open}
							onClick={() => setOpen((value) => !value)}
							className="ml-auto inline-flex shrink-0 cursor-pointer items-center gap-1 text-muted-foreground transition-colors outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-ring"
						>
							<ChevronDown
								aria-hidden="true"
								className={cn("size-3 transition-transform duration-150", open && "rotate-180")}
							/>
							{open ? m.baseline_summary_hide() : m.baseline_summary_toggle()}
						</button>
					) : null}
				</div>
				{open && summary.length > 0 ? (
					<ExpandableText
						as="pre"
						className="mt-1.5 rounded-sm border border-border bg-sunk p-2 font-mono text-[11px] text-ink"
						text={summary}
					/>
				) : null}
			</div>
		</section>
	);
}
