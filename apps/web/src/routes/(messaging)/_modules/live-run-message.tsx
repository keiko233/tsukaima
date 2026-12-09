"use client";

import type { ToolCallPart, ViewPart } from "@tanstack/ai-harness/view";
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
import type { HarnessLiveTurn } from "@/lib/use-harness-session";
import { m } from "@/paraglide/messages";
import { MessageText } from "./message-text";
import { ToolCallRow } from "./tool-call-row";

function elapsedSeconds(startedAtMs: number, now: number): number {
	return Math.max(0, Math.floor((now - startedAtMs) / 1_000));
}

function statusLabel(turn: HarnessLiveTurn, working: boolean): string {
	if (turn.error !== undefined) return m.live_run_failed();
	if (!working) return m.live_run_phase_settled();
	const activeTool = turn.parts.findLast(
		(part): part is ToolCallPart =>
			part.type === "tool-call" &&
			(part.status === "running" || part.status === "needs-approval"),
	);
	if (activeTool !== undefined) {
		return activeTool.args === undefined
			? m.live_run_phase_tool_calls()
			: m.live_run_phase_tools();
	}
	const last = turn.parts.at(-1);
	if (last?.type === "text" && last.text.trim().length > 0) {
		return m.live_run_phase_writing();
	}
	if (last?.type === "reasoning" && last.text.trim().length > 0) {
		return m.live_run_phase_thinking();
	}
	return m.live_run_phase_queued();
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

function formatToolArgs(part: ToolCallPart): string {
	if (part.argsText.trim().length > 0) return part.argsText;
	if (part.args === undefined) return "";
	try {
		return JSON.stringify(part.args);
	} catch {
		return String(part.args);
	}
}

/**
 * Hide text that already arrived as its own transcript bubble from the live preview.
 *
 * A mid-turn narration, an immediate sticker caption, or a flushed stream line is persisted and
 * rendered before the run settles; the same text still sits in the stream, so the preview would
 * show it twice. Only whole-line prefixes are removed, never an arbitrary substring.
 */
export function stripDeliveredPreview(partial: string, delivered: readonly string[]): string {
	let remaining = partial;
	let changed = true;
	while (changed) {
		changed = false;
		const candidateText = remaining.trimStart();
		for (const text of delivered) {
			const candidate = text.trim();
			if (candidate.length === 0) continue;
			if (candidateText === candidate) {
				remaining = "";
				changed = true;
				break;
			}
			if (!candidateText.startsWith(candidate)) continue;
			const next = candidateText.charAt(candidate.length);
			if (next !== "" && !/\s/u.test(next)) continue;
			remaining = candidateText.slice(candidate.length).replace(/^\s+/u, "");
			changed = true;
			break;
		}
	}
	return remaining;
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
							<li key={`reasoning-${index}`} className="flex w-full min-w-0 flex-col items-start gap-0.5">
								<span className="text-[11px] leading-5 text-muted-foreground">
									{m.run_step_thinking()}
								</span>
								<p className="max-w-full whitespace-pre-wrap break-words text-left text-[11px] leading-5 text-muted-foreground/80">
									{part.text}
									{working && isLast ? (
										<span
											aria-hidden="true"
											className="ml-0.5 inline-block h-3 w-[2px] animate-pulse bg-current align-text-bottom"
										/>
									) : null}
								</p>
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
									toolName={part.name}
								/>
							</li>
						);
					}
					case "text": {
						const visible = stripDeliveredPreview(part.text, deliveredTexts);
						if (visible.trim().length === 0) return null;
						return (
							<li key={`text-${index}`} className="flex w-full min-w-0 flex-col items-start gap-0.5">
								<span className="text-[11px] leading-5 text-muted-foreground">
									{m.run_step_text()}
								</span>
								<MessageText
									className="max-w-full text-left text-[11px] leading-5 text-muted-foreground/80"
									markdown={markdown}
									text={visible}
								/>
							</li>
						);
					}
					case "agent": {
						return (
							<li
								key={`agent-${part.id}-${index}`}
								className="flex w-full min-w-0 flex-col items-start gap-1 rounded border border-border/60 bg-muted/20 px-2 py-1"
							>
								<div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
									<span className="font-medium text-foreground/85">{part.name}</span>
									<span>·</span>
									<span>{part.status}</span>
								</div>
								{part.error !== undefined ? (
									<p className="text-left text-[11px] text-destructive">{part.error}</p>
								) : null}
								{part.parts.length > 0 ? (
									<LiveTurnPartsView
										deliveredTexts={deliveredTexts}
										markdown={markdown}
										parts={part.parts}
										working={working && part.status === "running"}
									/>
								) : null}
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
 * One in-flight assistant turn projected directly from `@tanstack/ai-harness/view` `SessionViewState`:
 * activity parts (reasoning, tool calls, intermediate text) above, and the trailing streamed answer
 * bubble below.
 */
export function LiveRunMessage({
	turn,
	now,
	markdown = false,
	deliveredTexts = [],
}: LiveRunMessageProps) {
	const [collapsed, setCollapsed] = useState(false);
	const working =
		(turn.status === "running" || turn.status === "requires_action") &&
		turn.error === undefined;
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
					<span className={cn(working ? "text-primary" : "text-destructive")}>
						{statusLabel(turn, working)}
					</span>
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
							<span className="tabular-nums text-muted-foreground/60">{elapsed}s</span>
						</>
					) : (
						<span className="tabular-nums text-muted-foreground/60">{elapsed}s</span>
					)}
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
					<p className="text-left text-[11px] text-destructive">{turn.error}</p>
				)}
				{trailingText.length > 0 ? (
					<MessageBubble variant="ghost" className="max-w-full">
						<MessageBubbleContent className="max-w-[46rem]">
							<div>
								<MessageText
									className={markdown ? "" : "inline"}
									markdown={markdown}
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
