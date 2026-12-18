import { describe, expect, test } from "bun:test";
import type { AnyTool } from "@tanstack/ai";
import { RESERVED_REALTIME_ONLY_TOOL_NAMES, type TsukaimaToolRegistration } from "@tsukaima/core";
import {
	assembleChatSurfaceTools,
	assembleGoalSurfaceTools,
	assembleMaintenanceSurfaceTools,
	assembleRealtimeSurfaceTools,
	assembleWorkspaceSurfaceTools,
} from "../src/lifecycle/surface-tool-assembler.ts";

function reg(name: string, surface: TsukaimaToolRegistration["surface"]): TsukaimaToolRegistration {
	return {
		name,
		surface,
		tool: { name, description: name } as unknown as AnyTool,
	};
}

describe("surface-tool-assembler", () => {
	const allTools: readonly TsukaimaToolRegistration[] = [
		reg("memory_search", "both"),
		reg("workspace_dispatch", "chat"),
		reg("agent_steer", "chat"),
		reg("goal_create", "chat"),
		reg("exec", "workspace"),
		reg("fs_read", "workspace"),
		reg("config", "workspace"),
		reg("runtime_control", "workspace"),
		reg("mcp_manage", "workspace"),
		reg("parent_steer", "both"),
		reg("goal_checkpoint", "goal"),
		reg("goal_complete", "goal"),
		reg("device_tap", "goal"),
		reg("memory_consolidate", "maintenance"),
		reg("mcp_weather_now", "chat"),
		reg("realtime_device_inspect", "realtime"),
		reg("realtime_device_act", "realtime"),
		reg("realtime_goal_control", "realtime"),
	];

	test("Chat surface gets chat orchestration and inline tools, never workspace/goal/parent_steer", () => {
		const chatNames = assembleChatSurfaceTools(allTools, { isAdmin: true }).map((t) => t.name);
		expect(chatNames).toContain("memory_search");
		expect(chatNames).toContain("workspace_dispatch");
		expect(chatNames).toContain("agent_steer");
		expect(chatNames).toContain("mcp_weather_now");
		expect(chatNames).not.toContain("exec");
		expect(chatNames).not.toContain("fs_read");
		expect(chatNames).not.toContain("parent_steer");
		expect(chatNames).not.toContain("goal_checkpoint");
	});

	test("Workspace surface gets exec/fs/parent_steer; admin sees management tools while non-admin does not", () => {
		const adminWs = assembleWorkspaceSurfaceTools(allTools, { isAdmin: true }).map((t) => t.name);
		expect(adminWs).toContain("exec");
		expect(adminWs).toContain("fs_read");
		expect(adminWs).toContain("parent_steer");
		expect(adminWs).toContain("config");
		expect(adminWs).toContain("runtime_control");
		expect(adminWs).toContain("mcp_manage");
		expect(adminWs).not.toContain("workspace_dispatch");
		expect(adminWs).not.toContain("goal_checkpoint");

		const regularWs = assembleWorkspaceSurfaceTools(allTools, { isAdmin: false }).map(
			(t) => t.name,
		);
		expect(regularWs).toContain("exec");
		expect(regularWs).toContain("fs_read");
		expect(regularWs).toContain("parent_steer");
		expect(regularWs).not.toContain("config");
		expect(regularWs).not.toContain("runtime_control");
		expect(regularWs).not.toContain("mcp_manage");
	});

	test("Goal surface gets goal lifecycle, device tools, and parent_steer, never exec or chat orchestration", () => {
		const goalNames = assembleGoalSurfaceTools(allTools, { isAdmin: true }).map((t) => t.name);
		expect(goalNames).toContain("goal_checkpoint");
		expect(goalNames).toContain("goal_complete");
		expect(goalNames).toContain("device_tap");
		expect(goalNames).toContain("parent_steer");
		expect(goalNames).not.toContain("exec");
		expect(goalNames).not.toContain("workspace_dispatch");
		expect(goalNames).not.toContain("agent_steer");
	});

	test("Maintenance surface gets maintenance tools, never chat orchestration or goal-only tools", () => {
		const maintNames = assembleMaintenanceSurfaceTools(allTools, { isAdmin: true }).map(
			(t) => t.name,
		);
		expect(maintNames).toContain("memory_consolidate");
		expect(maintNames).toContain("memory_search");
		expect(maintNames).not.toContain("workspace_dispatch");
		expect(maintNames).not.toContain("goal_checkpoint");
	});

	test("Realtime surface mounts only the reserved realtime tools and bans both", () => {
		const names = assembleRealtimeSurfaceTools(allTools).map((tool) => tool.name);
		expect(names).toEqual([
			"realtime_device_inspect",
			"realtime_device_act",
			"realtime_goal_control",
		]);

		const bothRegistrations = [...RESERVED_REALTIME_ONLY_TOOL_NAMES].map((name) =>
			reg(name, "both"),
		);
		expect(assembleRealtimeSurfaceTools(bothRegistrations)).toEqual([]);

		const forged = [
			reg("device_exec", "realtime"),
			reg("workspace_dispatch", "realtime"),
			reg("realtime_device_inspect_extra", "realtime"),
		];
		expect(assembleRealtimeSurfaceTools(forged)).toEqual([]);
	});

	test("Realtime-only tools never leak onto Chat, Workspace, Goal, or Maintenance surfaces", () => {
		const assemblers = [
			assembleChatSurfaceTools,
			assembleWorkspaceSurfaceTools,
			assembleGoalSurfaceTools,
			assembleMaintenanceSurfaceTools,
		];
		for (const assemble of assemblers) {
			const names = assemble(allTools, { isAdmin: true }).map((tool) => tool.name);
			for (const realtimeToolName of RESERVED_REALTIME_ONLY_TOOL_NAMES) {
				expect(names).not.toContain(realtimeToolName);
			}
		}
	});
});
