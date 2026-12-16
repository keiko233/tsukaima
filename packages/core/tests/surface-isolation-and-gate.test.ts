import { describe, expect, test } from "bun:test";
import type { AnyTool } from "@tanstack/ai";
import {
	AuthChainViolationError,
	SubagentBus,
	SurfaceIsolationError,
	ToolPolicyGate,
	assertSurfaceToolIsolation,
	createRootAuthChain,
	deriveChildAuthChain,
	type AgentProfile,
	type TsukaimaToolRegistration,
} from "../src/index.ts";

function fakeTool(name: string): AnyTool {
	return { name, description: name } as unknown as AnyTool;
}

function reg(name: string, surface: TsukaimaToolRegistration["surface"]): TsukaimaToolRegistration {
	return { name, surface, tool: fakeTool(name) };
}

describe("constructive 4-surface isolation & ToolPolicyGate Stage 3", () => {
	test("assertSurfaceToolIsolation rejects cross-surface leakage", () => {
		expect(() => assertSurfaceToolIsolation("chat", [reg("bash", "coding")])).toThrow(
			SurfaceIsolationError,
		);
		expect(() => assertSurfaceToolIsolation("chat", [reg("parent_steer", "both")])).toThrow(
			SurfaceIsolationError,
		);
		expect(() =>
			assertSurfaceToolIsolation("workspace", [reg("workspace_dispatch", "both")]),
		).toThrow(SurfaceIsolationError);
		expect(() => assertSurfaceToolIsolation("workspace", [reg("goal_checkpoint", "both")])).toThrow(
			SurfaceIsolationError,
		);
		expect(() => assertSurfaceToolIsolation("goal", [reg("exec", "both")])).toThrow(
			SurfaceIsolationError,
		);
		expect(() => assertSurfaceToolIsolation("goal", [reg("agent_steer", "both")])).toThrow(
			SurfaceIsolationError,
		);
		expect(() =>
			assertSurfaceToolIsolation("maintenance", [reg("workspace_dispatch", "both")]),
		).toThrow(SurfaceIsolationError);
	});

	test("ToolPolicyGate Stage 3 blocks cross-surface tools and enforces admin.mcp", async () => {
		const gate = new ToolPolicyGate();
		const chatAdmin = createRootAuthChain({
			rootConversationId: "conv_1",
			profileId: "chat",
			surface: "chat",
			principal: { kind: "web", id: "admin-1", isAdmin: true, chatKind: "webui" },
			requestedCapabilities: [
				"chat.reply",
				"workspace.read",
				"workspace.write",
				"workspace.exec",
				"admin.mcp",
			],
		});

		const chatParentSteer = await gate.evaluate({
			chain: chatAdmin,
			toolName: "parent_steer",
			args: {},
			requiredCapabilities: ["chat.reply"],
		});
		expect(chatParentSteer.allowed).toBe(false);
		expect(chatParentSteer.code).toBe("surface_isolated");

		const wsChild = deriveChildAuthChain(chatAdmin, {
			profileId: "workspace-coding",
			surface: "workspace",
			requestedCapabilities: ["workspace.read", "workspace.write", "workspace.exec", "admin.mcp"],
			retainAdmin: true,
		});

		const wsDispatch = await gate.evaluate({
			chain: wsChild,
			toolName: "workspace_dispatch",
			args: {},
			requiredCapabilities: ["workspace.exec"],
		});
		expect(wsDispatch.allowed).toBe(false);
		expect(wsDispatch.code).toBe("surface_isolated");

		const wsMcpManage = await gate.evaluate({
			chain: wsChild,
			toolName: "mcp_manage",
			args: {},
			requiredCapabilities: ["admin.mcp"],
		});
		expect(wsMcpManage.allowed).toBe(true);

		const goalChain = createRootAuthChain({
			rootConversationId: "conv_2",
			profileId: "goal",
			surface: "goal",
			principal: { kind: "goal_owner", id: "admin-1", isAdmin: true, chatKind: "goal" },
			requestedCapabilities: ["device.observe", "device.act"],
		});
		const goalExec = await gate.evaluate({
			chain: goalChain,
			toolName: "exec",
			args: {},
			requiredCapabilities: ["device.act"],
		});
		expect(goalExec.allowed).toBe(false);
		expect(goalExec.code).toBe("surface_isolated");
	});

	test("SubagentBus.steer rejects cross-user steers on admin runs with principal_mismatch_denied", async () => {
		const gate = new ToolPolicyGate();
		let release!: () => void;
		const blocker = new Promise<void>((resolve) => {
			release = resolve;
		});

		const childProfile: AgentProfile = {
			id: "workspace-coding",
			surface: "workspace",
			sessionMode: "ephemeral",
			modelRole: "coding",
			declaredCapabilities: ["workspace.read", "workspace.write", "workspace.exec", "admin.host"],
			middleware: [],
			budget: { maxSteps: 2, maxDurationMs: 10_000, stepTimeoutMs: 5_000 },
			subagentPolicy: {
				maxDepth: 0,
				maxConcurrentChildren: 0,
				allowedProfiles: [],
				defaultContextMode: "standalone",
				notificationMode: "autonomous",
			},
		};
		const parentProfile: AgentProfile = {
			id: "chat",
			surface: "chat",
			sessionMode: "durable",
			modelRole: "chat",
			declaredCapabilities: [
				"chat.reply",
				"subagent.spawn",
				"workspace.read",
				"workspace.write",
				"workspace.exec",
				"admin.host",
			],
			middleware: [],
			budget: { maxSteps: 10, maxDurationMs: 60_000, stepTimeoutMs: 10_000 },
			subagentPolicy: {
				maxDepth: 2,
				maxConcurrentChildren: 4,
				allowedProfiles: ["workspace-coding"],
				defaultContextMode: "lineage-only",
				notificationMode: "interactive",
			},
		};

		const bus = new SubagentBus({
			profiles: new Map([[childProfile.id, childProfile]]),
			toolsForProfile: () => new Map(),
			modelStepForProfile: () => async () => {
				await blocker;
				return { kind: "final", text: "done" };
			},
			gate,
		});

		const adminRoot = createRootAuthChain({
			rootConversationId: "conv_admin",
			agentId: "agent_root_admin",
			profileId: "chat",
			surface: "chat",
			principal: { kind: "im", id: "qq:admin", isAdmin: true, chatKind: "group" },
			requestedCapabilities: [
				"chat.reply",
				"subagent.spawn",
				"workspace.read",
				"workspace.write",
				"workspace.exec",
				"admin.host",
			],
		});

		const spawned = bus.spawn({
			parentChain: adminRoot,
			parentProfile,
			profileId: "workspace-coding",
			task: "work",
			retainAdmin: true,
			requestedCapabilities: ["workspace.read", "workspace.write", "workspace.exec", "admin.host"],
		});

		const otherUserChain = createRootAuthChain({
			rootConversationId: "conv_admin",
			agentId: "agent_root_admin",
			profileId: "chat",
			surface: "chat",
			principal: { kind: "im", id: "qq:other", isAdmin: false, chatKind: "group" },
			requestedCapabilities: ["chat.reply"],
		});

		expect(() => bus.steer(otherUserChain, spawned.runId, "hijack")).toThrow(
			AuthChainViolationError,
		);
		try {
			bus.steer(otherUserChain, spawned.runId, "hijack");
		} catch (error) {
			expect((error as AuthChainViolationError).code).toBe("principal_mismatch_denied");
		}

		// Same admin principal can steer cleanly
		expect(bus.steer(adminRoot, spawned.runId, "keep going")).toBe(true);
		release();
		await bus.awaitRun(spawned.runId);
	});
});
