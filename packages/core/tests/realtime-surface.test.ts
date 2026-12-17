import { describe, expect, test } from "bun:test";
import {
	SURFACE_TRANSITIONS,
	createRootAuthChain,
	deriveChildAuthChain,
	isValidSurfaceTransition,
	parseAuthChainSnapshot,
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
});
