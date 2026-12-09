"use client";

import { Activity, ChevronDown } from "lucide-react";
import { useState } from "react";
import type { RunSegmentSummary } from "@tsukaima/contracts";
import { cn } from "@tsukaima/ui/lib/utils";
import type { HarnessLiveTurn } from "@/lib/use-harness-session";
import { m } from "@/paraglide/messages";
import { LiveTurnPartsView } from "./live-run-message";
import {
	RunRoundsView,
	runSegmentStatusLabel,
	runSegmentTriggerLabel,
	TurnActivity,
} from "./run-step-items";
import { statusTone, statusToneClass } from "./run-status";

/**
 * Expandable record of how one assistant answer was produced.
 *
 * The persisted segment carries the rounds, so the answer can show its reasoning and tools
 * without another request. There is deliberately no `sessions.runSteps` fallback: a second query
 * with `enabled: false` left the disclosure stuck on a "loading" label even after the data was
 * already on the page.
 */
export function RunSteps({
	markdown = false,
	segment,
}: {
	markdown?: boolean;
	/** Segment already attached to this answer, with its rounds when the page carried them. */
	segment?: RunSegmentSummary;
}) {
	if (segment === undefined || segment.rounds.length === 0) return null;
	return (
		<TurnActivity
			className="mb-1.5 max-w-[46rem]"
			elapsedSeconds={
				segment.durationMs === null ? undefined : Math.round((segment.durationMs / 1_000) * 10) / 10
			}
			markdown={markdown}
			rounds={segment.rounds}
		/>
	);
}

/**
 * A segment with no final assistant row: steered away, interrupted, suppressed, failed, or still
 * streaming. It stays at its own `seq` so the steer/interrupt message that follows it reads in
 * the same order it happened, and its preserved rounds stay available on demand.
 *
 * When a Harness live turn overlays the running segment, its `ViewPart[]` render through
 * `LiveTurnPartsView`; a settled segment falls back to its persisted rounds. Neither path owns a
 * scroll region.
 */
export function RunSegmentCard({
	deliveredTexts = [],
	segment,
	liveTurn,
	markdown = false,
	now,
}: {
	deliveredTexts?: readonly string[];
	segment: RunSegmentSummary;
	liveTurn?: HarnessLiveTurn | undefined;
	markdown?: boolean;
	now?: number;
}) {
	const [open, setOpen] = useState(
		() =>
			segment.status === "running" ||
			segment.status === "interrupted" ||
			segment.status === "failed",
	);
	const working =
		liveTurn !== undefined &&
		(liveTurn.status === "running" || liveTurn.status === "requires_action") &&
		liveTurn.error === undefined;
	const status: RunSegmentSummary["status"] =
		liveTurn?.error !== undefined
			? "failed"
			: liveTurn !== undefined && !working
				? "completed"
				: segment.status;
	const rounds = segment.rounds;
	const failure = segment.failureDetail ?? liveTurn?.error;
	const hasLiveParts = liveTurn !== undefined && liveTurn.parts.length > 0;
	const hasActivity =
		hasLiveParts ||
		rounds.length > 0 ||
		failure !== undefined ||
		status === "running" ||
		status === "interrupted" ||
		status === "failed" ||
		liveTurn !== undefined;
	const elapsed =
		working && now !== undefined && liveTurn !== undefined
			? Math.max(0, Math.floor((now - liveTurn.startedAtMs) / 1_000))
			: undefined;
	const durationSeconds =
		elapsed ??
		(segment.durationMs === null ? undefined : Math.round((segment.durationMs / 1_000) * 10) / 10);
	const tone = statusTone({ failure, status, working });
	return (
		<div className="flex w-full max-w-[46rem] flex-col items-start gap-1 rounded-lg border border-dashed border-border/70 bg-muted/20 px-2.5 py-1.5">
			<div className="flex w-full min-w-0 flex-wrap items-center gap-1.5 text-[11px] leading-5 text-muted-foreground">
				<Activity aria-hidden="true" className="size-3 shrink-0" />
				<span className="font-medium text-foreground/80">{m.run_segment_title()}</span>
				<span className="rounded bg-background/70 px-1.5 text-[10px] text-muted-foreground">
					{runSegmentTriggerLabel(segment.triggerKind)}
				</span>
				<span className={cn("rounded px-1.5 text-[10px] font-medium", statusToneClass(tone))}>
					{runSegmentStatusLabel(status)}
				</span>
				{durationSeconds === undefined ? null : (
					<span className="tabular-nums text-muted-foreground/60">{durationSeconds}s</span>
				)}
				{hasActivity ? (
					<button
						type="button"
						onClick={() => setOpen((value) => !value)}
						aria-expanded={open}
						className="ms-auto inline-flex items-center gap-1 rounded px-1 py-0.5 outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
					>
						<span>{open ? m.run_steps_summary() : m.run_steps_show()}</span>
						<ChevronDown
							aria-hidden="true"
							className={cn("size-3 transition-transform", open && "rotate-180")}
						/>
					</button>
				) : null}
			</div>
			{failure === undefined ? null : (
				<p className="max-w-full text-left text-[11px] leading-5 text-destructive">{failure}</p>
			)}
			{open && liveTurn !== undefined && liveTurn.parts.length > 0 ? (
				<LiveTurnPartsView
					deliveredTexts={deliveredTexts}
					markdown={markdown}
					parts={liveTurn.parts}
					working={working}
				/>
			) : open && rounds.length > 0 ? (
				<RunRoundsView
					expandThinking={working || status === "interrupted" || status === "failed"}
					markdown={markdown}
					rounds={rounds}
				/>
			) : null}
		</div>
	);
}
