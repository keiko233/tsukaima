import type { LiveRunPhase, RunSegmentStatus } from "@tsukaima/contracts";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";

export type RunStatusTone =
	| "working"
	| "retry"
	| "steered"
	| "interrupted"
	| "failed"
	| "completed";

export function phaseLabel(phase: LiveRunPhase | undefined, working: boolean): string {
	if (!working) return m.live_run_phase_settled();
	switch (phase) {
		case "retry":
			return m.live_run_phase_retry();
		case "thinking":
			return m.live_run_phase_thinking();
		case "tool_calls":
			return m.live_run_phase_tool_calls();
		case "tools":
			return m.live_run_phase_tools();
		case "writing":
			return m.live_run_phase_writing();
		case "settled":
			return m.live_run_phase_settled();
		case "queued":
		case undefined:
			return m.live_run_phase_queued();
	}
}

/**
 * One semantic status for a run or segment. Settled work is muted, never red: red is reserved
 * for actual failures so a completed turn cannot look broken.
 */
export function statusTone(input: {
	readonly status?: RunSegmentStatus | undefined;
	readonly phase?: LiveRunPhase | undefined;
	readonly failure?: string | undefined;
	readonly working: boolean;
}): RunStatusTone {
	if (input.failure !== undefined || input.status === "failed") return "failed";
	if (input.status === "steered") return "steered";
	if (input.status === "interrupted") return "interrupted";
	if (input.status === "suppressed") return "completed";
	if (!input.working) return "completed";
	return input.phase === "retry" ? "retry" : "working";
}

export function statusToneClass(tone: RunStatusTone): string {
	switch (tone) {
		case "working":
		case "completed":
			return "text-muted-foreground";
		case "retry":
		case "steered":
		case "interrupted":
			return "text-warning";
		case "failed":
			return "text-destructive";
	}
}

export function statusToneLabel(input: {
	readonly status?: RunSegmentStatus | undefined;
	readonly phase?: LiveRunPhase | undefined;
	readonly failure?: string | undefined;
	readonly working: boolean;
}): string {
	if (input.failure !== undefined || input.status === "failed") return m.live_run_failed();
	if (input.status === "steered") return m.run_segment_status_steered();
	if (input.status === "interrupted") return m.run_segment_status_interrupted();
	if (input.status === "suppressed") return m.run_segment_status_suppressed();
	if (!input.working) return m.live_run_phase_settled();
	return phaseLabel(input.phase, true);
}

/** Inline semantic status label with an optional live elapsed timer. */
export function RunStatusLabel({
	status,
	phase,
	failure,
	working,
	elapsedSeconds,
	className,
}: {
	status?: RunSegmentStatus | undefined;
	phase?: LiveRunPhase | undefined;
	failure?: string | undefined;
	working: boolean;
	elapsedSeconds?: number | undefined;
	className?: string;
}) {
	const tone = statusTone({ failure, phase, status, working });
	// A settled, healthy run needs no label; only live work, warnings and failures are shown.
	if (tone === "completed") return null;
	return (
		<span className={cn("inline-flex min-w-0 items-center gap-1", className)}>
			<span className={cn("truncate", statusToneClass(tone))}>
				{statusToneLabel({ failure, phase, status, working })}
			</span>
			{working && elapsedSeconds !== undefined ? (
				<span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
					{elapsedSeconds}s
				</span>
			) : null}
		</span>
	);
}
