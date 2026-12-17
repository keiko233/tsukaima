import { describe, expect, test } from "bun:test";
import type { AnyTool } from "@tanstack/ai";
import {
	DEFAULT_REALTIME_CAPABILITIES,
	REALTIME_DENIED_CAPABILITIES,
	REALTIME_DENIED_TOOLS,
	RESERVED_REALTIME_ONLY_TOOL_NAMES,
	SURFACE_TRANSITIONS,
	AuthChainViolationError,
	SurfaceIsolationError,
	ToolPolicyGate,
	assertSurfaceToolIsolation,
	createRootAuthChain,
	deriveChildAuthChain,
	filterToolsForSurface,
	isValidSurfaceTransition,
	parseAuthChainSnapshot,
	rehydrateAuthChain,
	serializeAuthChain,
	serializeAuthChainJson,
	type AgentSurface,
	type AuthChain,
	type TsukaimaToolRegistration,
} from "../src/index.ts";

const ALL_AGENT_SURFACES = [
	"chat",
	"coding",
	"workspace",
	"goal",
	"maintenance",
	"sidechat",
	"realtime",
] as const satisfies readonly AgentSurface[];

type MissingAgentSurface = Exclude<AgentSurface, (typeof ALL_AGENT_SURFACES)[number]>;
const exhaustiveSurfaceCoverage: MissingAgentSurface extends never ? true : never = true;

function fakeTool(name: string): AnyTool {
	return { name, description: name } as unknown as AnyTool;
}

function reg(name: string, surface: TsukaimaToolRegistration["surface"]): TsukaimaToolRegistration {
	return { name, surface, tool: fakeTool(name) };
}

