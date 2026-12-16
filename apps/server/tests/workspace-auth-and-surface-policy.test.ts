import { describe, expect, test } from "bun:test";
import { spawnedWorkspaceId, ToolPolicyGate } from "@tsukaima/core";
import { buildRootAuthChainFromCaller } from "../src/services/auth-chain-factory.ts";
import { computeOmittedSessionTools } from "../src/services/session-tool-policy.ts";
import { authorizeWorkspaceActionWithChain } from "../src/services/workspace-authorization.ts";

describe("Surface policy and workspace AuthChain unification", () => {
	test("omits code_run, agent_*, and consolidated admin_* tools on Goal sessions and policy-disabled IM chats", () => {
		const goalOmitted = new Set(
			computeOmittedSessionTools({
				agentAccess: false,
				capabilities: ["goal"],
				chatSurfaceOmitted: [],
				codingSurfaceOmitted: [],
				kind: "goal",
				proactiveTools: [],
				sandboxWorkspaceEnabled: true,
				workspaceDelegationEnabled: false,
			}),
		);
		expect(goalOmitted.has("code_run")).toBe(true);
		expect(goalOmitted.has("agent_spawn")).toBe(true);
		expect(goalOmitted.has("admin_host")).toBe(true);
		expect(goalOmitted.has("admin_config")).toBe(true);
		expect(goalOmitted.has("admin_runtime")).toBe(true);

		const imNoSandboxOmitted = new Set(
			computeOmittedSessionTools({
				agentAccess: false,
				capabilities: [],
				chatSurfaceOmitted: [],
				codingSurfaceOmitted: [],
				kind: "group",
				proactiveTools: [],
				sandboxWorkspaceEnabled: false,
				workspaceDelegationEnabled: false,
			}),
		);
		expect(imNoSandboxOmitted.has("code_run")).toBe(true);
		expect(imNoSandboxOmitted.has("sandbox_spawn")).toBe(true);
	});

	test("authorizeWorkspaceActionWithChain enforces capability and tainting via ToolPolicyGate", async () => {
		const gate = new ToolPolicyGate();
		const adminCoding = buildRootAuthChainFromCaller({
			rootConversationId: "conv-ws",
			surface: "coding",
			caller: { chatKind: "workspace", isAdmin: true },
		});
		const ok = await authorizeWorkspaceActionWithChain({
			chain: adminCoding,
			gate,
			action: "exec",
			toolName: "workspace_exec",
		});
		expect(ok.allowed).toBe(true);

		const tainted = buildRootAuthChainFromCaller({
			rootConversationId: "conv-ws",
			surface: "coding",
			caller: { chatKind: "workspace", isAdmin: true },
			tainted: true,
			taintReason: "mixed_steer",
		});
		const denied = await authorizeWorkspaceActionWithChain({
			chain: tainted,
			gate,
			action: "exec",
			toolName: "workspace_exec",
		});
		expect(denied.allowed).toBe(false);
	});

	test("RunWatchdog recognizes native agent_spawn run IDs", () => {
		expect(
			spawnedWorkspaceId({
				toolName: "agent_spawn",
				isError: false,
				output: JSON.stringify({ ok: true, run: { runId: "run_abc123" } }),
			}),
		).toBe("run_abc123");
	});
});
