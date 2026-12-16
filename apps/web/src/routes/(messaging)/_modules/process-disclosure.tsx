"use client";

import type { RunCardDefault } from "@/lib/run-card-preference";
import { LiveTurnPartsView } from "./live-run-message";
import { RunCard, type RunCardRow, type RunCardTone } from "./run-card";
import { OutputBlock, ThinkingBlock } from "./run-step-items";
import { SubagentCard } from "./subagent-card";
import { ToolCallRow, type ToolCallStatus } from "./tool-call-row";
import type { RunRound } from "@tsukaima/contracts";

export interface ProcessTool {
	argumentsText: string;
	id: string;
	isError: boolean;
	name: string;
	output: string;
	state: ToolCallStatus;
}

export interface ProcessRound {
	active: boolean;
	durationMs?: number;
	failure?: string;
	model?: RunRound["model"];
	roundIndex: number;
	stopReason?: RunRound["stopReason"];
	texts: string[];
	thinking: string;
	tools: ProcessTool[];
}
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
				<p className="max-w-full px-1.5 text-left text-[12px] leading-5 text-terra">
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
			stepCount={names.length}
			tone={tone}
			working={working}
		/>
	);
}
