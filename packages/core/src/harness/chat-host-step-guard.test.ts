import { describe, expect, test } from "bun:test";
import type { ModelMessage } from "@tanstack/ai";
import {
	CHAT_STEP_WRAP_UP_PROMPT,
	DEFAULT_MAX_CHAT_TOOL_STEPS,
	DEVICE_HARD_CALL_THRESHOLD,
	DEVICE_HARD_OBSERVE_THRESHOLD,
	DEVICE_SOFT_CALL_THRESHOLD,
	DEVICE_SOFT_OBSERVE_THRESHOLD,
	HARNESS_MAX_LOOP_ITERATIONS,
	buildStepGuardFallbackText,
	evaluateChatStepGuard,
	isDeviceLoopToolName,
	recordRunToolGuardStep,
	shouldWrapUpChatRun,
} from "./chat-host-step-guard.ts";
import { createRunTrackState } from "./run-track-state.ts";

const SAMPLE_TOOLS = [
	{ name: "device_observe" },
	{ name: "device_act" },
	{ name: "device_a11y" },
	{ name: "device_list" },
	{ name: "goal_start" },
	{ name: "goal_status" },
	{ name: "mem_read" },
] as const;

const SAMPLE_MESSAGES: ModelMessage[] = [
	{ content: "帮我玩一下明日方舟", role: "user" },
	{ content: '{"ok":true}', role: "tool", toolCallId: "call_1" },
];

function makeChatRun(kind: "chat" | "background" = "chat") {
	return createRunTrackState({
		kind,
		model: undefined,
		operationId: "op-1",
		runningRequest: "play game",
		startedAtMs: 1_000,
		submissionRequestId: "req-1",
	});
}

