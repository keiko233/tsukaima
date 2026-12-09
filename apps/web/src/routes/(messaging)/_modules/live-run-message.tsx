"use client";

import type { LiveRunState, RunStep } from "@tsukaima/contracts";
import {
	Message,
	MessageAvatar,
	MessageBubble,
	MessageBubbleContent,
	MessageContent,
	MessageHeader,
} from "@tsukaima/ui/components/agents/message";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";
import { MessageText } from "./message-text";
import { RunStatusLabel, statusTone } from "./run-status";
import { ThinkingBlock, TurnActivity } from "./run-step-items";
import { ToolCallRow } from "./tool-call-row";

/**
 * Hide text that already arrived as its own transcript bubble from the live preview.
 *
 * A mid-turn narration, an immediate sticker caption, or a flushed stream line is persisted and
 * rendered before the run settles; the same text still sits in `partialText`, so the preview
 * would show it twice. Only whole-line prefixes are removed, never an arbitrary substring.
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

export interface LiveRunMessageProps {
	run: LiveRunState;
	markdown?: boolean;
	/** Wall clock at render time, so the elapsed label ticks with the transcript. */
	now: number;
	/** Text already delivered as its own bubble during this run, hidden from the preview. */
	deliveredTexts?: readonly string[];
}

function ModelCallRow({ step, now }: { step: Extract<RunStep, { kind: "model" }>; now: number }) {
	const status =
		step.status === "running"
			? m.live_run_model_running()
			: step.status === "retry"
				? m.live_run_model_retry()
				: step.status === "failed"
					? m.live_run_model_failed()
					: undefined;
	const seconds = Math.max(0, Math.floor(((step.endedAtMs ?? now) - step.startedAtMs) / 1_000));
	const meta = [step.modelId ?? step.providerId, status, `${seconds}s`, step.error]
		.filter((part): part is string => part !== undefined && part.length > 0)
		.join(" · ");
	return (
		<div
			className={cn(
				"flex min-h-5 w-full min-w-0 items-start gap-1.5 rounded text-left text-[11px] leading-5",
				step.status === "failed" ? "text-destructive" : "text-muted-foreground",
			)}
		>
			<span className="shrink-0 font-medium text-foreground/85">
				{m.live_run_model_call({ call: step.call })}
			</span>
			<span className="min-w-0 truncate text-muted-foreground/75" title={meta}>
				{meta}
			</span>
			{step.status === "running" ? (
				<span
					aria-hidden="true"
					className="mt-[7px] size-1.5 shrink-0 animate-pulse rounded-full bg-primary"
				/>
			) : null}
		</div>
	);
}

function LegacyStep({ step, now, markdown }: { step: RunStep; now: number; markdown: boolean }) {
	switch (step.kind) {
		case "model":
			return <ModelCallRow now={now} step={step} />;
		case "thinking":
			return <ThinkingBlock text={step.text} working={false} />;
		case "tool":
			return (
				<ToolCallRow
					argumentsText={step.argumentsText}
					isError={step.isError}
					output={step.output}
					state={step.isError ? "error" : "complete"}
					toolName={step.toolName}
				/>
			);
		case "failure":
			return <p className="text-left text-[11px] leading-5 text-destructive">{step.detail}</p>;
		case "text":
			return (
				<div className="flex w-full min-w-0 flex-col items-start gap-0.5">
					<span className="text-[11px] leading-5 text-muted-foreground">{m.run_step_text()}</span>
					<MessageText
						className="max-w-full text-left text-[11px] leading-5 text-muted-foreground/80"
						markdown={markdown}
						text={step.text}
					/>
				</div>
			);
	}
}

/**
 * One in-flight assistant turn, laid out the way a coding agent shows its work: the activity
 * stream above, the answer below it, both inside the message the answer will occupy once it
 * settles.
 *
 * `run.rounds` groups each model call with its reasoning, tools, and intermediate text; older
 * snapshots without rounds fall back to `steps`. Status colors are semantic: working is primary,
 * retry warning, steered/interrupted amber, failed destructive, and settled muted — never red.
 */
