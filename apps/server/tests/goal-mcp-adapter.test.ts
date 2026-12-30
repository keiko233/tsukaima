import { describe, expect, test } from "bun:test";
import type { GoalRecord } from "@tsukaima/contracts";
import type { TanStackConversationHost } from "@tsukaima/core";
import { createGoalSessionAuthHandler } from "../src/lifecycle/goal-shell-guard.ts";
import type { TurnAuthTracker } from "../src/lifecycle/turn-auth-tracker.ts";
import { McpGoalAdapter } from "../src/services/goals/mcp-goal-adapter.ts";
import type { PluginHost } from "../src/services/plugin-host.ts";

function makeGoal(overrides: Partial<GoalRecord> = {}): GoalRecord {
	const now = new Date().toISOString();
	return {
		activeExecutionId: null,
		activeJobId: null,
		adapterKind: "mcp",
		allowedCapabilities: [],
		budget: {
			maxActions: 60,
			maxConsecutiveFailures: 3,
			maxIdleMs: 600_000,
			maxModelTurns: 24,
			maxWallTimeMs: 1_800_000,
		},
		checklist: [],
		checkpoint: { sideEffectPending: false },
		constraints: [],
		createdAt: now,
		durableConversationId: "goal:goal_mcp_test",
		failureReason: null,
		id: "goal_mcp_test",
		lastHeartbeatAt: now,
		nextRunAt: null,
		notebookKey: "mcp-test",
		notificationState: { lastNotifiedEventSeq: 0, terminalNotified: false },
		objective: "Run MCP workflow",
		originChatKind: "webui",
		ownerDisplayName: "Admin",
		ownerIsAdmin: true,
		ownerPlatformId: "admin-1",
		ownerUserId: "user-admin-1",
		parentChatObjectId: null,
		parentSessionId: "chat:parent",
		sessionId: "sess_goal_mcp_test",
		stage: "initializing",
		status: "pending",
		stopPolicy: {
			mode: "complete_when_done",
			onBudgetExhausted: "pause",
			pauseOnHumanTakeover: true,
		},
		summary: null,
		targetId: null,
		title: "MCP Test",
		updatedAt: now,
		usage: {
			actions: 0,
			consecutiveFailures: 0,
			estimatedCostUsd: 0,
			fastPathSteps: 0,
			fastPathTurns: 0,
			modelTurns: 0,
			stagnantObservations: 0,
			toolCalls: 0,
			wallTimeMs: 0,
		},
		version: 1,
		...overrides,
	};
}

function makeFakePluginHost(): PluginHost {
	return {
		tools: () => [
			{
				description: "Generate synthetic video",
				execute: async () => ({ content: [] }),
				lazy: true,
				name: "mcp.synthetic.render",
				parameters: { properties: {}, type: "object" },
				requiredPermissions: [],
				source: { id: "synthetic", kind: "mcp", label: "synthetic" },
			},
			{
				description: "Check synthetic job",
				execute: async () => ({ content: [] }),
				lazy: true,
				name: "mcp.synthetic.check",
				parameters: { properties: {}, type: "object" },
				requiredPermissions: [],
				source: { id: "synthetic", kind: "mcp", label: "synthetic" },
			},
			{
				description: "Execute shell command on device",
				execute: async () => ({ content: [] }),
				lazy: true,
				name: "device-control.exec",
				parameters: { properties: {}, type: "object" },
				requiredPermissions: [],
			},
			{
				description: "Observe device screen",
				execute: async () => ({ content: [] }),
				lazy: true,
				name: "device-control.observe",
				parameters: { properties: {}, type: "object" },
				requiredPermissions: [],
			},
		],
	} as unknown as PluginHost;
}

describe("McpGoalAdapter", () => {
	test("frames MCP-first prompt without device-control by default and parses GOAL_WAIT(<delay>)", async () => {
		const adapter = new McpGoalAdapter();
		let capturedPrompt = "";
		const outcome = await adapter.executeStep({
			goal: makeGoal(),
			pendingMessages: [],
			async runModelTurn(prompt) {
				capturedPrompt = prompt;
				return { text: "GOAL_WAIT(45s): Waiting for MCP render" };
			},
			signal: new AbortController().signal,
		});
		expect(capturedPrompt).toContain("adapter=mcp");
		expect(capturedPrompt).toContain("device-control tools are disabled by default");
		expect(outcome).toEqual({
			kind: "wait",
			nextRunAfterMs: 45_000,
			reason: "Waiting for MCP render",
		});
	});
});

