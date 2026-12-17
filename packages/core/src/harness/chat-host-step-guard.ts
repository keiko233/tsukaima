import type { ModelMessage } from "@tanstack/ai";
import type { RunTrackState } from "./run-track-state.ts";

export const DEFAULT_MAX_CHAT_TOOL_STEPS = 24;
export const DEVICE_SOFT_CALL_THRESHOLD = 4;
export const DEVICE_HARD_CALL_THRESHOLD = 6;
export const DEVICE_SOFT_OBSERVE_THRESHOLD = 3;
export const DEVICE_HARD_OBSERVE_THRESHOLD = 4;

export const CHAT_STEP_WRAP_UP_PROMPT =
	"Your tool-call loop ended without a final reply to the user. Tools are now disabled for this turn—summarize what you observed or completed so far, explain any blocker, and state the recommended next step concisely in the user's language.";

export const DEVICE_LOOP_TOOL_NAMES: ReadonlySet<string> = new Set([
	"device_observe",
	"device_act",
	"device_a11y",
	"device_watch",
	"device_policy",
	"device_autopilot",
	"device_exec",
]);

const DEVICE_LOOP_CANONICAL_SUFFIXES = [
	".observe",
	".act",
	".a11y",
	".watch",
	".policy",
	".autopilot",
	".exec",
] as const;

export type ChatStepGuardKind =
	| "none"
	| "step-budget-warning"
	| "step-budget-exhausted"
	| "device-goal-nudge"
	| "device-goal-handoff";

export interface ChatStepGuardEvaluation<TTool extends { readonly name: string }> {
	readonly guardKind: ChatStepGuardKind;
	readonly providerMessages: ModelMessage[];
	readonly tools: TTool[];
}

export function isDeviceLoopToolName(toolName: string): boolean {
	if (DEVICE_LOOP_TOOL_NAMES.has(toolName)) return true;
	if (!toolName.startsWith("device-control.")) return false;
	return DEVICE_LOOP_CANONICAL_SUFFIXES.some((suffix) => toolName.endsWith(suffix));
}

export function isDeviceObserveToolName(toolName: string): boolean {
	return toolName === "device_observe" || toolName === "device-control.observe";
}

export function isGoalStartToolName(toolName: string): boolean {
	return toolName === "goal_start" || toolName.endsWith(".goal_start");
}

export function recordRunToolGuardStep(run: RunTrackState, toolName: string): void {
	run.totalToolCalls += 1;
	run.lastToolName = toolName;
	if (isGoalStartToolName(toolName)) {
		run.goalStarted = true;
		run.consecutiveObserveCalls = 0;
		return;
	}
	if (isDeviceObserveToolName(toolName)) {
		run.deviceToolCalls += 1;
		run.consecutiveObserveCalls += 1;
		return;
	}
	if (isDeviceLoopToolName(toolName)) {
		run.deviceToolCalls += 1;
		run.consecutiveObserveCalls = 0;
		return;
	}
	run.consecutiveObserveCalls = 0;
}

export function shouldWrapUpChatRun(
	run: RunTrackState | undefined,
	maxChatToolSteps?: number,
): boolean {
	if (run === undefined || run.kind !== "chat" || run.totalToolCalls === 0) return false;
	if (run.forceWrapUp || run.stepBudgetReached) return true;
	const maxSteps = Math.max(4, maxChatToolSteps ?? DEFAULT_MAX_CHAT_TOOL_STEPS);
	if (run.totalToolCalls >= maxSteps) return true;
	return (
		!run.goalStarted &&
		(run.deviceToolCalls >= DEVICE_HARD_CALL_THRESHOLD ||
			run.consecutiveObserveCalls >= DEVICE_HARD_OBSERVE_THRESHOLD)
	);
}

export function injectEphemeralGuardMessage(
	messages: readonly ModelMessage[],
	guardText: string,
): ModelMessage[] {
	if (messages.length === 0) {
		return [{ content: guardText, role: "user" }];
	}
	const last = messages.at(-1);
	if (last !== undefined && last.role === "user") {
		const mergedContent =
			typeof last.content === "string"
				? `${last.content}\n\n${guardText}`
				: Array.isArray(last.content)
					? [...last.content, { content: `\n\n${guardText}`, type: "text" as const }]
					: guardText;
		return [...messages.slice(0, -1), { ...last, content: mergedContent }];
	}
	return [...messages, { content: guardText, role: "user" }];
}

