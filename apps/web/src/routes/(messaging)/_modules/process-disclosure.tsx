"use client";

import { ChevronDown, Loader2 } from "lucide-react";
import { useState } from "react";
import type { RunCardDefault } from "@/lib/run-card-preference";
import { m } from "@/paraglide/messages";
import { LiveTurnPartsView } from "./live-run-message";
import { RunCard, type RunCardRow, type RunCardTone } from "./run-card";
import { OutputBlock, ThinkingBlock } from "./run-step-items";
import { SubagentCard } from "./subagent-card";
import { ToolCallRow } from "./tool-call-row";
import { computeRunStepCount } from "@tsukaima/contracts";
import {
	type ProcessRound,
	type ProcessTool,
	runRoundsToProcessRounds,
} from "@/lib/process-rounds";
export { type ProcessRound, type ProcessTool, runRoundsToProcessRounds };

import type { SubagentActivityContent } from "@/lib/tanstack-ai/tsukaima-messages";

function processRows(
	round: ProcessRound,
	input: { readonly markdown: boolean; readonly working: boolean },
): RunCardRow[] {
	const id = `round-${round.roundIndex}`;
	const working = round.active || input.working;
	const rows: RunCardRow[] = [];
	if (round.thinking.trim().length > 0) {
		rows.push({
			key: `${id}-thinking`,
			node: <ThinkingBlock defaultOpen={working} text={round.thinking} working={working} />,
		});
	}
	for (const tool of round.tools) {
		rows.push({
			key: `${id}-tool-${tool.id}`,
			node: (
				<ToolCallRow
					argumentsText={tool.argumentsText}
					isError={tool.isError}
					output={tool.output}
					state={tool.state}
					toolName={tool.name}
				/>
			),
		});
	}
	round.texts.forEach((text, index) =>
		rows.push({
			key: `${id}-text-${index}`,
			node: <OutputBlock markdown={input.markdown} text={text} working={working} />,
		}),
	);
	if (round.failure !== undefined) {
		rows.push({
			key: `${id}-failure`,
			node: (
				<p className="max-w-full px-1.5 text-left text-[12px] leading-5 text-destructive">
					{round.failure}
				</p>
			),
		});
	}
	return rows;
}

function subagentRows(
	subagents: readonly SubagentActivityContent[],
	working: boolean,
): RunCardRow[] {
	return subagents.map((subagent, index) => ({
		key: `subagent-${subagent.id}-${index}`,
		node: (
			<SubagentCard content={subagent}>
				{subagent.parts.length > 0 ? (
					<LiveTurnPartsView
						markdown
						parts={subagent.parts}
						working={working && subagent.status === "running"}
					/>
				) : null}
			</SubagentCard>
		),
	}));
}

/** One run card for a turn: its rounds' reasoning, tool calls and narration plus child agents. */
export function ProcessDisclosure({
	rounds,
	subagents = [],
	markdown,
	working,
	elapsedSeconds,
	hasAnswer = false,
	mode,
}: {
	rounds: readonly ProcessRound[];
	subagents?: readonly SubagentActivityContent[];
	markdown: boolean;
	working: boolean;
	elapsedSeconds?: number | undefined;
	hasAnswer?: boolean;
	mode?: RunCardDefault | undefined;
}) {
	const rows = [
		...rounds.flatMap((round, index) =>
			processRows(round, {
				markdown,
				working: working && !hasAnswer && index === rounds.length - 1,
			}),
		),
		...subagentRows(subagents, working),
	];
	const names = [
		...rounds.flatMap((round) => round.tools.map((tool) => tool.name)),
		...subagents.map((subagent) => subagent.name),
	];
	const stepCount = computeRunStepCount(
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
	const last = rounds.at(-1);
	const tone: RunCardTone | undefined = rounds.some(
		(round) => round.failure !== undefined || round.stopReason === "error",
	)
		? "failed"
		: last?.stopReason === "aborted"
			? "interrupted"
			: undefined;
	const seconds =
		elapsedSeconds ??
		Math.round(rounds.reduce((total, round) => total + (round.durationMs ?? 0), 0) / 1_000);
	if (rows.length === 0) return null;
	return (
		<RunCard
			currentTool={names.at(-1)}
			elapsedSeconds={seconds}
			mode={mode}
			rows={rows}
			stepCount={stepCount}
			tone={tone}
			working={working}
		/>
	);
}

/** Collapsed run-card trigger that fetches full segment rounds only when expanded. */
export function LazyProcessDisclosure({
	deliveredTexts,
	durationMs,
	hasAnswer = false,
	markdown,
	roundCount,
	segmentId,
	sessionId,
	stepCount,
}: {
	deliveredTexts?: ReadonlySet<string> | undefined;
	durationMs?: number | undefined;
	hasAnswer?: boolean;
	markdown: boolean;
	roundCount: number;
	segmentId: string;
	sessionId: string;
	stepCount?: number | undefined;
}) {
	const [rounds, setRounds] = useState<ProcessRound[] | undefined>(undefined);
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | undefined>(undefined);

	if (rounds !== undefined) {
		return (
			<ProcessDisclosure
				elapsedSeconds={
					durationMs === undefined ? undefined : Math.round((durationMs / 1_000) * 10) / 10
				}
				hasAnswer={hasAnswer}
				markdown={markdown}
				mode="expanded"
				rounds={rounds}
				working={false}
			/>
		);
	}

	const seconds = durationMs === undefined ? undefined : Math.round((durationMs / 1_000) * 10) / 10;
	const loadRounds = async () => {
		if (loading) return;
		setLoading(true);
		setLoadError(undefined);
		try {
			const { client } = await import("@/lib/api");
			const res = await client.admin.sessions.runSteps({ runSegmentId: segmentId, sessionId });
			setRounds(runRoundsToProcessRounds(res.rounds ?? [], deliveredTexts));
		} catch (error) {
			setLoadError(error instanceof Error ? error.message : String(error));
		} finally {
			setLoading(false);
		}
	};

	return (
		<div className="w-full max-w-[46rem] overflow-hidden rounded-lg border border-border bg-sidebar">
			<button
				type="button"
				aria-expanded={false}
				disabled={loading}
				onClick={() => void loadRounds()}
				className="flex min-h-11 w-full items-center gap-2.5 px-3 text-left text-[12px] outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8"
			>
				{loading ? (
					<Loader2 aria-hidden="true" className="size-3 shrink-0 animate-spin text-ink-soft" />
				) : null}
				<span className="shrink-0 font-mono text-ink">
					{(stepCount ?? roundCount) > 0
						? m.run_card_steps({ n: stepCount ?? roundCount })
						: m.run_steps_summary()}
				</span>
				<span className="flex-1" />
				{seconds === undefined ? null : (
					<span className="shrink-0 font-mono tabular-nums text-muted-foreground">{seconds}s</span>
				)}
				<ChevronDown aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
			</button>
			{loadError === undefined ? null : (
				<div
					role="alert"
					className="flex items-center justify-between gap-2 border-t border-border px-3 py-2 text-[12px] text-destructive"
				>
					<span className="min-w-0 truncate">
						{m.run_steps_load_failed()}
						{loadError.length > 0 ? `: ${loadError}` : ""}
					</span>
					<button
						type="button"
						disabled={loading}
						onClick={() => void loadRounds()}
						className="shrink-0 font-medium underline underline-offset-2 hover:text-ink disabled:opacity-50"
					>
						{m.retry()}
					</button>
				</div>
			)}
		</div>
	);
}
