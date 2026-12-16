import { describe, expect, test } from "bun:test";
import { SubagentBus, ToolPolicyGate } from "@tsukaima/core";
import {
	CHAT_AGENT_PROFILE,
	CODING_AGENT_PROFILE,
	GOAL_AGENT_PROFILE,
	SIDECHAT_AGENT_PROFILE,
	createBuiltinAgentProfileRegistry,
} from "../src/services/agent-profiles.ts";
import { buildRootAuthChainFromCaller } from "../src/services/auth-chain-factory.ts";
import { createSubagentToolsExtension } from "../src/services/subagent-tools.ts";

function testApi(conversationId: string) {
	return {
		callId: "test-call",
		conversationId: conversationId as unknown as number,
		now: () => Date.now(),
		taskId: conversationId as unknown as number,
	};
}

describe("Builtin AgentProfile registry security invariants", () => {
	test("locks Goal, Sidechat, and Coding surface boundaries per reviewed spec", () => {
		const registry = createBuiltinAgentProfileRegistry();
		expect(registry.size).toBe(7);

		// Goal profile cannot create goals, run code_run, or spawn subagents
		expect(GOAL_AGENT_PROFILE.subagentPolicy.maxDepth).toBe(0);
		expect(GOAL_AGENT_PROFILE.declaredCapabilities).not.toContain("goal.create");
		expect(GOAL_AGENT_PROFILE.declaredCapabilities).not.toContain("code.run");
		expect(GOAL_AGENT_PROFILE.declaredCapabilities).not.toContain("subagent.spawn");

		// Sidechat profile is strictly zero-tool single-shot
		expect(SIDECHAT_AGENT_PROFILE.declaredCapabilities).toEqual([]);
		expect(SIDECHAT_AGENT_PROFILE.allowedTools).toEqual([]);
		expect(SIDECHAT_AGENT_PROFILE.budget.maxSteps).toBe(1);

		// Coding profile cannot spawn another coding workspace or goal
		expect(CODING_AGENT_PROFILE.subagentPolicy.allowedProfiles).not.toContain("coding");
		expect(CODING_AGENT_PROFILE.subagentPolicy.allowedProfiles).not.toContain("goal");
	});
});

describe("Native agent_{spawn,status,steer,stop} tools", () => {
	test("spawns allowed maintenance subagent, inspects status, and blocks disallowed or tainted spawns", async () => {
		const gate = new ToolPolicyGate();
		const profiles = createBuiltinAgentProfileRegistry();
		const bus = new SubagentBus({
			profiles,
			toolsForProfile: () => new Map(),
			modelStepForProfile: () => async () => ({ text: "compacted", done: true }),
			gate,
		});

		let activeChain = buildRootAuthChainFromCaller({
			rootConversationId: "conv-sub-tools",
			surface: "chat",
			caller: { chatKind: "private", isAdmin: false, senderPlatformId: "user-1" },
		});

		const ext = createSubagentToolsExtension({
			bus,
			gate,
			parentProfile: CHAT_AGENT_PROFILE,
			resolveAuthChain: async () => activeChain,
		});

		const spawnTool = ext.tools!.find((t) => t.name === "agent_spawn")!;
		const statusTool = ext.tools!.find((t) => t.name === "agent_status")!;

		// Allowed spawn succeeds
		const spawnRes = await spawnTool.execute(
			{ profileId: "compaction", task: "summarize recent turns", title: "compact" },
			testApi("conv-sub-tools"),
			undefined,
		);
		const spawnBody = JSON.parse(spawnRes.output[0]!.text!);
		expect(spawnBody.ok).toBe(true);
		expect(spawnBody.run.profileId).toBe("compaction");

		const settled = await bus.awaitRun(spawnBody.run.runId);
		expect(settled?.status).toBe("completed");
		expect(settled?.output).toBe("compacted");

		// Status with includeCompleted returns the completed run
		const statusRes = await statusTool.execute(
			{ runId: spawnBody.run.runId, includeCompleted: true },
			testApi("conv-sub-tools"),
			undefined,
		);
		const statusBody = JSON.parse(statusRes.output[0]!.text!);
		expect(statusBody.runs.length).toBe(1);

		// Tainted chain is denied by ToolPolicyGate before reaching SubagentBus
		activeChain = buildRootAuthChainFromCaller({
			rootConversationId: "conv-sub-tools",
			surface: "chat",
			caller: { chatKind: "group", isAdmin: true, senderPlatformId: "admin-1" },
			tainted: true,
			taintReason: "mixed_steer",
		});
		const deniedRes = await spawnTool.execute(
			{ profileId: "compaction", task: "should fail" },
			testApi("conv-sub-tools"),
			undefined,
		);
		expect(JSON.parse(deniedRes.output[0]!.text!).ok).toBe(false);
	});
});
