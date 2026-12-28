"use client";

import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import type { RunSegmentStatus } from "@tsukaima/contracts";
import {
	CodeBlock,
	ErrorState,
	RunLedger,
	TextLink,
	type LedgerDensity,
	type LedgerStep,
	type StatusKey,
} from "@tsukaima/ui";
import { computeRunStepCount } from "@tsukaima/contracts";
import { client, orpc } from "@/lib/api";
import { runRoundsToProcessRounds, type ProcessRound } from "@/lib/process-rounds";
import type { SubagentActivityContent } from "@/lib/tanstack-ai/tsukaima-messages";
import { statusFromRunSegment } from "@/lib/status";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatDurationLabel, formatLiveTimer, useLedgerDensity } from "./transcript-density";

function segmentStatusWord(status: RunSegmentStatus): string {
	switch (status) {
		case "running":
			return m.run_segment_status_running();
		case "steered":
			return m.run_segment_status_steered();
		case "completed":
			return m.run_segment_status_completed();
		case "interrupted":
			return m.run_segment_status_interrupted();
		case "suppressed":
			return m.run_segment_status_suppressed();
		case "failed":
			return m.run_segment_status_failed();
	}
}

function phaseLabel(phase: string | undefined): string {
	switch (phase) {
		case "queued":
			return m.live_run_phase_queued();
		case "retry":
			return m.live_run_phase_retry();
		case "thinking":
			return m.live_run_phase_thinking();
		case "tool-calls":
			return m.live_run_phase_tool_calls();
		case "tools":
			return m.live_run_phase_tools();
		case "writing":
			return m.live_run_phase_writing();
		default:
			return m.live_run_phase_queued();
	}
}

function roundsToSteps(
	rounds: readonly ProcessRound[],
	subagents: readonly SubagentActivityContent[],
	density: LedgerDensity,
	working: boolean,
): LedgerStep[] {
	const steps: LedgerStep[] = [];
	for (const round of rounds) {
		const roundKey = `round-${round.roundIndex}`;
		if (density !== "brief" && (round.model || round.thinking.trim().length > 0)) {
			steps.push({
				id: `${roundKey}-thinking`,
				state: round.active && working ? "run" : "ok",
				title: round.model ? `${m.run_step_thinking()} · ${round.model}` : m.run_step_thinking(),
				meta: formatDurationLabel(round.durationMs),
				...(density === "detailed" && round.thinking.trim().length > 0
					? { detail: round.thinking.trim() }
					: {}),
			});
		}
		for (const tool of round.tools) {
			const state: StatusKey =
				tool.state === "running" ? "run" : tool.isError ? "bad" : "ok";
			const outputParts: string[] = [];
			if (tool.argumentsText.trim().length > 0) {
				outputParts.push(`${m.tool_call_input()}\n${tool.argumentsText.trim()}`);
			}
			if (tool.output.trim().length > 0) {
				outputParts.push(`${m.tool_call_output()}\n${tool.output.trim()}`);
			}
			steps.push({
				id: `${roundKey}-tool-${tool.id}`,
				state,
				title: tool.name,
				...(tool.isError
					? {
							detail: tool.output.trim() || m.tool_call_no_output(),
							outputKind: "failure" as const,
						}
					: density === "detailed" && outputParts.length > 0
						? {
								output: <CodeBlock code={outputParts.join("\n\n")} maxHeight={200} />,
								outputKind: "raw" as const,
							}
						: {}),
			});
		}
		if (round.failure) {
			steps.push({
				id: `${roundKey}-failure`,
				state: "bad",
				title: m.live_run_failed(),
				detail: round.failure,
				outputKind: "failure",
			});
		}
	}
	for (const [index, subagent] of subagents.entries()) {
		const state: StatusKey =
			subagent.status === "running"
				? "run"
				: subagent.status === "failed"
					? "bad"
					: "ok";
		steps.push({
			id: `subagent-${subagent.id}-${index}`,
			state,
			title: subagent.name,
			...(subagent.error ? { detail: subagent.error, outputKind: "failure" as const } : {}),
		});
	}
	return steps;
}

function summarizeStepTitles(steps: readonly LedgerStep[]): string {
	return steps
		.map((step) => (typeof step.title === "string" ? step.title : ""))
		.filter((title) => title.length > 0)
		.slice(0, 3)
		.join("、");
}

