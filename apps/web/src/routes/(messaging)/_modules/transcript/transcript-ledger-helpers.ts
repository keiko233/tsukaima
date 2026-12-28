import { createElement, type ReactNode } from "react";
import type { ViewPart } from "@tanstack/ai-harness/view";
import type { LiveRunModel, RunSegmentStatus } from "@tsukaima/contracts";
import {
	CodeBlock,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	type LedgerDensity,
	type LedgerStep,
	type StatusKey,
} from "@tsukaima/ui";
import type { ProcessRound } from "@/lib/process-rounds";
import type { SubagentActivityContent } from "@/lib/tanstack-ai/tsukaima-messages";
import { looksLikeUnifiedDiff } from "@/lib/workspace-diff";
import { m } from "@/paraglide/messages";
import { formatDurationLabel } from "./transcript-density";

export function segmentStatusWord(status: RunSegmentStatus): string {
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

export function phaseLabel(phase: string | undefined): string {
	switch (phase) {
		case "queued":
			return m.live_run_phase_queued();
		case "retry":
			return m.live_run_phase_retry();
		case "thinking":
			return m.live_run_phase_thinking();
		case "tool_calls":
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

function compactPreview(value: string): string {
	const compact = value.trim().replaceAll(/\s+/gu, " ");
	return compact.length > 64 ? `${compact.slice(0, 61)}…` : compact;
}

function toolFirstArg(argumentsText: string): string | null {
	const trimmed = argumentsText.trim();
	if (trimmed.length === 0 || trimmed === "{}") return null;
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			for (const val of Object.values(parsed as Record<string, unknown>)) {
				if (typeof val === "string" && val.trim().length > 0) {
					return compactPreview(val);
				}
				if (typeof val === "number" || typeof val === "boolean") {
					return String(val);
				}
			}
		}
	} catch {
		return compactPreview(trimmed);
	}
	return null;
}

function formatRoundModelLabel(model: LiveRunModel): string {
	return model.modelId;
}

function toolDetailsLabel(hasInput: boolean, hasOutput: boolean): string {
	if (hasInput && hasOutput) return `${m.tool_call_input()} / ${m.tool_call_output()}`;
	return hasInput ? m.tool_call_input() : m.tool_call_output();
}

function renderCollapsibleToolCode(label: string, code: string): ReactNode {
	return createElement(Disclosure, {
		children: [
			createElement(DisclosureTrigger, {
				children: label,
				className:
					"inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-muted-foreground hover:text-ink",
				key: "trigger",
			}),
			createElement(DisclosurePanel, {
				children: createElement(CodeBlock, { code, maxHeight: 240 }),
				className: "mt-1.5 min-w-0",
				key: "panel",
			}),
		],
	});
}

function formatSubagentSummary(parts: readonly ViewPart[], result: unknown): string {
	const lines: string[] = [];
	for (const part of parts) {
		if (part.type === "reasoning" && part.text.trim().length > 0) {
			lines.push(`${m.run_step_thinking()}\n${part.text.trim()}`);
		} else if (part.type === "tool-call") {
			const args = part.argsText.trim();
			lines.push(args.length > 0 ? `${part.name}(${compactPreview(args)})` : part.name);
		} else if (part.type === "text" && part.text.trim().length > 0) {
			lines.push(part.text.trim());
		}
	}
	if (result !== undefined && result !== null) {
		const rendered = typeof result === "string" ? result.trim() : JSON.stringify(result, null, 2);
		if (rendered && rendered.length > 0) lines.push(`${m.tool_call_output()}\n${rendered}`);
	}
	return lines.join("\n\n");
}

export function roundsToSteps(
	rounds: readonly ProcessRound[],
	subagents: readonly SubagentActivityContent[],
	density: LedgerDensity,
	working: boolean,
	renderDiffOutput?: (diff: string) => ReactNode,
): LedgerStep[] {
	const steps: LedgerStep[] = [];
	for (const round of rounds) {
		const roundKey = `round-${round.roundIndex}`;
		const thinkingText = round.thinking.trim();
		if (density !== "brief" && (round.model || thinkingText.length > 0)) {
			steps.push({
				id: `${roundKey}-thinking`,
				state: round.active && working ? "run" : "ok",
				title: round.model
					? `${m.run_step_thinking()} · ${formatRoundModelLabel(round.model)}`
					: m.run_step_thinking(),
				meta: formatDurationLabel(round.durationMs),
				...(thinkingText.length > 0
					? {
							detail: createElement(
								"div",
								{ className: "whitespace-pre-wrap wrap-anywhere" },
								thinkingText,
							),
						}
					: {}),
			});
		}
		for (const tool of round.tools) {
			const state: StatusKey = tool.state === "running" ? "run" : tool.isError ? "bad" : "ok";
			const inputText = tool.argumentsText.trim();
			const hasInput = inputText.length > 0 && inputText !== "{}";
			const outputText = tool.output.trim();
			const hasOutput = outputText.length > 0;
			const outputParts: string[] = [];
			if (hasInput) {
				outputParts.push(`${m.tool_call_input()}\n${inputText}`);
			}
			if (hasOutput) {
				outputParts.push(`${m.tool_call_output()}\n${outputText}`);
			}
			const isDiff =
				!tool.isError && renderDiffOutput !== undefined && looksLikeUnifiedDiff(outputText);
			const argPreview = toolFirstArg(tool.argumentsText);
			const title = argPreview ? `${tool.name} · ${argPreview}` : tool.name;
			const combinedCode = outputParts.join("\n\n");
			steps.push({
				id: `${roundKey}-tool-${tool.id}`,
				state,
				title,
				...(tool.isError
					? {
							output: createElement(CodeBlock, {
								code: combinedCode || m.tool_call_no_output(),
								maxHeight: 240,
							}),
							outputKind: "failure" as const,
						}
					: isDiff
						? {
								output: renderDiffOutput(outputText),
								outputKind: "diff" as const,
							}
						: density === "detailed" && combinedCode.length > 0
							? {
									output: createElement(CodeBlock, {
										code: combinedCode,
										maxHeight: 240,
									}),
									outputKind: "raw" as const,
								}
							: density === "standard" && combinedCode.length > 0
								? {
										detail: renderCollapsibleToolCode(
											toolDetailsLabel(hasInput, hasOutput),
											combinedCode,
										),
									}
								: {}),
			});
		}
		if (density !== "brief") {
			round.texts.forEach((text, index) => {
				const trimmed = text.trim();
				if (trimmed.length === 0) return;
				steps.push({
					id: `${roundKey}-text-${index}`,
					state: round.active && working ? "run" : "ok",
					title: compactPreview(trimmed),
					...(trimmed.length > 64
						? {
								detail: createElement(
									"div",
									{ className: "whitespace-pre-wrap wrap-anywhere" },
									trimmed,
								),
							}
						: {}),
				});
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
			subagent.status === "running" ? "run" : subagent.status === "failed" ? "bad" : "ok";
		const summaryCode = formatSubagentSummary(subagent.parts, subagent.result);
		steps.push({
			id: `subagent-${subagent.id}-${index}`,
			state,
			title: subagent.name,
			...(subagent.error
				? { detail: subagent.error, outputKind: "failure" as const }
				: density === "detailed" && summaryCode.length > 0
					? {
							output: createElement(CodeBlock, { code: summaryCode, maxHeight: 240 }),
							outputKind: "raw" as const,
						}
					: density === "standard" && summaryCode.length > 0
						? { detail: renderCollapsibleToolCode(m.tool_call_output(), summaryCode) }
						: {}),
		});
	}
	return steps;
}

export function summarizeStepTitles(steps: readonly LedgerStep[]): string {
	const nonThinking = steps.filter((step) => !step.id.endsWith("-thinking"));
	const source = nonThinking.length > 0 ? nonThinking : steps;
	return source
		.map((step) => (typeof step.title === "string" ? step.title : ""))
		.filter((title) => title.length > 0)
		.slice(0, 3)
		.join("、");
}
