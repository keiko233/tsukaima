import { type ModelMessage, maxIterations } from "@tanstack/ai";
import { DEFAULT_SKILL_NUDGE_TOOL_CALLS } from "@tsukaima/contracts";
import { MonotonicLoopGuard } from "./budget-meter-and-loop-guard.ts";
import type { RunTrackState } from "./run-track-state.ts";

export const DEFAULT_MAX_CHAT_TOOL_STEPS = 24;
/**
 * Model-call ceiling for one turn on the shared chat harness. The library default of 50 cut
 * long Goal turns off mid tool call; chat is already bounded by the step guard well below this,
 * and Goal turns are bounded by their watchdog, so this is only a runaway backstop.
 */
export const HARNESS_MAX_LOOP_ITERATIONS = 100;

/** The ceiling never undercuts a deliberately raised chat guard, so the guard stays the binding limit. */
export function harnessLoopStrategy(maxChatToolSteps?: number) {
	return maxIterations(Math.max(HARNESS_MAX_LOOP_ITERATIONS, (maxChatToolSteps ?? 0) + 8));
}
export const DEVICE_SOFT_CALL_THRESHOLD = 4;
export const DEVICE_HARD_CALL_THRESHOLD = 6;
export const DEVICE_SOFT_OBSERVE_THRESHOLD = 3;
export const DEVICE_HARD_OBSERVE_THRESHOLD = 4;
export { DEFAULT_SKILL_NUDGE_TOOL_CALLS };

export const CHAT_STEP_WRAP_UP_PROMPT =
	"Your tool-call loop ended without a final reply to the user. Tools are now disabled for this turn—summarize what you observed or completed so far, explain any blocker, and state the recommended next step concisely in the user's language.";

export const DEVICE_LOOP_TOOL_NAMES: ReadonlySet<string> = new Set([
	"device_observe",
	"device_act",
	"device_ground_and_act",
	"device_servo_drag",
	"device_a11y",
	"device_watch",
	"device_policy",
	"device_autopilot",
	"device_exec",
]);

