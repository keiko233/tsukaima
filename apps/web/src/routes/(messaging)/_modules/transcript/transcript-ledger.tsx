"use client";

import { useMutation } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import type { RunSegmentStatus } from "@tsukaima/contracts";
import { computeRunStepCount } from "@tsukaima/contracts";
import {
	ErrorState,
	RunLedger,
	SegmentedControl,
	TextLink,
	type LedgerStep,
	type StatusKey,
} from "@tsukaima/ui";
import { client, orpc } from "@/lib/api";
import { runRoundsToProcessRounds, type ProcessRound } from "@/lib/process-rounds";
import { statusFromRunSegment } from "@/lib/status";
import type { SubagentActivityContent } from "@/lib/tanstack-ai/tsukaima-messages";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import {
	formatDurationLabel,
	formatLiveTimer,
	setLedgerDensity,
	useLedgerDensity,
} from "./transcript-density";
import {
	phaseLabel,
	roundsToSteps,
	segmentStatusWord,
	summarizeStepTitles,
} from "./transcript-ledger-helpers";

function formatDoneSummary(count: number, summary: string): string {
	if (summary) {
		return count === 1
			? m.chats_ledger_done_one({ count, summary })
			: m.chats_ledger_done({ count, summary });
	}
	return count === 1 ? m.chats_ledger_done_short_one({ count }) : m.chats_ledger_done_short({ count });
}

function resolveBarState(
	working: boolean,
	segmentStatus: RunSegmentStatus | undefined,
	failureDetail: string | undefined,
): StatusKey {
	if (working) return "run";
	if (failureDetail || segmentStatus === "failed") return "bad";
	if (segmentStatus) return statusFromRunSegment(segmentStatus).state;
	return "ok";
}

