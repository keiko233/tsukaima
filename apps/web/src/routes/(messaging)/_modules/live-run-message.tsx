"use client";

import type { ViewPart } from "@tanstack/ai-harness/view";
import { ChevronDown } from "lucide-react";
import { useState } from "react";
import {
	Message,
	MessageAvatar,
	MessageBubble,
	MessageBubbleContent,
	MessageContent,
	MessageHeader,
} from "@tsukaima/ui/components/agents/message";
import { cn } from "@tsukaima/ui/lib/utils";
import {
	harnessTurnPhase,
	stripDeliveredPreview,
	type SubagentActivityContent,
} from "@/lib/tanstack-ai/tsukaima-messages";
import type { HarnessLiveTurn } from "@/lib/use-harness-session";
import { m } from "@/paraglide/messages";
import { MessageText } from "./message-text";
import { RunStatusLabel } from "./run-status";
import { ThinkingBlock } from "./run-step-items";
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
 * Activity parts of one live turn rendered through the Coding Agent primitives: reasoning in a
 * collapsible block, tool calls as expandable rows, narration as labelled output, and child agent
 * turns as compact nested cards. Nothing here owns a scroll region.
 */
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
	if (parts.length === 0) return null;
	return (
		<ul className={cn("flex w-full max-w-[46rem] flex-col items-start gap-1.5", className)}>
			{parts.map((part, index) => {
				const isLast = index === parts.length - 1;
				switch (part.type) {
					case "reasoning": {
						if (part.text.trim().length === 0) return null;
						return (
							<li key={`reasoning-${index}`} className="w-full min-w-0">
								<ThinkingBlock text={part.text} working={working && isLast} />
							</li>
						);
					}
					case "tool-call": {
						const preparing = part.status === "running" && part.args === undefined;
						return (
							<li key={`tool-${part.id}-${index}`} className="w-full min-w-0">
								<ToolCallRow
									argumentsText={formatToolArgs(part)}
									badge={
										part.status === "running" ? (
											<span className="shrink-0 text-primary">
												{preparing ? m.live_run_tool_preparing() : m.live_run_working()}
											</span>
										) : null
									}
									isError={part.status === "failed"}
									output={formatToolResult(part.result)}
									state={toolCallState(part.status)}
									toolName={part.name}
								/>
							</li>
						);
					}
					case "text": {
						const visible = stripDeliveredPreview(part.text, deliveredTexts);
						if (visible.trim().length === 0) return null;
						return (
							<li
								key={`text-${index}`}
								className="flex w-full min-w-0 flex-col items-start gap-0.5"
							>
								<span className="text-[11px] leading-5 text-muted-foreground">
									{m.run_step_text()}
								</span>
								<MessageText
									className="max-w-full text-left text-[11px] leading-5 text-muted-foreground/80"
									markdown={markdown}
									streaming={working && isLast}
									text={visible}
								/>
							</li>
						);
					}
					case "agent": {
						return (
							<li key={`agent-${part.id}-${index}`} className="w-full min-w-0">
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
							</li>
						);
					}
					case "media":
						return null;
				}
			})}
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
}: LiveRunMessageProps) {
	const [collapsed, setCollapsed] = useState(false);
	const working =
		(turn.status === "running" || turn.status === "requires_action") && turn.error === undefined;
	const { activityParts, trailingText } = splitLiveTurnParts(turn.parts, deliveredTexts);
	const hasActivity = activityParts.length > 0;
	const expanded = working || !collapsed;
	const elapsed = elapsedSeconds(turn.startedAtMs, now);

	return (
		<Message from="assistant" align="start" className="gap-2">
			<MessageAvatar className="size-6 border border-primary/20 bg-primary/10 text-[10px] text-primary">
				E
			</MessageAvatar>
			<MessageContent>
				<MessageHeader>
					<span className="font-medium text-foreground">{m.message_sender_tsukaima()}</span>
					<span aria-hidden="true">·</span>
					<RunStatusLabel
						failure={turn.error}
						phase={working ? harnessTurnPhase(turn) : undefined}
						status={turn.error !== undefined ? "failed" : working ? "running" : "completed"}
						working={working}
						elapsedSeconds={elapsed}
					/>
					{hasActivity ? (
						<>
							<span aria-hidden="true">·</span>
							<button
								type="button"
								onClick={() => setCollapsed((value) => !value)}
								aria-expanded={expanded}
								disabled={working}
								className="inline-flex items-center gap-1 rounded outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
							>
								<span>{expanded ? m.run_steps_summary() : m.run_steps_show()}</span>
								<ChevronDown
									aria-hidden="true"
									className={cn("size-3 transition-transform", expanded && "rotate-180")}
								/>
							</button>
						</>
					) : null}
				</MessageHeader>
				{expanded && hasActivity ? (
					<LiveTurnPartsView
						deliveredTexts={deliveredTexts}
						markdown={markdown}
						parts={activityParts}
						working={working}
					/>
				) : null}
				{turn.error === undefined ? null : (
					<p className="max-w-full text-left text-[11px] leading-5 text-destructive">
						{turn.error}
					</p>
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
