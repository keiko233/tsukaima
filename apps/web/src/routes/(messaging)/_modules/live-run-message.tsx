"use client";

import type { ViewPart } from "@tanstack/ai-harness/view";
import {
	Message,
	MessageAvatar,
	MessageBubble,
	MessageBubbleContent,
	MessageContent,
	MessageHeader,
} from "@tsukaima/ui/components/agents/message";
import { cn } from "@tsukaima/ui/lib/utils";
import type { RunCardDefault } from "@/lib/run-card-preference";
import {
	harnessTurnPhase,
	stripDeliveredPreview,
	type SubagentActivityContent,
} from "@/lib/tanstack-ai/tsukaima-messages";
import type { HarnessLiveTurn } from "@/lib/use-harness-session";
import { m } from "@/paraglide/messages";
import { MessageText } from "./message-text";
import { RunCard, type RunCardRow } from "./run-card";
import { phaseLabel } from "./run-status";
import { OutputBlock, ThinkingBlock } from "./run-step-items";
import { SubagentCard } from "./subagent-card";
import { ToolCallRow } from "./tool-call-row";

export { stripDeliveredPreview };

function elapsedSeconds(startedAtMs: number, now: number): number {
	return Math.max(0, Math.floor((now - startedAtMs) / 1_000));
}

function formatToolResult(result: unknown): string {
	if (result === undefined || result === null) return "";
	if (typeof result === "string") return result;
	try {
		return JSON.stringify(result, null, 2);
	} catch {
		return String(result);
	}
}

function formatToolArgs(part: Extract<ViewPart, { type: "tool-call" }>): string {
	if (part.argsText.trim().length > 0) return part.argsText;
	if (part.args === undefined) return "";
	try {
		return JSON.stringify(part.args);
	} catch {
		return String(part.args);
	}
}

function toolCallState(
	status: Extract<ViewPart, { type: "tool-call" }>["status"],
): "running" | "complete" | "error" {
	if (status === "failed") return "error";
	if (status === "done") return "complete";
	return "running";
}

export function splitLiveTurnParts(
	parts: readonly ViewPart[],
	deliveredTexts: readonly string[] = [],
): {
	readonly activityParts: readonly ViewPart[];
	readonly trailingText: string;
} {
	const last = parts.at(-1);
	if (last?.type === "text") {
		const activityParts = parts.slice(0, -1);
		const trailingText = stripDeliveredPreview(last.text, deliveredTexts);
		return { activityParts, trailingText };
	}
	return { activityParts: parts, trailingText: "" };
}

function subagentContent(part: Extract<ViewPart, { type: "agent" }>): SubagentActivityContent {
	return {
		...(part.error === undefined ? {} : { error: part.error }),
		id: part.id,
		name: part.name,
		parts: part.parts,
		...(part.result === undefined ? {} : { result: part.result }),
		status: part.status,
	};
}

/**
 * One card row per activity part of a live turn: reasoning, tool calls, narration, and child
 * agent turns (indented rows with their own steps). Nothing here owns a scroll region.
 */
export function liveTurnRows({
	deliveredTexts = [],
	markdown = false,
	parts,
	working,
}: {
	readonly deliveredTexts?: readonly string[] | undefined;
	readonly markdown?: boolean | undefined;
	readonly parts: readonly ViewPart[];
	readonly working: boolean;
}): RunCardRow[] {
	const rows: RunCardRow[] = [];
	parts.forEach((part, index) => {
		const isLast = index === parts.length - 1;
		switch (part.type) {
			case "reasoning":
				if (part.text.trim().length === 0) return;
				rows.push({
					key: `reasoning-${index}`,
					node: <ThinkingBlock text={part.text} working={working && isLast} />,
				});
				return;
			case "tool-call":
				rows.push({
					key: `tool-${part.id}-${index}`,
					node: (
						<ToolCallRow
							argumentsText={formatToolArgs(part)}
							isError={part.status === "failed"}
							output={formatToolResult(part.result)}
							state={toolCallState(part.status)}
							toolName={part.name}
						/>
					),
				});
				return;
			case "text": {
				const visible = stripDeliveredPreview(part.text, deliveredTexts);
				if (visible.trim().length === 0) return;
				rows.push({
					key: `text-${index}`,
					node: <OutputBlock markdown={markdown} text={visible} working={working && isLast} />,
				});
				return;
			}
			case "agent":
				rows.push({
					key: `agent-${part.id}-${index}`,
					node: (
						<SubagentCard content={subagentContent(part)}>
							{part.parts.length > 0 ? (
								<LiveTurnPartsView
									deliveredTexts={deliveredTexts}
									markdown
									parts={part.parts}
									working={working && part.status === "running"}
								/>
							) : null}
						</SubagentCard>
					),
				});
				return;
			case "media":
				return;
		}
	});
	return rows;
}