describe("realtime agent surface", () => {
	test("allows chat -> realtime and realtime -> goal only", () => {
		expect(isValidSurfaceTransition("chat", "realtime")).toBe(true);
		expect([...SURFACE_TRANSITIONS.realtime]).toEqual(["goal"]);
		for (const target of [
			"chat",
			"coding",
			"workspace",
			"goal",
			"sidechat",
			"maintenance",
			"realtime",
		] as const) {
			expect(isValidSurfaceTransition("realtime", target)).toBe(target === "goal");
		}
		for (const parent of ["workspace", "coding", "goal", "sidechat", "maintenance"] as const) {
			expect(isValidSurfaceTransition(parent, "realtime")).toBe(false);
		}
	});

	test("round-trips realtime lineage snapshots", () => {
		const root = createRootAuthChain({
			rootConversationId: "conv_realtime_1",
			agentId: "agent_realtime_root",
			profileId: "realtime",
			surface: "realtime",
			principal: { kind: "web", id: "operator-1", isAdmin: true, chatKind: "webui" },
			requestedCapabilities: [
				"chat.reply",
				"memory.read",
				"device.observe",
				"device.act",
				"goal.create",
				"goal.control",
			],
		});
		const child = deriveChildAuthChain(root, {
			agentId: "agent_goal_child",
			profileId: "goal",
			surface: "goal",
			requestedCapabilities: ["device.observe", "device.act"],
		});

		const parsed = parseAuthChainSnapshot(serializeAuthChainJson(child));
		expect(parsed?.surface).toBe("goal");
		expect(parsed?.lineage.map((entry) => entry.surface)).toEqual(["realtime", "goal"]);
	});

	test("attaches permanent denied capabilities and tools that callers cannot override", () => {
		const root = createRootAuthChain({
			rootConversationId: "conv_realtime_2",
			profileId: "realtime",
			surface: "realtime",
			principal: { kind: "web", id: "operator-2", isAdmin: true, chatKind: "webui" },
			requestedCapabilities: [
				...DEFAULT_REALTIME_CAPABILITIES,
				"memory.write",
				"device.shell",
				"code.run",
				"code.run.network",
				"workspace.read",
				"workspace.write",
				"workspace.exec",
				"admin.host",
				"admin.config",
				"admin.runtime",
				"admin.mcp",
				"subagent.spawn",
				"plugin.invoke",
			],
			deniedCapabilities: [],
			deniedTools: [],
		});

		for (const capability of REALTIME_DENIED_CAPABILITIES) {
			expect(root.deniedCapabilities.has(capability)).toBe(true);
			expect(root.effectiveCapabilities.has(capability)).toBe(false);
		}
		for (const tool of REALTIME_DENIED_TOOLS) {
			expect(root.deniedTools.has(tool)).toBe(true);
		}
		for (const capability of DEFAULT_REALTIME_CAPABILITIES) {
			expect(root.effectiveCapabilities.has(capability)).toBe(true);
		}
		expect(root.effectiveCapabilities.has("plugin.invoke")).toBe(false);
		expect(root.effectiveCapabilities.has("device.shell")).toBe(false);
	});

	test("derived child chains cannot re-grant permanently denied capabilities or tools", () => {
		const root = createRootAuthChain({
			rootConversationId: "conv_realtime_3",
			profileId: "realtime",
			surface: "realtime",
			principal: { kind: "web", id: "operator-3", isAdmin: true, chatKind: "webui" },
			requestedCapabilities: DEFAULT_REALTIME_CAPABILITIES,
		});

		const goalChild = deriveChildAuthChain(root, {
			profileId: "goal",
			surface: "goal",
			retainAdmin: true,
			requestedCapabilities: [
				...REALTIME_DENIED_CAPABILITIES,
				"device.observe",
				"device.act",
				"goal.create",
			],
		});
		for (const capability of REALTIME_DENIED_CAPABILITIES) {
			expect(goalChild.deniedCapabilities.has(capability)).toBe(true);
			expect(goalChild.effectiveCapabilities.has(capability)).toBe(false);
		}
		for (const tool of REALTIME_DENIED_TOOLS) {
			expect(goalChild.deniedTools.has(tool)).toBe(true);
		}
		expect(goalChild.effectiveCapabilities.has("device.observe")).toBe(true);
		expect(goalChild.effectiveCapabilities.has("device.act")).toBe(true);

		expect(() =>
			deriveChildAuthChain(root, {
				profileId: "workspace",
				surface: "workspace",
				requestedCapabilities: ["workspace.read"],
			}),
		).toThrow(AuthChainViolationError);

		const chatRoot = createRootAuthChain({
			rootConversationId: "conv_chat_1",
			profileId: "chat",
			surface: "chat",
			principal: { kind: "web", id: "operator-4", isAdmin: true, chatKind: "webui" },
			requestedCapabilities: ["chat.reply", "device.shell", "plugin.invoke", "workspace.exec"],
		});
		const realtimeChild = deriveChildAuthChain(chatRoot, {
			profileId: "realtime",
			surface: "realtime",
			retainAdmin: true,
			requestedCapabilities: ["chat.reply", "device.shell", "plugin.invoke", "workspace.exec"],
		});
		expect(realtimeChild.deniedCapabilities.has("device.shell")).toBe(true);
		expect(realtimeChild.deniedCapabilities.has("plugin.invoke")).toBe(true);
		expect(realtimeChild.effectiveCapabilities.has("device.shell")).toBe(false);
		expect(realtimeChild.effectiveCapabilities.has("plugin.invoke")).toBe(false);
		expect(realtimeChild.effectiveCapabilities.has("workspace.exec")).toBe(false);
		expect(realtimeChild.effectiveCapabilities.has("chat.reply")).toBe(true);
		expect(realtimeChild.deniedTools.has("device_exec")).toBe(true);
	});

	test("rehydration restores permanent realtime denials on tampered snapshots", () => {
		const root = createRootAuthChain({
			rootConversationId: "conv_realtime_4",
			profileId: "realtime",
			surface: "realtime",
			principal: { kind: "web", id: "operator-5", isAdmin: true, chatKind: "webui" },
			requestedCapabilities: ["chat.reply"],
		});
		const snapshot = serializeAuthChain(root);
		const tampered = {
			...snapshot,
			deniedCapabilities: [],
			deniedTools: [],
			effectiveCapabilities: [...snapshot.effectiveCapabilities, "device.shell", "plugin.invoke"],
		};

		const rehydrated = rehydrateAuthChain(tampered);
		expect(rehydrated.deniedCapabilities.has("device.shell")).toBe(true);
		expect(rehydrated.deniedCapabilities.has("plugin.invoke")).toBe(true);
		expect(rehydrated.deniedTools.has("device_exec")).toBe(true);
		expect(rehydrated.deniedTools.has("device-control.exec")).toBe(true);
		expect(rehydrated.effectiveCapabilities.has("device.shell")).toBe(false);
		expect(rehydrated.effectiveCapabilities.has("plugin.invoke")).toBe(false);
	});
});