describe("Goal session auth handler for mcp and pipeline kinds", () => {
	test("mcp Goal eagerly discovers all MCP tools and removes device-control by default", async () => {
		const discovered: Array<{ conversationId: string; names: readonly string[] }> = [];
		const applied: Array<{
			allowDeviceShell: boolean;
			extraRemovedTools?: readonly string[];
		}> = [];
		const turnAuth = {
			registerGoalPrincipal(_id: string, principal: { readonly allowDeviceShell: boolean }) {
				applied.push({ allowDeviceShell: principal.allowDeviceShell });
			},
			async applySessionToolPolicy(
				_id: string,
				policy: { readonly extraRemovedTools?: readonly string[] },
			) {
				applied[applied.length - 1] = {
					...applied[applied.length - 1]!,
					...(policy.extraRemovedTools === undefined
						? {}
						: { extraRemovedTools: policy.extraRemovedTools }),
				};
			},
		} as unknown as TurnAuthTracker;
		const host = {
			async discoverTools(conversationId: string, names: readonly string[]) {
				discovered.push({ conversationId, names });
			},
		} as unknown as TanStackConversationHost;

		const handler = createGoalSessionAuthHandler({
			conversationHost: () => host,
			pluginHost: makeFakePluginHost,
			turnAuth,
		});
		await handler(makeGoal({ adapterKind: "mcp", allowedCapabilities: [] }));

		expect(applied[0]?.allowDeviceShell).toBe(false);
		expect(applied[0]?.extraRemovedTools).toContain("device-control.exec");
		expect(applied[0]?.extraRemovedTools).toContain("device_exec");
		expect(applied[0]?.extraRemovedTools).toContain("device-control.observe");
		expect(applied[0]?.extraRemovedTools).toContain("device_observe");
		expect(discovered).toEqual([
			{
				conversationId: "goal:goal_mcp_test",
				names: ["mcp.synthetic.render", "mcp.synthetic.check"],
			},
		]);
	});

	test("mcp Goal keeps device-control when device.control capability is explicitly granted", async () => {
		const applied: Array<{
			allowDeviceShell: boolean;
			extraRemovedTools?: readonly string[];
		}> = [];
		const turnAuth = {
			registerGoalPrincipal(_id: string, principal: { readonly allowDeviceShell: boolean }) {
				applied.push({ allowDeviceShell: principal.allowDeviceShell });
			},
			async applySessionToolPolicy(
				_id: string,
				policy: { readonly extraRemovedTools?: readonly string[] },
			) {
				applied[applied.length - 1] = {
					...applied[applied.length - 1]!,
					...(policy.extraRemovedTools === undefined
						? {}
						: { extraRemovedTools: policy.extraRemovedTools }),
				};
			},
		} as unknown as TurnAuthTracker;
		const handler = createGoalSessionAuthHandler({
			conversationHost: () => ({ async discoverTools() {} }) as unknown as TanStackConversationHost,
			pluginHost: makeFakePluginHost,
			turnAuth,
		});
		await handler(makeGoal({ adapterKind: "mcp", allowedCapabilities: ["device.control"] }));

		expect(applied[0]?.allowDeviceShell).toBe(true);
		expect(applied[0]?.extraRemovedTools).toBeUndefined();
	});

	test("pipeline Goal strips device-control without eagerly promoting MCP tools into LLM context", async () => {
		let discoverCalls = 0;
		const removed: string[] = [];
		const turnAuth = {
			registerGoalPrincipal() {},
			async applySessionToolPolicy(
				_id: string,
				policy: { readonly extraRemovedTools?: readonly string[] },
			) {
				removed.push(...(policy.extraRemovedTools ?? []));
			},
		} as unknown as TurnAuthTracker;
		const handler = createGoalSessionAuthHandler({
			conversationHost: () =>
				({
					async discoverTools() {
						discoverCalls += 1;
					},
				}) as unknown as TanStackConversationHost,
			pluginHost: makeFakePluginHost,
			turnAuth,
		});
		await handler(makeGoal({ adapterKind: "pipeline", allowedCapabilities: [] }));

		expect(discoverCalls).toBe(0);
		expect(removed).toContain("device-control.exec");
		expect(removed).toContain("device-control.observe");
	});
});