export function evaluateChatStepGuard<TTool extends { readonly name: string }>(input: {
	readonly maxChatToolSteps?: number | undefined;
	readonly providerMessages: readonly ModelMessage[];
	readonly run: RunTrackState | undefined;
	readonly surface: "chat" | "goal" | "workspace";
	readonly tools: readonly TTool[];
}): ChatStepGuardEvaluation<TTool> {
	const baseMessages = [...input.providerMessages];
	const baseTools = [...input.tools];
	const run = input.run;
	if (input.surface !== "chat" || run === undefined || run.kind !== "chat") {
		return { guardKind: "none", providerMessages: baseMessages, tools: baseTools };
	}

	const maxSteps = Math.max(4, input.maxChatToolSteps ?? DEFAULT_MAX_CHAT_TOOL_STEPS);
	if (run.forceWrapUp || run.totalToolCalls >= maxSteps) {
		if (run.totalToolCalls >= maxSteps) {
			run.stepBudgetReached = true;
		}
		const guardText = [
			`<harness-guard kind="step-budget-exhausted" steps="${run.totalToolCalls}" limit="${maxSteps}">`,
			"Chat tool-step budget for this turn has been reached and tools are disabled for this final call.",
			"Reply concisely to the user now: summarize what you checked or did, what remains unfinished, and whether they should delegate the rest to a background Goal (goal_start).",
			"</harness-guard>",
		].join("\n");
		return {
			guardKind: "step-budget-exhausted",
			providerMessages: injectEphemeralGuardMessage(baseMessages, guardText),
			tools: [],
		};
	}

	if (
		!run.goalStarted &&
		(run.deviceToolCalls >= DEVICE_HARD_CALL_THRESHOLD ||
			run.consecutiveObserveCalls >= DEVICE_HARD_OBSERVE_THRESHOLD)
	) {
		const filteredTools = baseTools.filter((tool) => !isDeviceLoopToolName(tool.name));
		const guardText = [
			`<harness-guard kind="device-goal-handoff" device-calls="${run.deviceToolCalls}" consecutive-observe="${run.consecutiveObserveCalls}">`,
			"Direct device loop tools have been disabled for this Chat turn to prevent blocking the conversation.",
			'For multi-step device workflows, games, or continuous observation, call goal_start({ adapterKind: "device", targetId, objective }) now; otherwise reply concisely to the user with your current findings.',
			"</harness-guard>",
		].join("\n");
		return {
			guardKind: "device-goal-handoff",
			providerMessages: injectEphemeralGuardMessage(baseMessages, guardText),
			tools: filteredTools,
		};
	}

	const softStepThreshold = Math.max(1, maxSteps - 2);
	if (run.totalToolCalls >= softStepThreshold) {
		const remaining = Math.max(1, maxSteps - run.totalToolCalls);
		const guardText = [
			`<harness-guard kind="step-budget-warning" steps="${run.totalToolCalls}" limit="${maxSteps}" remaining="${remaining}">`,
			`Only ${remaining} tool step(s) remain in this Chat turn before tools are disabled.`,
			"Wrap up your answer now or delegate ongoing multi-step work via goal_start.",
			"</harness-guard>",
		].join("\n");
		return {
			guardKind: "step-budget-warning",
			providerMessages: injectEphemeralGuardMessage(baseMessages, guardText),
			tools: baseTools,
		};
	}

	if (
		!run.goalStarted &&
		(run.deviceToolCalls >= DEVICE_SOFT_CALL_THRESHOLD ||
			run.consecutiveObserveCalls >= DEVICE_SOFT_OBSERVE_THRESHOLD)
	) {
		const guardText = [
			`<harness-guard kind="device-goal-nudge" device-calls="${run.deviceToolCalls}" consecutive-observe="${run.consecutiveObserveCalls}">`,
			"You have made several consecutive device calls inside Chat.",
			'Do not keep polling device_observe or looping device_act in Chat—delegate multi-step or game tasks via goal_start({ adapterKind: "device", targetId, objective }) so Chat stays responsive.',
			"</harness-guard>",
		].join("\n");
		return {
			guardKind: "device-goal-nudge",
			providerMessages: injectEphemeralGuardMessage(baseMessages, guardText),
			tools: baseTools,
		};
	}

	return { guardKind: "none", providerMessages: baseMessages, tools: baseTools };
}

export function buildStepGuardFallbackText(run: RunTrackState): string {
	const steps = run.totalToolCalls;
	const lastTool = run.lastToolName ?? "tool";
	const needsGoalHint = run.deviceToolCalls >= DEVICE_SOFT_CALL_THRESHOLD && !run.goalStarted;
	if (run.stepBudgetReached) {
		const suffix = needsGoalHint
			? " 这类多步设备/游戏操控任务建议交给后台 Goal（goal_start）持续执行，需要的话可以直接告诉我目标，我为你启动 Goal。"
			: " 如需继续执行未完成的步骤，请直接告诉我继续或将其交给后台 Goal 处理。";
		return `本次对话已达到单轮最大工具调用步数（共执行 ${steps} 步，最后一步：${lastTool}），已自动暂停以避免超时无响应。${suffix}`;
	}
	const suffix = needsGoalHint
		? " 如需持续操控设备或游玩，建议直接让我通过后台 Goal（goal_start）接管执行。"
		: " 你可以告诉我下一步想继续查看或执行什么。";
	return `本次对话已执行 ${steps} 步工具调用（最后一步：${lastTool}），但模型未输出最终总结文本。${suffix}`;
}
