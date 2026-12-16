import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProcessExecRequest, ProcessExecResult, ProcessExecutor } from "@tsukaima/coding";
import { createRootAuthChain, taintAuthChain, ToolPolicyGate } from "@tsukaima/core";
import { ExecutionTargetError } from "../src/services/execution-target-router.ts";
import { UnifiedAdminService } from "../src/services/unified-admin-tools.ts";
import { UnifiedExecService } from "../src/services/unified-exec-tools.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { force: true, recursive: true });
	}
});

function createFakeExecutor(
	backend: "bwrap" | "direct",
	available: boolean,
	calls: ProcessExecRequest[],
): ProcessExecutor {
	return {
		backend,
		isolated: backend === "bwrap",
		probe: async () =>
			available ? { available: true } : { available: false, reason: "userns blocked" },
		exec: async (request: ProcessExecRequest): Promise<ProcessExecResult> => {
			calls.push(request);
			return {
				exitCode: 0,
				signal: null,
				stdout: `ran ${request.command}`,
				stderr: "",
				truncated: false,
				timedOut: false,
				durationMs: 5,
				backend,
			};
		},
	};
}

describe("UnifiedExecService & UnifiedAdminService principal-bound routing", () => {
	test("routes admin workspace exec/fs to confined host roots and regular user to fail-closed bwrap", async () => {
		const root = await mkdtemp(join(tmpdir(), "tsukaima-unified-exec-"));
		tempDirs.push(root);
		const adminRoot = join(root, "repo");
		const sandboxRoot = join(root, "sandbox");
		const inputsDir = join(sandboxRoot, "inputs");
		await mkdir(adminRoot, { recursive: true });
		await mkdir(inputsDir, { recursive: true });
		await writeFile(join(inputsDir, "data.txt"), "immutable", "utf8");

		const hostCalls: ProcessExecRequest[] = [];
		const bwrapCalls: ProcessExecRequest[] = [];
		const gate = new ToolPolicyGate();
		const service = new UnifiedExecService({
			gate,
			hostExecutor: createFakeExecutor("direct", true, hostCalls),
			bwrapExecutor: createFakeExecutor("bwrap", true, bwrapCalls),
			adminRoots: [adminRoot],
			adminDefaultCwd: adminRoot,
		});

		const adminChain = createRootAuthChain({
			rootConversationId: "conv_admin",
			profileId: "workspace-coding",
			surface: "workspace",
			principal: { kind: "web", id: "admin-1", isAdmin: true, chatKind: "webui" },
			requestedCapabilities: ["workspace.read", "workspace.write", "workspace.exec", "admin.host"],
		});

		const adminExec = await service.exec(
			{ chain: adminChain, sandboxRoot },
			{ command: "git", args: ["status"] },
		);
		expect(adminExec.targetKind).toBe("host_confined");
		expect(hostCalls).toHaveLength(1);
		expect(bwrapCalls).toHaveLength(0);

		const regularChain = createRootAuthChain({
			rootConversationId: "conv_user",
			profileId: "workspace-compute",
			surface: "workspace",
			principal: { kind: "im", id: "qq:999", isAdmin: false, chatKind: "group" },
			requestedCapabilities: ["workspace.read", "workspace.write", "workspace.exec"],
			policyFlags: { workspaceDelegationEnabled: true },
		});

		const userExec = await service.exec(
			{ chain: regularChain, sandboxRoot },
			{ command: "python3", args: ["-c", "print(1)"] },
		);
		expect(userExec.targetKind).toBe("bwrap_sandbox");
		expect(bwrapCalls).toHaveLength(1);
		expect(bwrapCalls[0]?.network).toBe("none");
		expect(bwrapCalls[0]?.readOnlyMounts).toEqual([{ hostPath: inputsDir, mountPath: inputsDir }]);

		// Regular user can read inputs/ and write outside inputs/
		const readIn = await service.fsRead(
			{ chain: regularChain, sandboxRoot },
			{ path: "inputs/data.txt" },
		);
		expect(readIn.content).toBe("immutable");

		await service.fsWrite(
			{ chain: regularChain, sandboxRoot },
			{ path: "out.txt", content: "hello" },
		);
		const readOut = await service.fsRead({ chain: regularChain, sandboxRoot }, { path: "out.txt" });
		expect(readOut.content).toBe("hello");

		// Regular user CANNOT write into read-only inputs/ or escape sandboxRoot
		await expect(
			service.fsWrite(
				{ chain: regularChain, sandboxRoot },
				{ path: "inputs/data.txt", content: "tamper" },
			),
		).rejects.toThrow(ExecutionTargetError);

		await expect(
			service.fsRead({ chain: regularChain, sandboxRoot }, { path: "../repo/secret.txt" }),
		).rejects.toThrow(ExecutionTargetError);
	});

	test("fails closed with sandbox_unavailable when bwrap is unavailable for non-admin (never falls back to host)", async () => {
		const root = await mkdtemp(join(tmpdir(), "tsukaima-bwrap-failclosed-"));
		tempDirs.push(root);
		const hostCalls: ProcessExecRequest[] = [];
		const service = new UnifiedExecService({
			gate: new ToolPolicyGate(),
			hostExecutor: createFakeExecutor("direct", true, hostCalls),
			bwrapExecutor: createFakeExecutor("bwrap", false, []),
			adminRoots: [root],
			adminDefaultCwd: root,
		});

		const regularChain = createRootAuthChain({
			rootConversationId: "conv_user",
			profileId: "workspace-compute",
			surface: "workspace",
			principal: { kind: "im", id: "qq:999", isAdmin: false, chatKind: "private" },
			requestedCapabilities: ["workspace.exec"],
			policyFlags: { workspaceDelegationEnabled: true },
		});

		try {
			await service.exec({ chain: regularChain, sandboxRoot: root }, { command: "ls" });
			expect.unreachable("should have failed closed");
		} catch (error) {
			expect(error).toBeInstanceOf(ExecutionTargetError);
			expect((error as ExecutionTargetError).code).toBe("sandbox_unavailable");
		}
		expect(hostCalls).toHaveLength(0);
	});

	test("UnifiedAdminService allows untainted admin and denies non-admin or tainted principals", async () => {
		const store = new Map<string, unknown>([["model", "gemini-2.5-pro"]]);
		const adminSvc = new UnifiedAdminService({
			gate: new ToolPolicyGate(),
			configPort: {
				get: async (k) => store.get(k),
				set: async (k, v) => {
					store.set(k, v);
				},
				listKeys: async () => [...store.keys()],
			},
			runtimePort: {
				status: async () => ({ state: "ready", uptimeMs: 1234 }),
				requestRestart: async () => ({ scheduled: true, restartId: "rst_1" }),
			},
		});

		const adminChain = createRootAuthChain({
			rootConversationId: "conv_admin",
			profileId: "workspace-coding",
			surface: "workspace",
			principal: { kind: "web", id: "admin-1", isAdmin: true, chatKind: "webui" },
			requestedCapabilities: ["admin.config", "admin.runtime"],
		});

		const cfgRes = await adminSvc.config(adminChain, { action: "get", key: "model" });
		expect(cfgRes).toEqual({ key: "model", value: "gemini-2.5-pro" });
		const rtRes = await adminSvc.runtimeControl(adminChain, { action: "status" });
		expect(rtRes).toEqual({ state: "ready", uptimeMs: 1234 });

		const regularChain = createRootAuthChain({
			rootConversationId: "conv_user",
			profileId: "workspace-compute",
			surface: "workspace",
			principal: { kind: "im", id: "qq:999", isAdmin: false, chatKind: "group" },
			requestedCapabilities: ["workspace.exec"],
		});

		await expect(adminSvc.config(regularChain, { action: "list" })).rejects.toThrow(
			ExecutionTargetError,
		);
		await expect(adminSvc.runtimeControl(regularChain, { action: "status" })).rejects.toThrow(
			ExecutionTargetError,
		);

		const taintedAdmin = taintAuthChain(adminChain, "mixed_steer");
		await expect(adminSvc.config(taintedAdmin, { action: "list" })).rejects.toThrow(
			ExecutionTargetError,
		);
	});
});