const DEVICE_LOOP_CANONICAL_SUFFIXES = [
	".observe",
	".act",
	".ground_and_act",
	".servo_drag",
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
	| "device-goal-handoff"
	| "goal-notebook-nudge"
	| "semantic-repeat-loop"
	| "skill-distillation-nudge";

export interface ChatStepGuardEvaluation<TTool extends { readonly name: string }> {
	readonly guardKind: ChatStepGuardKind;
	readonly providerMessages: ModelMessage[];
	readonly tools: TTool[];
}

export interface RecordRunToolGuardMeta {
	readonly isError?: boolean | undefined;
	readonly maxRepeatFingerprint?: number | undefined;
	readonly semanticFingerprint?: string | undefined;
	readonly skillName?: string | undefined;
}

const runLoopGuards = new WeakMap<RunTrackState, MonotonicLoopGuard>();
const semanticRepeatLoopRuns = new WeakSet<RunTrackState>();

function getOrCreateRunLoopGuard(run: RunTrackState, maxRepeatFingerprint = 3): MonotonicLoopGuard {
	let guard = runLoopGuards.get(run);
	if (guard === undefined) {
		guard = new MonotonicLoopGuard({
			deadlineMs: Number.MAX_SAFE_INTEGER,
			maxRepeatFingerprint,
			maxToolCalls: HARNESS_MAX_LOOP_ITERATIONS,
			maxTurns: HARNESS_MAX_LOOP_ITERATIONS,
		});
		runLoopGuards.set(run, guard);
	}
	return guard;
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

export function isSkillLoadToolName(toolName: string): boolean {
	return toolName === "load_skill" || toolName === "skills.load";
}

export function isSkillMutateToolName(toolName: string): boolean {
	return (
		toolName === "skill_install" ||
		toolName === "skills.install" ||
		toolName === "skill_patch" ||
		toolName === "skills.patch"
	);
}

export function recordRunToolGuardStep(
	run: RunTrackState,
	toolName: string,
	meta?: RecordRunToolGuardMeta,
): void {
	run.totalToolCalls += 1;
	run.lastToolName = toolName;
	if (meta?.semanticFingerprint !== undefined && meta.semanticFingerprint.trim().length > 0) {
		const guard = getOrCreateRunLoopGuard(run, meta.maxRepeatFingerprint);
		const verdict = guard.consumeToolCall(`${toolName}:${meta.semanticFingerprint}`);
		if (!verdict.allowed && verdict.reason === "semantic_repeat_loop") {
			semanticRepeatLoopRuns.add(run);
		}
	}
	if (meta?.isError === true) {
		run.toolErrorCount += 1;
	}
	if (isSkillMutateToolName(toolName)) {
		run.skillMutated = true;
	}
	if (isSkillLoadToolName(toolName) && meta?.skillName !== undefined) {
		const trimmed = meta.skillName.trim();
		if (trimmed.length > 0) run.loadedSkillNames.add(trimmed);
	}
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

function evaluateSkillDistillationNudge<TTool extends { readonly name: string }>(input: {
	readonly baseMessages: ModelMessage[];
	readonly baseTools: TTool[];
	readonly run: RunTrackState;
	readonly skillNudgeToolCalls?: number | undefined;
}): ChatStepGuardEvaluation<TTool> | undefined {
	const { baseMessages, baseTools, run } = input;
	if (run.skillMutated || run.skillNudgeInjected) return undefined;
	if (!baseTools.some((tool) => isSkillMutateToolName(tool.name))) return undefined;
	const threshold = Math.max(3, input.skillNudgeToolCalls ?? DEFAULT_SKILL_NUDGE_TOOL_CALLS);
	const loadedSkillSnag = run.loadedSkillNames.size > 0 && run.toolErrorCount >= 1;
	const complexWorkflow = run.totalToolCalls >= threshold;
	if (!complexWorkflow && !loadedSkillSnag) return undefined;

	run.skillNudgeInjected = true;
	const loadedList = [...run.loadedSkillNames].join(", ");
	const body =
		run.loadedSkillNames.size > 0
			? `You loaded skill(s) [${loadedList}] during this multi-step run. Before finishing, check if any missing step, outdated command, or pitfall you hit should be patched via skill_patch; if nothing reusable changed, ignore this cue and finish normally.`
			: `This run used ${run.totalToolCalls} tool calls${run.toolErrorCount > 0 ? ` (${run.toolErrorCount} error recovery)` : ""}. Before finishing, if you discovered a reusable procedure or non-obvious workaround worth keeping for future sessions, distill it into a focused skill via skill_install (following your <skill_autonomy> guidance); otherwise ignore this cue and reply normally.`;
	const guardText = [
		`<harness-guard kind="skill-distillation-nudge" steps="${run.totalToolCalls}" errors="${run.toolErrorCount}">`,
		body,
		"</harness-guard>",
	].join("\n");
	return {
		guardKind: "skill-distillation-nudge",
		providerMessages: injectEphemeralGuardMessage(baseMessages, guardText),
		tools: baseTools,
	};
}

export function evaluateChatStepGuard<TTool extends { readonly name: string }>(input: {
	readonly consumeGoalNudge?: ((conversationId: string) => string | undefined) | undefined;
	readonly conversationId?: string | undefined;
	readonly maxChatToolSteps?: number | undefined;
	readonly providerMessages: readonly ModelMessage[];
	readonly run: RunTrackState | undefined;
	readonly skillNudgeToolCalls?: number | undefined;
	readonly surface: "chat" | "goal" | "workspace";
	readonly tools: readonly TTool[];
}): ChatStepGuardEvaluation<TTool> {
	const baseMessages = [...input.providerMessages];
	const baseTools = [...input.tools];
	const run = input.run;
	if (
		input.surface === "goal" &&
		input.conversationId !== undefined &&
		input.consumeGoalNudge !== undefined
	) {
		const text = input.consumeGoalNudge(input.conversationId);
		if (text !== undefined && text.length > 0) {
			const guardText = [
				'<harness-guard kind="goal-notebook-nudge">',
				text,
				"</harness-guard>",
			].join("\n");
			return {
				guardKind: "goal-notebook-nudge",
				providerMessages: injectEphemeralGuardMessage(baseMessages, guardText),
				tools: baseTools,
			};
		}
	}
	if (run === undefined || run.kind !== "chat") {
		return { guardKind: "none", providerMessages: baseMessages, tools: baseTools };
	}
	if (input.surface === "workspace") {
		const nudge = evaluateSkillDistillationNudge({
			baseMessages,
			baseTools,
			run,
			skillNudgeToolCalls: input.skillNudgeToolCalls,
		});
		return nudge ?? { guardKind: "none", providerMessages: baseMessages, tools: baseTools };
	}
	if (input.surface !== "chat") {
		return { guardKind: "none", providerMessages: baseMessages, tools: baseTools };
	}

	if (semanticRepeatLoopRuns.has(run)) {
		const guardText = [
			`<harness-guard kind="semantic-repeat-loop" steps="${run.totalToolCalls}" last-tool="${run.lastToolName ?? "unknown"}">`,
			"Repeated identical tool invocations were detected and tools are disabled for this turn to break an infinite agentic loop.",
			"Reply concisely to the user now: summarize what you attempted, explain why repeating the call did not progress, and state the next step.",
			"</harness-guard>",
		].join("\n");
		return {
			guardKind: "semantic-repeat-loop",
			providerMessages: injectEphemeralGuardMessage(baseMessages, guardText),
			tools: [],
		};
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

	const skillNudge = evaluateSkillDistillationNudge({
		baseMessages,
		baseTools,
		run,
		skillNudgeToolCalls: input.skillNudgeToolCalls,
	});
	if (skillNudge !== undefined) return skillNudge;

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
