import { createElement, type ReactNode } from "react";
import type { LiveRunModel, RunSegmentStatus } from "@tsukaima/contracts";
import { CodeBlock, type LedgerDensity, type LedgerStep, type StatusKey } from "@tsukaima/ui";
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

function toolFirstArg(argumentsText: string): string | null {
	const trimmed = argumentsText.trim();
	if (trimmed.length === 0) return null;
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const firstVal = Object.values(parsed as Record<string, unknown>)[0];
			if (typeof firstVal === "string" && firstVal.trim().length > 0) {
				const compact = firstVal.trim().replaceAll(/\s+/gu, " ");
				return compact.length > 64 ? `${compact.slice(0, 61)}…` : compact;
			}
		}
	} catch {
		// Ignore non-JSON arguments.
	}
	return null;
}

function formatRoundModelLabel(model: LiveRunModel): string {
	return model.modelId;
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
		if (density !== "brief" && (round.model || round.thinking.trim().length > 0)) {
			steps.push({
				id: `${roundKey}-thinking`,
				state: round.active && working ? "run" : "ok",
				title: round.model
					? `${m.run_step_thinking()} · ${formatRoundModelLabel(round.model)}`
					: m.run_step_thinking(),
				meta: formatDurationLabel(round.durationMs),
				...(density === "detailed" && round.thinking.trim().length > 0
					? { detail: round.thinking.trim() }
					: {}),
			});
		}
		for (const tool of round.tools) {
			const state: StatusKey = tool.state === "running" ? "run" : tool.isError ? "bad" : "ok";
			const outputParts: string[] = [];
			if (tool.argumentsText.trim().length > 0) {
				outputParts.push(`${m.tool_call_input()}\n${tool.argumentsText.trim()}`);
			}
			const outputText = tool.output.trim();
			if (outputText.length > 0) {
				outputParts.push(`${m.tool_call_output()}\n${outputText}`);
			}
			const isDiff =
				!tool.isError && renderDiffOutput !== undefined && looksLikeUnifiedDiff(outputText);
			const argPreview = renderDiffOutput !== undefined ? toolFirstArg(tool.argumentsText) : null;
			const title = argPreview ? `${tool.name} · ${argPreview}` : tool.name;
			steps.push({
				id: `${roundKey}-tool-${tool.id}`,
				state,
				title,
				...(tool.isError
					? {
							output: createElement(CodeBlock, {
								code: outputText || m.tool_call_no_output(),
								maxHeight: 200,
							}),
							outputKind: "failure" as const,
						}
					: isDiff
						? {
								output: renderDiffOutput(outputText),
								outputKind: "diff" as const,
							}
						: density === "detailed" && outputParts.length > 0
							? {
									output: createElement(CodeBlock, {
										code: outputParts.join("\n\n"),
										maxHeight: 200,
									}),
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
			subagent.status === "running" ? "run" : subagent.status === "failed" ? "bad" : "ok";
		steps.push({
			id: `subagent-${subagent.id}-${index}`,
			state,
			title: subagent.name,
			...(subagent.error ? { detail: subagent.error, outputKind: "failure" as const } : {}),
		});
	}
	return steps;
}

export function summarizeStepTitles(steps: readonly LedgerStep[]): string {
	return steps
		.map((step) => (typeof step.title === "string" ? step.title : ""))
		.filter((title) => title.length > 0)
		.slice(0, 3)
		.join("、");
}
