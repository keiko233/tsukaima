import { Brain, ChevronDown } from "lucide-react";
import { type ReactNode, useState } from "react";
import type { RunCardDefault } from "@/lib/run-card-preference";
import type {
	LiveDraftToolCall,
	LiveRunModel,
	LiveToolCall,
	RunRound,
	RunSegmentStatus,
	RunSegmentTriggerKind,
	RunStep,
	RunToolCall,
} from "@tsukaima/contracts";
import { ThinkingShimmer } from "@tsukaima/ui/components/agents/loading-states/thinking-shimmer";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";
import { ExpandableText } from "./expandable-text";
import { MessageText } from "./message-text";
import { RunCard, type RunCardRow, type RunCardTone } from "./run-card";
import { ToolCallRow } from "./tool-call-row";

/**
 * One display row of a completed turn.
 *
 * Deliberately a plain model rather than `AgentActivityItem`: the shared activity component lays
 * its rows out left-aligned inside a full-width block, which cannot be overridden from outside.
 * This transcript is right-aligned, so the rows are rendered directly.
 */
export interface RunStepRow {
	readonly body?: string;
	readonly id: string;
	/** Marks the row and its body as a failure. */
	readonly isError?: boolean;
	readonly label: ReactNode;
	readonly markdown?: boolean;
	/** Full-width interactive content rendered instead of the label/body pair (tool calls). */
	readonly node?: ReactNode;
}

/** A tool call as one expandable row: header preview, full arguments and output in a card. */
function toolRows(step: Extract<RunStep, { kind: "tool" }>, index: number): RunStepRow[] {
	return [
		{
			id: `tool-${index}`,
			isError: step.isError,
			label: null,
			node: (
				<ToolCallRow
					argumentsText={step.argumentsText}
					isError={step.isError}
					output={step.output}
					state={step.isError ? "error" : "complete"}
					toolName={step.toolName}
				/>
			),
		},
	];
}

/**
 * Flatten a turn's steps into display rows.
 *
 * The answer text is skipped: it renders in the message bubble, and repeating it here would show
 * the same sentence twice.
 */
export function toStepRows(steps: readonly RunStep[], answerText?: string): RunStepRow[] {
	const rows: RunStepRow[] = [];
	const lastText = steps.findLastIndex((step) => step.kind === "text");
	// A plain answer is not a process worth expanding. Model-call rows only add value when the
	// turn also reasoned, ran a tool, or failed.
	const showModelCalls = steps.some(
		(step) => step.kind === "thinking" || step.kind === "tool" || step.kind === "failure",
	);
	steps.forEach((step, index) => {
		switch (step.kind) {
			case "model": {
				if (!showModelCalls) return;
				const status =
					step.status === "running"
						? m.live_run_model_running()
						: step.status === "retry"
							? m.live_run_model_retry()
							: step.status === "failed"
								? m.live_run_model_failed()
								: undefined;
				const meta = [step.modelId ?? step.providerId, status, step.error]
					.filter((part): part is string => part !== undefined && part.length > 0)
					.join(" · ");
				rows.push({
					...(meta.length === 0 ? {} : { body: meta }),
					id: `model-${index}`,
					label: m.run_step_model({ call: step.call }),
				});
				return;
			}
			case "thinking":
				rows.push({ id: `thinking-${index}`, label: m.run_step_thinking() });
				rows.push({ body: step.text, id: `thinking-body-${index}`, label: null });
				return;
			case "tool":
				rows.push(...toolRows(step, index));
				return;
			case "failure":
				rows.push({
					id: `failure-${index}`,
					isError: true,
					label: m.run_step_failed(),
				});
				rows.push({ body: step.detail, id: `failure-body-${index}`, isError: true, label: null });
				return;
			case "text":
				if (index !== lastText || (answerText !== undefined && step.text !== answerText)) {
					rows.push({
						body: step.text,
						id: `text-${index}`,
						label: m.run_step_text(),
						markdown: true,
					});
				}
				return;
		}
	});
	return rows;
}