/** Steps of a live turn: every tool call and child agent, in order. */
export function liveTurnSteps(parts: readonly ViewPart[]): readonly string[] {
	return parts.flatMap((part) =>
		part.type === "tool-call" || part.type === "agent" ? [part.name] : [],
	);
}

/** Flat list of a live turn's rows, for nested agents and settled segments. */
export function LiveTurnPartsView({
	className,
	deliveredTexts = [],
	markdown = false,
	parts,
	working,
}: {
	readonly className?: string | undefined;
	readonly deliveredTexts?: readonly string[] | undefined;
	readonly markdown?: boolean | undefined;
	readonly parts: readonly ViewPart[];
	readonly working: boolean;
}) {
	const rows = liveTurnRows({ deliveredTexts, markdown, parts, working });
	if (rows.length === 0) return null;
	return (
		<ul className={cn("flex w-full min-w-0 flex-col gap-0.5", className)}>
			{rows.map((row) => (
				<li key={row.key} className="min-w-0">
					{row.node}
				</li>
			))}
		</ul>
	);
}

export interface LiveRunMessageProps {
	turn: HarnessLiveTurn;
	markdown?: boolean;
	/** Wall clock at render time, so the elapsed label ticks with the transcript. */
	now: number;
	/** Text already delivered as its own bubble during this run, hidden from the preview. */
	deliveredTexts?: readonly string[];
	/** Overrides the stored run-card default. */
	mode?: RunCardDefault | undefined;
}

/**
 * One in-flight assistant turn projected from `@tanstack/ai-harness/view` `SessionViewState`:
 * activity parts (reasoning, tools, narration, child agents) above, and the trailing streamed
 * answer bubble below.
 */
export function LiveRunMessage({
	turn,
	now,
	markdown = false,
	deliveredTexts = [],
	mode,
}: LiveRunMessageProps) {
	const working =
		(turn.status === "running" || turn.status === "requires_action") && turn.error === undefined;
	const { activityParts, trailingText } = splitLiveTurnParts(turn.parts, deliveredTexts);
	const rows = liveTurnRows({ deliveredTexts, markdown, parts: activityParts, working });
	const steps = liveTurnSteps(activityParts);
	const elapsed = elapsedSeconds(turn.startedAtMs, now);
	const phase = working ? harnessTurnPhase(turn) : undefined;

	return (
		<Message from="assistant" align="start" className="gap-2">
			<MessageAvatar className="size-6 text-[10px]">E</MessageAvatar>
			<MessageContent>
				<MessageHeader>
					<span className="font-medium text-foreground">{m.message_sender_tsukaima()}</span>
				</MessageHeader>
				{rows.length > 0 || working ? (
					<RunCard
						currentTool={steps.at(-1)}
						elapsedSeconds={working ? elapsed : undefined}
						headline={phaseLabel(phase, working)}
						mode={mode}
						rows={rows}
						stepCount={steps.length}
						tone={turn.error === undefined ? undefined : "failed"}
						working={working}
					/>
				) : null}
				{turn.error === undefined ? null : (
					<p className="max-w-full text-left text-[12px] leading-5 text-terra">{turn.error}</p>
				)}
				{trailingText.length > 0 ? (
					<MessageBubble variant="ghost" className="max-w-full">
						<MessageBubbleContent className="max-w-[46rem]">
							<div>
								<MessageText
									className={markdown ? "" : "inline"}
									markdown={markdown}
									streaming={working}
									text={trailingText}
								/>
								{working ? (
									<span
										aria-hidden="true"
										className="ml-0.5 inline-block h-4 w-[2px] animate-pulse bg-current align-text-bottom"
									/>
								) : null}
							</div>
						</MessageBubbleContent>
					</MessageBubble>
				) : null}
			</MessageContent>
		</Message>
	);
}
