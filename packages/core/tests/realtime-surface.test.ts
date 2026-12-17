import { describe, expect, test } from "bun:test";
import {
	DEFAULT_REALTIME_CAPABILITIES,
	REALTIME_DENIED_CAPABILITIES,
	REALTIME_DENIED_TOOLS,
	SURFACE_TRANSITIONS,
	AuthChainViolationError,
	createRootAuthChain,
	deriveChildAuthChain,
	isValidSurfaceTransition,
	parseAuthChainSnapshot,
	rehydrateAuthChain,
	serializeAuthChain,
	serializeAuthChainJson,
} from "../src/index.ts";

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