/** Human label for a persisted run segment's lifecycle. */
export function runSegmentStatusLabel(status: RunSegmentStatus): string {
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

/** Why a segment exists: the initial turn, a steer, or a queued follow-up. */
export function runSegmentTriggerLabel(kind: RunSegmentTriggerKind): string {
	switch (kind) {
		case "initial":
			return m.run_segment_trigger_initial();
		case "steer":
			return m.run_segment_trigger_steer();
		case "follow-up":
			return m.run_segment_trigger_follow_up();
	}
}

export interface ActiveLiveRound {
	readonly draftTools?: readonly LiveDraftToolCall[];
	readonly model?: LiveRunModel;
	readonly text?: string;
	readonly thinking?: string;
	readonly tools?: readonly LiveToolCall[];
	readonly working?: boolean;
}

export interface RunRoundsViewProps {
	readonly rounds: readonly RunRound[];
	/** The round currently streaming; rendered after every completed round. */
	readonly activeRound?: ActiveLiveRound;
	/** Open persisted rounds' reasoning; a live timeline shows the whole chain as it grows. */
	readonly expandThinking?: boolean;
	readonly markdown?: boolean;
	readonly className?: string;
}

function durationLabel(durationMs: number | undefined): string | undefined {
	if (durationMs === undefined) return undefined;
	const seconds = durationMs / 1_000;
	return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)}s`;
}

function stopReasonLabel(stopReason: RunRound["stopReason"]): string | undefined {
	if (stopReason === "aborted") return m.run_round_stop_aborted();
	if (stopReason === "error") return m.run_round_stop_error();
	return undefined;
}

function RoundHeader({
	duration,
	roundNumber,
	stopReason,
}: {
	duration?: number | undefined;
	roundNumber: number;
	stopReason?: RunRound["stopReason"] | undefined;
}) {
	const stop = stopReasonLabel(stopReason);
	return (
		<div className="flex flex-wrap items-center gap-1.5 px-1.5 text-[11px] leading-4 text-muted-foreground">
			<span className="font-mono">{m.run_round_label({ n: roundNumber })}</span>
			{duration === undefined ? null : (
				<span className="font-mono tabular-nums text-muted-foreground">{durationLabel(duration)}</span>
			)}
			{stop === undefined ? null : (
				<span className={stopReason === "error" ? "text-destructive" : "text-warning"}>{stop}</span>
			)}
		</div>
	);
}

/**
 * Coding-agent reasoning row: a muted toggle with the reasoning indented beneath it, a shimmer
 * while it is actively streaming. Long reasoning expands inline.
 */
export function ThinkingBlock({
	text,
	working,
	defaultOpen = true,
}: {
	text: string;
	working?: boolean;
	defaultOpen?: boolean;
}) {
	const [open, setOpen] = useState(defaultOpen || working === true);
	if (text.trim().length === 0) return null;
	const expanded = working === true || open;
	return (
		<div className="flex w-full min-w-0 flex-col gap-0.5">
			<button
				type="button"
				aria-expanded={expanded}
				onClick={() => setOpen((value) => !value)}
				className="inline-flex min-h-6 items-center gap-2 self-start rounded px-1.5 text-[12px] leading-5 text-muted-foreground outline-none transition-colors hover:bg-line2 focus-visible:ring-2 focus-visible:ring-ring"
			>
				<Brain aria-hidden="true" className="size-3 shrink-0" />
				{working === true ? (
					<ThinkingShimmer>{m.thinking_streaming()}</ThinkingShimmer>
				) : (
					<span>{m.run_step_thinking()}</span>
				)}
				{working === true ? null : (
					<ChevronDown
						aria-hidden="true"
						className={cn("size-3 text-muted-foreground transition-transform", expanded && "rotate-180")}
					/>
				)}
			</button>
			{expanded ? (
				<ExpandableText
					className="ps-7 pe-1.5 text-left text-[12px] leading-5 text-muted-foreground"
					text={text}
				/>
			) : null}
		</div>
	);
}

/** Narration the model wrote between tool calls; the final answer renders in the bubble. */
export function OutputBlock({
	markdown,
	text,
	working,
}: {
	markdown: boolean;
	text: string;
	working?: boolean;
}) {
	if (text.trim().length === 0) return null;
	return (
		<div className="max-w-full px-1.5 text-left text-[12px] leading-5 text-muted-foreground">
			<MessageText
				className={markdown ? "" : "inline"}
				markdown={markdown}
				streaming={working}
				text={text}
			/>
			{working ? (
				<span
					aria-hidden="true"
					className="ml-0.5 inline-block h-3 w-[2px] animate-pulse bg-current align-text-bottom"
				/>
			) : null}
		</div>
	);
}

function toolState(
	tool: RunToolCall | LiveToolCall | LiveDraftToolCall,
): "done" | "running" | "pending" | "error" {
	if ("isError" in tool && tool.isError === true) return "error";
	if (!("status" in tool) || tool.status === undefined) return "running";
	if (tool.status === "done") return "done";
	if (tool.status === "pending") return "pending";
	return "running";
}

type AnyTool = RunToolCall | LiveToolCall | LiveDraftToolCall;

function toolRow(tool: AnyTool, key: string): RunCardRow {
	return {
		key,
		node: (
			<ToolCallRow
				argumentsText={tool.argumentsText ?? ""}
				isError={"isError" in tool ? tool.isError : false}
				output={"output" in tool ? (tool.output ?? "") : ""}
				state={toolState(tool)}
				toolName={tool.toolName}
			/>
		),
	};
}

function failureRow(text: string, key: string): RunCardRow {
	return {
		key,
		node: <p className="max-w-full px-1.5 text-left text-[12px] leading-5 text-destructive">{text}</p>,
	};
}

/** One card row per thing a persisted round did, in the order the model did it. */
function roundRows(
	round: RunRound,
	input: { readonly expandThinking: boolean; readonly markdown: boolean },
): RunCardRow[] {
	const id = `round-${round.roundIndex}`;
	const rows: RunCardRow[] = [];
	if (round.thinking !== undefined) {
		rows.push({
			key: `${id}-thinking`,
			node: <ThinkingBlock defaultOpen={input.expandThinking} text={round.thinking} />,
		});
	}
	round.toolCalls.forEach((tool, index) => rows.push(toolRow(tool, `${id}-tool-${index}`)));
	if (round.intermediateText !== undefined && round.intermediateText.trim().length > 0) {
		rows.push({
			key: `${id}-text`,
			node: <OutputBlock markdown={input.markdown} text={round.intermediateText} />,
		});
	}
	if (round.failure !== undefined) rows.push(failureRow(round.failure, `${id}-failure`));
	return rows;
}

function activeRoundRows(
	activeRound: ActiveLiveRound,
	input: { readonly index: number; readonly markdown: boolean },
): RunCardRow[] {
	const id = `round-${input.index}`;
	const rows: RunCardRow[] = [];
	const working = activeRound.working === true;
	const thinking = activeRound.thinking ?? "";
	if (thinking.trim().length > 0) {
		rows.push({
			key: `${id}-thinking`,
			node: <ThinkingBlock text={thinking} working={working} />,
		});
	}
	[...(activeRound.draftTools ?? []), ...(activeRound.tools ?? [])].forEach((tool, index) =>
		rows.push(toolRow(tool, `${id}-tool-${index}`)),
	);
	const text = activeRound.text ?? "";
	if (text.trim().length > 0) {
		rows.push({
			key: `${id}-text`,
			node: <OutputBlock markdown={input.markdown} text={text} working={working} />,
		});
	}
	return rows;
}

/**
 * Round-grouped activity view for a persisted segment and a live run.
 *
 * A round is the unit the model actually produced: one call's reasoning, its tools, and any text
 * before the next call. Grouping by round keeps a steered or multi-tool turn readable and lets
 * the same renderer show a completed segment from `MessagePage.runSegments` and the streaming
 * `LiveRunState` without a second visual language.
 */
export function RunRoundsView({
	rounds,
	activeRound,
	expandThinking = false,
	markdown = false,
	className,
}: RunRoundsViewProps) {
	const ordered = [...rounds].toSorted((a, b) => a.roundIndex - b.roundIndex);
	const totalRounds = ordered.length + (activeRound === undefined ? 0 : 1);
	if (totalRounds === 0) return null;
	return (
		<div className={cn("flex w-full min-w-0 flex-col items-start gap-1", className)}>
			{ordered.map((round) => (
				<div className="flex w-full min-w-0 flex-col gap-0.5" key={`round-${round.roundIndex}`}>
					{totalRounds > 1 || round.stopReason === "aborted" || round.stopReason === "error" ? (
						<RoundHeader
							duration={round.durationMs}
							roundNumber={round.roundIndex + 1}
							stopReason={round.stopReason}
						/>
					) : null}
					{roundRows(round, { expandThinking, markdown }).map((row) => (
						<div key={row.key}>{row.node}</div>
					))}
				</div>
			))}
			{activeRound === undefined ? null : (
				<div className="flex w-full min-w-0 flex-col gap-0.5">
					{totalRounds > 1 ? <RoundHeader roundNumber={ordered.length + 1} /> : null}
					{activeRoundRows(activeRound, { index: ordered.length, markdown }).map((row) => (
						<div key={row.key}>{row.node}</div>
					))}
				</div>
			)}
		</div>
	);
}

/**
 * Completed-turn (or live) process as one run card. Completed turns open according to the stored
 * run-card default; every round's rows are flattened into the card's step list.
 */
export function TurnActivity({
	rounds,
	activeRound,
	markdown = false,
	working = false,
	elapsedSeconds,
	className,
	mode,
}: {
	rounds: readonly RunRound[];
	activeRound?: ActiveLiveRound | undefined;
	markdown?: boolean;
	working?: boolean;
	elapsedSeconds?: number | undefined;
	className?: string;
	mode?: RunCardDefault | undefined;
}) {
	const ordered = [...rounds].toSorted((a, b) => a.roundIndex - b.roundIndex);
	const rows = [
		...ordered.flatMap((round) => roundRows(round, { expandThinking: working, markdown })),
		...(activeRound === undefined
			? []
			: activeRoundRows(activeRound, { index: ordered.length, markdown })),
	];
	const names = [
		...ordered.flatMap((round) => round.toolCalls.map((tool) => tool.toolName)),
		...[...(activeRound?.draftTools ?? []), ...(activeRound?.tools ?? [])].map(
			(tool) => tool.toolName,
		),
	];
	const last = ordered.at(-1);
	const tone: RunCardTone | undefined =
		ordered.some((round) => round.failure !== undefined || round.stopReason === "error")
			? "failed"
			: last?.stopReason === "aborted"
				? "interrupted"
				: undefined;
	if (rows.length === 0) return null;
	const seconds =
		elapsedSeconds ??
		Math.round(ordered.reduce((total, round) => total + (round.durationMs ?? 0), 0) / 1_000);
	return (
		<RunCard
			className={className}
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