export function TranscriptLedger({
	sessionId,
	rounds,
	subagents = [],
	working,
	phase,
	elapsedSeconds,
	durationMs,
	segmentStatus,
	failureDetail,
	stepCount: explicitStepCount,
}: {
	readonly sessionId?: string | undefined;
	readonly rounds: readonly ProcessRound[];
	readonly subagents?: readonly SubagentActivityContent[];
	readonly working: boolean;
	readonly phase?: string | undefined;
	readonly elapsedSeconds?: number | undefined;
	readonly durationMs?: number | undefined;
	readonly segmentStatus?: RunSegmentStatus | undefined;
	readonly failureDetail?: string | undefined;
	readonly stepCount?: number | undefined;
}) {
	const density = useLedgerDensity();
	const toast = useToast();
	const { disconnected } = useConnection();
	const [showEarlier, setShowEarlier] = useState(false);

	const abortMutation = useMutation(
		orpc.admin.sessions.abort.mutationOptions({
			onError: (error) =>
				toast.error(m.command_abort_failed(), { description: errorMessage(error) }),
			onSuccess: (result) => {
				toast.success(
					result.cancelledPendingOutput
						? m.command_abort_done_cancelled()
						: m.command_abort_done(),
				);
			},
		}),
	);

	const allSteps = roundsToSteps(rounds, subagents, density, working);
	const computedCount =
		explicitStepCount ??
		computeRunStepCount(
			rounds.map((round) => ({
				toolCalls: round.tools.map((tool) => ({
					argumentsText: tool.argumentsText,
					isError: tool.isError,
					output: tool.output,
					toolName: tool.name,
				})),
			})),
			{ extraCount: subagents.length },
		);

	if (allSteps.length === 0 && !working && !failureDetail) return null;

	const hiddenCount = !showEarlier && allSteps.length > 8 ? allSteps.length - 8 : 0;
	const visibleSteps: LedgerStep[] = [
		...(hiddenCount > 0
			? [
					{
						id: "earlier-steps",
						state: "ok" as StatusKey,
						title: (
							<TextLink onClick={() => setShowEarlier(true)}>
								{m.run_card_earlier({ n: hiddenCount })}
							</TextLink>
						),
					},
				]
			: []),
		...(hiddenCount > 0 ? allSteps.slice(hiddenCount) : allSteps),
	];

	const summaryTitles = summarizeStepTitles(allSteps);
	const segmentTone = segmentStatus ? statusFromRunSegment(segmentStatus) : undefined;
	const summary = working
		? m.chats_ledger_running({
				phase: phaseLabel(phase),
				step: Math.max(1, computedCount),
			})
		: failureDetail
			? m.chats_ledger_failed({ reason: failureDetail })
			: segmentStatus &&
				  (segmentStatus === "steered" ||
						segmentStatus === "interrupted" ||
						segmentStatus === "suppressed")
				? `${segmentStatusWord(segmentStatus)}${summaryTitles ? `：${summaryTitles}` : ""}`
				: summaryTitles
					? m.chats_ledger_done({ count: Math.max(computedCount, allSteps.length), summary: summaryTitles })
					: m.chats_ledger_done_short({ count: Math.max(computedCount, allSteps.length) });

	const fallbackSteps: LedgerStep[] =
		visibleSteps.length > 0
			? visibleSteps
			: [
					{
						id: "active-phase",
						state: failureDetail ? "bad" : (segmentTone?.state ?? (working ? "run" : "ok")),
						title: working ? phaseLabel(phase) : (failureDetail ?? m.run_steps_empty()),
					},
				];

	const elapsed = working
		? elapsedSeconds === undefined
			? undefined
			: formatLiveTimer(elapsedSeconds)
		: formatDurationLabel(
				durationMs ??
					(rounds.length > 0
						? rounds.reduce((sum, round) => sum + (round.durationMs ?? 0), 0)
						: undefined),
			);

	return (
		<RunLedger
			className="w-full max-w-full"
			label={summary}
			density={density}
			steps={fallbackSteps}
			collapsible={{
				defaultOpen: false,
				elapsed,
				summary,
				...(working && sessionId && !disconnected
					? {
							onStop: () => abortMutation.mutate({ sessionId }),
						}
					: {}),
			}}
		/>
	);
}

export function LazyTranscriptLedger({
	sessionId,
	segmentId,
	deliveredTexts,
	durationMs,
	roundCount,
	stepCount,
	segmentStatus,
	failureDetail,
}: {
	readonly sessionId: string;
	readonly segmentId: string;
	readonly deliveredTexts?: ReadonlySet<string> | undefined;
	readonly durationMs?: number | undefined;
	readonly roundCount: number;
	readonly stepCount?: number | undefined;
	readonly segmentStatus?: RunSegmentStatus | undefined;
	readonly failureDetail?: string | undefined;
}) {
	const density = useLedgerDensity();
	const [open, setOpen] = useState(false);
	const [rounds, setRounds] = useState<ProcessRound[] | undefined>(undefined);
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);

	const loadRounds = async () => {
		if (loading) return;
		setLoading(true);
		setLoadError(null);
		try {
			const res = await client.admin.sessions.runSteps({ runSegmentId: segmentId, sessionId });
			setRounds(runRoundsToProcessRounds(res.rounds ?? [], deliveredTexts));
		} catch (error) {
			setLoadError(errorMessage(error));
		} finally {
			setLoading(false);
		}
	};

	if (rounds !== undefined) {
		return (
			<TranscriptLedger
				sessionId={sessionId}
				rounds={rounds}
				working={false}
				durationMs={durationMs}
				segmentStatus={segmentStatus}
				failureDetail={failureDetail}
				stepCount={stepCount}
			/>
		);
	}

	const count = stepCount ?? roundCount;
	const summary = failureDetail
		? m.chats_ledger_failed({ reason: failureDetail })
		: segmentStatus &&
			  (segmentStatus === "steered" ||
					segmentStatus === "interrupted" ||
					segmentStatus === "suppressed")
			? segmentStatusWord(segmentStatus)
			: m.chats_ledger_done_short({ count });

	const steps: LedgerStep[] = loading
		? [{ id: "loading", state: "run", title: m.run_steps_loading() }]
		: loadError !== null
			? [
					{
						id: "error",
						state: "bad",
						title: (
							<ErrorState
								variant="row"
								title={m.run_steps_load_failed()}
								description={loadError}
								onRetry={() => void loadRounds()}
							/>
						),
					},
				]
			: [{ id: "empty", state: "ok", title: m.run_steps_empty() }];

	return (
		<RunLedger
			className="w-full max-w-full"
			label={summary}
			density={density}
			steps={steps}
			collapsible={{
				open,
				onOpenChange: (next) => {
					setOpen(next);
					if (next && rounds === undefined && !loading) {
						void loadRounds();
					}
				},
				elapsed: formatDurationLabel(durationMs),
				summary,
			}}
		/>
	);
}