export function LiveRunMessage({
	run,
	now,
	markdown = false,
	deliveredTexts = [],
}: LiveRunMessageProps) {
	const working = !run.settled && run.failure === undefined;
	const rawPartial = run.partialText ?? "";
	const partial = stripDeliveredPreview(rawPartial, deliveredTexts);
	const thinking = run.partialThinking ?? "";
	const elapsed = Math.max(0, Math.floor((now - run.startedAtMs) / 1_000));
	const structured = run.rounds !== undefined;
	const rounds = run.rounds ?? [];
	const activeRound = structured
		? {
				...(run.model === undefined ? {} : { model: run.model }),
				...(thinking.length === 0 ? {} : { thinking }),
				tools: run.tools,
				draftTools: run.draftTools ?? [],
				...(partial.length === 0 ? {} : { text: partial }),
				working,
			}
		: undefined;
	const activeHasBody =
		thinking.length > 0 ||
		partial.length > 0 ||
		run.tools.length > 0 ||
		(run.draftTools?.length ?? 0) > 0;
	const steps = run.steps ?? [];
	const draftTools = run.draftTools ?? [];
	const tools = run.tools;
	// A failed run keeps the partial in the bubble. The timeline also records it as the final
	// round's text step, so hide that duplicate while keeping earlier rounds' preambles.
	const visibleSteps = steps.filter((step) => step.kind !== "text" || step.text !== rawPartial);
	const hasLegacyActivity =
		visibleSteps.length > 0 || thinking.length > 0 || draftTools.length > 0 || tools.length > 0;
	const hasActivity = structured ? rounds.length > 0 || activeHasBody : hasLegacyActivity;
	const tone = statusTone({
		failure: run.failure,
		phase: run.phase,
		status: run.status,
		working,
	});
	const showPartialBubble = !structured ? partial.length > 0 : !working && partial.length > 0;
	return (
		<Message from="assistant" align="start" className="gap-2">
			<MessageAvatar className="size-6 border border-primary/20 bg-primary/10 text-[10px] text-primary">
				E
			</MessageAvatar>
			<MessageContent className="gap-1">
				<MessageHeader className="gap-1 px-0.5">
					<span className="font-medium text-foreground/85">{m.message_sender_tsukaima()}</span>
					<span aria-hidden="true" className="text-muted-foreground/40">
						·
					</span>
					<RunStatusLabel
						failure={run.failure}
						phase={run.phase}
						status={run.status}
						working={working}
						elapsedSeconds={elapsed}
					/>
					{run.failure === undefined ? null : (
						<span className="min-w-0 truncate text-destructive">{run.failure}</span>
					)}
					<span
						aria-hidden="true"
						className={cn(
							"ms-auto size-1.5 shrink-0 rounded-full",
							tone === "working" && "animate-pulse bg-primary",
							tone === "retry" && "animate-pulse bg-warning",
							tone === "steered" && "bg-amber-500",
							tone === "interrupted" && "bg-amber-500",
							tone === "failed" && "bg-destructive",
						)}
					/>
				</MessageHeader>
				{hasActivity && structured ? (
					<TurnActivity
						activeRound={working ? activeRound : undefined}
						className="max-w-[46rem]"
						elapsedSeconds={elapsed}
						markdown={markdown}
						rounds={rounds}
						working={working}
					/>
				) : null}
				{hasActivity && !structured ? (
					<div className="flex w-full max-w-[46rem] flex-col items-start gap-1.5">
						{visibleSteps.map((step, index) => (
							<div key={`step-${index}-${step.kind}`} className="w-full min-w-0">
								<LegacyStep markdown={markdown} now={now} step={step} />
							</div>
						))}
						{thinking.length > 0 ? <ThinkingBlock text={thinking} working={working} /> : null}
						{draftTools.map((tool) => (
							<div key={`draft-${tool.callId}`} className="w-full min-w-0">
								<ToolCallRow
									argumentsText={tool.argumentsText}
									badge={
										<span className="shrink-0 text-primary">{m.live_run_tool_preparing()}</span>
									}
									state="running"
									toolName={tool.toolName}
								/>
							</div>
						))}
						{tools.map((tool) => (
							<div key={tool.callId} className="w-full min-w-0">
								<ToolCallRow
									argumentsText={tool.argumentsText}
									badge={
										tool.status === "done" ? null : (
											<span className="shrink-0 text-primary">{m.live_run_working()}</span>
										)
									}
									isError={tool.isError === true}
									output={tool.output}
									state={tool.status === "done" ? "complete" : "running"}
									toolName={tool.toolName}
								/>
							</div>
						))}
					</div>
				) : null}
				{run.failure === undefined ? null : (
					<p className="max-w-full text-left text-[11px] leading-5 text-destructive">
						{run.failure}
					</p>
				)}
				{showPartialBubble ? (
					<MessageBubble variant="ghost" className="max-w-full">
						<MessageBubbleContent className="max-w-[46rem]">
							<div>
								<MessageText
									className={markdown ? "" : "inline"}
									markdown={markdown}
									text={partial}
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