describe("chat-host-step-guard", () => {
	test("exempts goal and workspace surfaces and background runs", () => {
		const run = makeChatRun("chat");
		for (let i = 0; i < DEFAULT_MAX_CHAT_TOOL_STEPS + 5; i += 1) {
			recordRunToolGuardStep(run, "device_observe");
		}
		for (const surface of ["goal", "workspace"] as const) {
			const res = evaluateChatStepGuard({
				providerMessages: SAMPLE_MESSAGES,
				run,
				surface,
				tools: SAMPLE_TOOLS,
			});
			expect(res.guardKind).toBe("none");
			expect(res.tools).toHaveLength(SAMPLE_TOOLS.length);
			expect(res.providerMessages).toHaveLength(SAMPLE_MESSAGES.length);
		}

		const bgRun = makeChatRun("background");
		for (let i = 0; i < 30; i += 1) recordRunToolGuardStep(bgRun, "device_observe");
		const bgRes = evaluateChatStepGuard({
			providerMessages: SAMPLE_MESSAGES,
			run: bgRun,
			surface: "chat",
			tools: SAMPLE_TOOLS,
		});
		expect(bgRes.guardKind).toBe("none");
	});

	test("issues soft warning at maxSteps - 2 and strips all tools at maxSteps", () => {
		const run = makeChatRun("chat");
		const maxSteps = 10;
		for (let i = 0; i < 7; i += 1) recordRunToolGuardStep(run, "mem_read");
		expect(
			evaluateChatStepGuard({
				maxChatToolSteps: maxSteps,
				providerMessages: SAMPLE_MESSAGES,
				run,
				surface: "chat",
				tools: SAMPLE_TOOLS,
			}).guardKind,
		).toBe("none");

		recordRunToolGuardStep(run, "mem_read"); // 8 === maxSteps - 2
		const soft = evaluateChatStepGuard({
			maxChatToolSteps: maxSteps,
			providerMessages: SAMPLE_MESSAGES,
			run,
			surface: "chat",
			tools: SAMPLE_TOOLS,
		});
		expect(soft.guardKind).toBe("step-budget-warning");
		expect(soft.tools).toHaveLength(SAMPLE_TOOLS.length);
		expect(String(soft.providerMessages.at(-1)?.content)).toContain("step-budget-warning");

		recordRunToolGuardStep(run, "mem_read"); // 9
		recordRunToolGuardStep(run, "mem_read"); // 10 === maxSteps
		const hard = evaluateChatStepGuard({
			maxChatToolSteps: maxSteps,
			providerMessages: SAMPLE_MESSAGES,
			run,
			surface: "chat",
			tools: SAMPLE_TOOLS,
		});
		expect(hard.guardKind).toBe("step-budget-exhausted");
		expect(hard.tools).toHaveLength(0);
		expect(run.stepBudgetReached).toBe(true);
		expect(String(hard.providerMessages.at(-1)?.content)).toContain("step-budget-exhausted");
	});

	test("nudges on consecutive device_observe and strips device loop tools on hard threshold", () => {
		const run = makeChatRun("chat");
		for (let i = 0; i < DEVICE_SOFT_OBSERVE_THRESHOLD; i += 1) {
			recordRunToolGuardStep(run, "device_observe");
		}
		const nudge = evaluateChatStepGuard({
			providerMessages: SAMPLE_MESSAGES,
			run,
			surface: "chat",
			tools: SAMPLE_TOOLS,
		});
		expect(nudge.guardKind).toBe("device-goal-nudge");
		expect(nudge.tools).toHaveLength(SAMPLE_TOOLS.length);
		expect(String(nudge.providerMessages.at(-1)?.content)).toContain("goal_start");

		for (let i = DEVICE_SOFT_OBSERVE_THRESHOLD; i < DEVICE_HARD_OBSERVE_THRESHOLD; i += 1) {
			recordRunToolGuardStep(run, "device_observe");
		}
		const handoff = evaluateChatStepGuard({
			providerMessages: SAMPLE_MESSAGES,
			run,
			surface: "chat",
			tools: SAMPLE_TOOLS,
		});
		expect(handoff.guardKind).toBe("device-goal-handoff");
		const remainingNames = handoff.tools.map((t) => t.name);
		expect(remainingNames).not.toContain("device_observe");
		expect(remainingNames).not.toContain("device_act");
		expect(remainingNames).not.toContain("device_a11y");
		expect(remainingNames).toContain("goal_start");
		expect(remainingNames).toContain("goal_status");
		expect(remainingNames).toContain("device_list");
		expect(remainingNames).toContain("mem_read");
	});

	test("disarms device handoff guard once goal_start is called", () => {
		const run = makeChatRun("chat");
		for (let i = 0; i < DEVICE_HARD_CALL_THRESHOLD; i += 1) {
			recordRunToolGuardStep(run, i % 2 === 0 ? "device_observe" : "device_act");
		}
		recordRunToolGuardStep(run, "goal_start");
		expect(run.goalStarted).toBe(true);

		const evaluated = evaluateChatStepGuard({
			providerMessages: SAMPLE_MESSAGES,
			run,
			surface: "chat",
			tools: SAMPLE_TOOLS,
		});
		expect(evaluated.guardKind).toBe("none");
		expect(evaluated.tools).toHaveLength(SAMPLE_TOOLS.length);
	});

	test("recognizes canonical device-control.* tool names", () => {
		expect(isDeviceLoopToolName("device_observe")).toBe(true);
		expect(isDeviceLoopToolName("device-control.observe")).toBe(true);
		expect(isDeviceLoopToolName("device-control.act")).toBe(true);
		expect(isDeviceLoopToolName("device_list")).toBe(false);
		expect(isDeviceLoopToolName("goal_start")).toBe(false);
	});

	test("merges ephemeral guard into trailing user message to keep alternating roles", () => {
		const run = makeChatRun("chat");
		run.forceWrapUp = true;
		const trailingUser: ModelMessage[] = [{ content: CHAT_STEP_WRAP_UP_PROMPT, role: "user" }];
		const res = evaluateChatStepGuard({
			providerMessages: trailingUser,
			run,
			surface: "chat",
			tools: SAMPLE_TOOLS,
		});
		expect(res.guardKind).toBe("step-budget-exhausted");
		expect(res.tools).toHaveLength(0);
		expect(res.providerMessages).toHaveLength(1);
		expect(res.providerMessages[0]?.role).toBe("user");
		expect(String(res.providerMessages[0]?.content)).toContain("step-budget-exhausted");
	});

	test("builds deterministic fallback reply with step count, last tool, and Goal hint", () => {
		const run = makeChatRun("chat");
		for (let i = 0; i < DEVICE_SOFT_CALL_THRESHOLD; i += 1) {
			recordRunToolGuardStep(run, "device_observe");
		}
		run.stepBudgetReached = true;
		const text = buildStepGuardFallbackText(run);
		expect(text).toContain(String(DEVICE_SOFT_CALL_THRESHOLD));
		expect(text).toContain("device_observe");
		expect(text).toContain("goal_start");
	});

	test("only wraps up after the step budget or device hard threshold", () => {
		const run = makeChatRun("chat");
		recordRunToolGuardStep(run, "mem_read");
		expect(shouldWrapUpChatRun(run)).toBe(false);

		for (let i = 1; i < 10; i += 1) recordRunToolGuardStep(run, "mem_read");
		expect(shouldWrapUpChatRun(run, 10)).toBe(true);

		const deviceRun = makeChatRun("chat");
		for (let i = 0; i < DEVICE_HARD_CALL_THRESHOLD; i += 1) {
			recordRunToolGuardStep(deviceRun, "device_act");
		}
		expect(shouldWrapUpChatRun(deviceRun)).toBe(true);
	});

	test("injects a single non-blocking skill-distillation-nudge after >= 5 tool calls when skill tools are present", () => {
		const toolsWithSkills = [
			...SAMPLE_TOOLS,
			{ name: "load_skill" },
			{ name: "skill_install" },
			{ name: "skill_patch" },
		];
		const run = makeChatRun("chat");
		for (let i = 0; i < 4; i += 1) recordRunToolGuardStep(run, "mem_read");
		expect(
			evaluateChatStepGuard({
				providerMessages: SAMPLE_MESSAGES,
				run,
				surface: "chat",
				tools: toolsWithSkills,
			}).guardKind,
		).toBe("none");

		recordRunToolGuardStep(run, "mem_read"); // 5th tool call
		const nudged = evaluateChatStepGuard({
			providerMessages: SAMPLE_MESSAGES,
			run,
			surface: "chat",
			tools: toolsWithSkills,
		});
		expect(nudged.guardKind).toBe("skill-distillation-nudge");
		expect(nudged.tools).toHaveLength(toolsWithSkills.length);
		expect(String(nudged.providerMessages.at(-1)?.content)).toContain("skill-distillation-nudge");
		expect(String(nudged.providerMessages.at(-1)?.content)).toContain("skill_install");

		// Fires at most once per run
		recordRunToolGuardStep(run, "mem_read");
		const second = evaluateChatStepGuard({
			providerMessages: SAMPLE_MESSAGES,
			run,
			surface: "chat",
			tools: toolsWithSkills,
		});
		expect(second.guardKind).toBe("none");
	});

	test("nudges skill_patch immediately when a loaded skill encounters a tool error, and skips if already mutated", () => {
		const toolsWithSkills = [...SAMPLE_TOOLS, { name: "skill_patch" }];
		const run = makeChatRun("chat");
		recordRunToolGuardStep(run, "load_skill", { skillName: "deploy-check" });
		recordRunToolGuardStep(run, "mem_read", { isError: true });
		const nudged = evaluateChatStepGuard({
			providerMessages: SAMPLE_MESSAGES,
			run,
			surface: "workspace",
			tools: toolsWithSkills,
		});
		expect(nudged.guardKind).toBe("skill-distillation-nudge");
		expect(String(nudged.providerMessages.at(-1)?.content)).toContain("deploy-check");
		expect(String(nudged.providerMessages.at(-1)?.content)).toContain("skill_patch");

		// If the agent already called skill_patch or skill_install, never nudge
		const mutatedRun = makeChatRun("chat");
		for (let i = 0; i < 5; i += 1) recordRunToolGuardStep(mutatedRun, "mem_read");
		recordRunToolGuardStep(mutatedRun, "skill_install");
		const skipped = evaluateChatStepGuard({
			providerMessages: SAMPLE_MESSAGES,
			run: mutatedRun,
			surface: "chat",
			tools: toolsWithSkills,
		});
		expect(skipped.guardKind).toBe("none");
	});

	test("never injects skill-distillation-nudge when skill authoring tools are unavailable", () => {
		const run = makeChatRun("chat");
		for (let i = 0; i < 6; i += 1) recordRunToolGuardStep(run, "mem_read");
		const res = evaluateChatStepGuard({
			providerMessages: SAMPLE_MESSAGES,
			run,
			surface: "chat",
			tools: SAMPLE_TOOLS,
		});
		expect(res.guardKind).toBe("none");
	});
});

describe("harness loop ceiling", () => {
	test("sits well above the chat step guard so long Goal turns are not cut mid tool call", () => {
		expect(HARNESS_MAX_LOOP_ITERATIONS).toBeGreaterThan(50);
		expect(HARNESS_MAX_LOOP_ITERATIONS).toBeGreaterThan(DEFAULT_MAX_CHAT_TOOL_STEPS);
	});
});