export function TranscriptLedger({
	sessionId,
	rounds,
	subagents = [],
	working,
	defaultOpen = false,
	showDensityControl = false,
	renderDiffOutput,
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
	readonly defaultOpen?: boolean | undefined;
	readonly showDensityControl?: boolean | undefined;
	readonly renderDiffOutput?: ((diff: string) => ReactNode) | undefined;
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

	const allSteps = roundsToSteps(rounds, subagents, density, working, renderDiffOutput);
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

	const isFailed = Boolean(failureDetail) || segmentStatus === "failed";
	const hasOutcome =
		isFailed ||
		segmentStatus === "steered" ||
		segmentStatus === "interrupted" ||
		segmentStatus === "suppressed";
	if (allSteps.length === 0 && !working && !hasOutcome) return null;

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
	const barState = resolveBarState(working, segmentStatus, failureDetail);
	const hasThinkingOnly =
		computedCount === 0 && rounds.some((round) => round.thinking.trim().length > 0);
	const doneCount = computedCount > 0 ? computedCount : allSteps.length;
	const summary = working
		? m.chats_ledger_running({
				phase: phaseLabel(phase),
				step: Math.max(1, computedCount),
			})
		: isFailed
			? m.chats_ledger_failed({ reason: failureDetail ?? segmentStatusWord("failed") })
			: segmentStatus &&
				  (segmentStatus === "steered" ||
						segmentStatus === "interrupted" ||
						segmentStatus === "suppressed")
				? `${segmentStatusWord(segmentStatus)}${summaryTitles ? `：${summaryTitles}` : ""}`
				: hasThinkingOnly
					? m.run_step_thinking()
					: formatDoneSummary(doneCount, summaryTitles);

	const fallbackSteps: LedgerStep[] =
		visibleSteps.length > 0
			? visibleSteps
			: [
					{
						id: "active-phase",
						state: barState,
						title: working
							? phaseLabel(phase)
							: isFailed
								? (failureDetail ?? segmentStatusWord("failed"))
								: segmentStatus && hasOutcome
									? segmentStatusWord(segmentStatus)
									: m.run_steps_empty(),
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

	const effectiveStepCount = Math.max(1, computedCount > 0 ? computedCount : allSteps.length);
	const openSummary =
		elapsed !== undefined
			? m.workspace_ledger_summary({
					duration: elapsed,
					step: effectiveStepCount,
				})
			: m.workspace_ledger_summary_no_duration({
					step: effectiveStepCount,
				});

	if (showDensityControl) {
		return (
			<div className="w-full max-w-full space-y-2">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<span className="min-w-0 wrap-anywhere text-sm text-muted-foreground tabular-nums">
						{openSummary}
					</span>
					<div className="flex items-center gap-2">
						{working && sessionId && !disconnected ? (
							<TextLink onClick={() => abortMutation.mutate({ sessionId })}>
								{m.workspace_stop_action()}
							</TextLink>
						) : null}
						<SegmentedControl
							aria-label={m.chats_density_standard()}
							size="sm"
							value={density}
							onValueChange={setLedgerDensity}
							options={[
								{ value: "brief", label: m.workspace_density_brief() },
								{ value: "standard", label: m.workspace_density_standard() },
								{ value: "detailed", label: m.workspace_density_detailed() },
							]}
						/>
					</div>
				</div>
				<RunLedger
					className="w-full max-w-full"
					label={openSummary}
					density={density}
					steps={fallbackSteps}
				/>
			</div>
		);
	}

	return (
		<RunLedger
			className="w-full max-w-full"
			label={summary}
			density={density}
			steps={fallbackSteps}
			collapsible={{
				defaultOpen,
				elapsed,
				state: barState,
				summary,
				...(working && sessionId && !disconnected
					? { onStop: () => abortMutation.mutate({ sessionId }) }
					: {}),
			}}
		/>
	);
}

export function LazyTranscriptLedger({
	sessionId,
	segmentId,
	defaultOpen = false,
	showDensityControl = false,
	renderDiffOutput,
	deliveredTexts,
	durationMs,
	hasThinking,
	roundCount,
	stepCount,
	segmentStatus,
	failureDetail,
}: {
	readonly sessionId: string;
	readonly segmentId: string;
	readonly defaultOpen?: boolean | undefined;
	readonly showDensityControl?: boolean | undefined;
	readonly renderDiffOutput?: ((diff: string) => ReactNode) | undefined;
	readonly deliveredTexts?: ReadonlySet<string> | undefined;
	readonly durationMs?: number | undefined;
	readonly hasThinking?: boolean | undefined;
	readonly roundCount: number;
	readonly stepCount?: number | undefined;
	readonly segmentStatus?: RunSegmentStatus | undefined;
	readonly failureDetail?: string | undefined;
}) {
	const density = useLedgerDensity();
	const [open, setOpen] = useState(defaultOpen);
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

	useEffect(() => {
		if (defaultOpen && rounds === undefined && !loading && loadError === null) {
			void loadRounds();
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [defaultOpen, segmentId, sessionId]);

	if (rounds !== undefined) {
		return (
			<TranscriptLedger
				sessionId={sessionId}
				rounds={rounds}
				working={false}
				defaultOpen={open}
				showDensityControl={showDensityControl}
				renderDiffOutput={renderDiffOutput}
				durationMs={durationMs}
				segmentStatus={segmentStatus}
				failureDetail={failureDetail}
				stepCount={stepCount}
			/>
		);
	}

	const count = stepCount ?? roundCount;
	const isFailed = Boolean(failureDetail) || segmentStatus === "failed";
	const hasOutcome =
		isFailed ||
		segmentStatus === "steered" ||
		segmentStatus === "interrupted" ||
		segmentStatus === "suppressed";
	const thinkingOnly = count === 0 && hasThinking === true;
	if (count === 0 && !hasOutcome && !thinkingOnly) return null;

	const barState = resolveBarState(false, segmentStatus, failureDetail);
	const summary = isFailed
		? m.chats_ledger_failed({ reason: failureDetail ?? segmentStatusWord("failed") })
		: segmentStatus &&
			  (segmentStatus === "steered" ||
					segmentStatus === "interrupted" ||
					segmentStatus === "suppressed")
			? segmentStatusWord(segmentStatus)
			: thinkingOnly
				? m.run_step_thinking()
				: formatDoneSummary(count, "");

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
			: [
					{
						id: "empty",
						state: barState,
						title: isFailed
							? (failureDetail ?? segmentStatusWord("failed"))
							: segmentStatus && hasOutcome
								? segmentStatusWord(segmentStatus)
								: m.run_steps_empty(),
					},
				];

	return (
		<RunLedger
			className="w-full max-w-full"
			label={summary}
			density={density}
			steps={steps}
			collapsible={{
				open,
				state: barState,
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