describe("realtime constructive tool allowlist", () => {
	test("defines exactly the three reserved realtime tools", () => {
		expect([...RESERVED_REALTIME_ONLY_TOOL_NAMES].toSorted()).toEqual([
			"realtime_device_act",
			"realtime_device_inspect",
			"realtime_goal_control",
		]);
	});

	test("ToolPolicyGate admits only reserved realtime tools on realtime chains", async () => {
		const gate = new ToolPolicyGate();
		const realtime = createRootAuthChain({
			rootConversationId: "conv_realtime_gate_1",
			profileId: "realtime",
			surface: "realtime",
			principal: { kind: "web", id: "operator-7", isAdmin: true, chatKind: "webui" },
			requestedCapabilities: DEFAULT_REALTIME_CAPABILITIES,
		});
		for (const toolName of RESERVED_REALTIME_ONLY_TOOL_NAMES) {
			const decision = await gate.evaluate({
				chain: realtime,
				toolName,
				args: {},
				requiredCapabilities: [],
			});
			expect(decision.allowed).toBe(true);
		}
	});

	test("ToolPolicyGate denies non-reserved real tools on realtime", async () => {
		const gate = new ToolPolicyGate();
		const realtime = createRootAuthChain({
			rootConversationId: "conv_realtime_gate_2",
			profileId: "realtime",
			surface: "realtime",
			principal: { kind: "web", id: "operator-8", isAdmin: true, chatKind: "webui" },
			requestedCapabilities: DEFAULT_REALTIME_CAPABILITIES,
		});
		const hardDeniedTools = new Set(REALTIME_DENIED_TOOLS);
		const nonReservedTools = [
			"device_exec",
			"device-control.exec",
			"device_act",
			"plugin.invoke",
			"workspace_dispatch",
			"agent_steer",
			"exec",
			"fs_read",
			"fs_write",
			"bash",
			"edit",
			"read",
			"write",
			"goal_checkpoint",
			"parent_steer",
			"mcp_weather_now",
		];
		expect(nonReservedTools.length).toBeGreaterThanOrEqual(10);
		for (const toolName of nonReservedTools) {
			const decision = await gate.evaluate({
				chain: realtime,
				toolName,
				args: {},
				requiredCapabilities: [],
			});
			expect(decision.allowed).toBe(false);
			expect(decision.code).toBe(
				hardDeniedTools.has(toolName) ? "hard_denied" : "surface_isolated",
			);
		}
	});

	test("Stage 3 realtime allowlist denies non-reserved tools even without permanent denials", async () => {
		const gate = new ToolPolicyGate();
		const realtime = createRootAuthChain({
			rootConversationId: "conv_realtime_gate_3",
			profileId: "realtime",
			surface: "realtime",
			principal: { kind: "web", id: "operator-9", isAdmin: true, chatKind: "webui" },
			requestedCapabilities: DEFAULT_REALTIME_CAPABILITIES,
		});
		const withoutPermanentDenials: AuthChain = {
			...realtime,
			deniedCapabilities: new Set(),
			deniedTools: new Set(),
		};
		for (const toolName of ["device_exec", "plugin.invoke", "workspace_dispatch", "exec", "bash"]) {
			const decision = await gate.evaluate({
				chain: withoutPermanentDenials,
				toolName,
				args: {},
				requiredCapabilities: [],
			});
			expect(decision.code).toBe("surface_isolated");
		}
		const canonicalSpoof = await gate.evaluate({
			chain: withoutPermanentDenials,
			toolName: "realtime_device_act",
			canonicalToolName: "workspace_dispatch",
			args: {},
			requiredCapabilities: [],
		});
		expect(canonicalSpoof.code).toBe("surface_isolated");
		const nameSpoof = await gate.evaluate({
			chain: withoutPermanentDenials,
			toolName: "workspace_dispatch",
			canonicalToolName: "realtime_device_act",
			args: {},
			requiredCapabilities: [],
		});
		expect(nameSpoof.code).toBe("surface_isolated");
	});

	test("reserved realtime tools are denied on every non-realtime surface", async () => {
		const gate = new ToolPolicyGate();
		const principal = {
			kind: "web" as const,
			id: "operator-10",
			isAdmin: true,
			chatKind: "webui" as const,
		};
		for (const surface of ALL_AGENT_SURFACES) {
			if (surface === "realtime") continue;
			const chain = createRootAuthChain({
				rootConversationId: `conv_${surface}_gate`,
				profileId: surface,
				surface,
				principal,
				requestedCapabilities: ["chat.reply"],
			});
			for (const toolName of RESERVED_REALTIME_ONLY_TOOL_NAMES) {
				const decision = await gate.evaluate({
					chain,
					toolName,
					args: {},
					requiredCapabilities: [],
				});
				expect(decision.allowed).toBe(false);
				expect(decision.code).toBe("surface_isolated");
				expect(decision.reason).toContain(`"${surface}"`);
			}
		}
	});

	test("assertSurfaceToolIsolation enforces the realtime allowlist and bans both", () => {
		for (const toolName of RESERVED_REALTIME_ONLY_TOOL_NAMES) {
			expect(() =>
				assertSurfaceToolIsolation("realtime", [reg(toolName, "realtime")]),
			).not.toThrow();
			expect(() => assertSurfaceToolIsolation("realtime", [reg(toolName, "both")])).toThrow(
				SurfaceIsolationError,
			);
			for (const surface of ["chat", "coding", "workspace", "goal", "maintenance"] as const) {
				expect(() => assertSurfaceToolIsolation(surface, [reg(toolName, surface)])).toThrow(
					SurfaceIsolationError,
				);
				expect(() => assertSurfaceToolIsolation(surface, [reg(toolName, "both")])).toThrow(
					SurfaceIsolationError,
				);
			}
		}
		expect(() => assertSurfaceToolIsolation("realtime", [reg("device_exec", "realtime")])).toThrow(
			SurfaceIsolationError,
		);
		expect(() =>
			assertSurfaceToolIsolation("realtime", [reg("workspace_dispatch", "realtime")]),
		).toThrow(SurfaceIsolationError);
		expect(() =>
			assertSurfaceToolIsolation("realtime", [reg("realtime_device_inspect", "chat")]),
		).toThrow(SurfaceIsolationError);
		expect(() =>
			assertSurfaceToolIsolation("sidechat", [reg("realtime_device_inspect", "realtime")]),
		).toThrow(SurfaceIsolationError);
	});

	test("filterToolsForSurface excludes realtime-only tools from chat, goal, and workspace", () => {
		const registrations = [...RESERVED_REALTIME_ONLY_TOOL_NAMES].map((name) =>
			reg(name, "realtime"),
		);
		expect(filterToolsForSurface(registrations, "chat")).toEqual([]);
		expect(filterToolsForSurface(registrations, "goal")).toEqual([]);
		expect(filterToolsForSurface(registrations, "workspace")).toEqual([]);
	});

	test("exhaustive AgentSurface coverage guard is complete", () => {
		expect(exhaustiveSurfaceCoverage).toBe(true);
		for (const surface of ALL_AGENT_SURFACES) {
			expect(() => assertSurfaceToolIsolation(surface, [])).not.toThrow();
		}
	});
});
