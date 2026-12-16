import { describe, expect, test } from "bun:test";
import {
	createBwrapProcessExecutor,
	createDirectProcessExecutor,
	type ProcessExecutor,
} from "@tsukaima/coding";
import { ToolPolicyGate } from "@tsukaima/core";
import { createLogger } from "../src/logging.ts";
import { buildRootAuthChainFromCaller } from "../src/services/auth-chain-factory.ts";
import { createCodeRunToolRegistration } from "../src/services/code-run-tool.ts";

function testApi(conversationId: string) {
	return {
		callId: "test-call",
		conversationId: conversationId as unknown as number,
		now: () => Date.now(),
		taskId: conversationId as unknown as number,
	};
}

describe("code_run tool isolation and capability enforcement", () => {
	test("fails closed for non-admin IM user when isolated bwrap executor is unavailable (never falls back to DirectExecutor)", async () => {
		const gate = new ToolPolicyGate();
		const unavailableBwrap = createBwrapProcessExecutor({ bwrapPath: "/nonexistent/bwrap" });
		const direct = createDirectProcessExecutor();

		const nonAdminChain = buildRootAuthChainFromCaller({
			rootConversationId: "conv-im",
			surface: "chat",
			caller: { chatKind: "group", isAdmin: false, senderPlatformId: "user-1" },
			policyFlags: { sandboxWorkspaceEnabled: true },
		});

		const reg = createCodeRunToolRegistration({
			gate,
			isolatedExecutor: unavailableBwrap,
			directExecutor: direct,
			allowAdminHostFallback: true,
			logger: createLogger({ level: "error" }),
			resolveAuthChain: async () => nonAdminChain,
		});

		const res = await reg.execute(
			{ runtime: "bash", code: "echo pwned" },
			testApi("conv-im"),
			undefined,
		);
		const body = JSON.parse(res.output[0]!.text!);
		expect(body.ok).toBe(false);
		expect(body.error).toContain("sandbox_unavailable");
	});

	test("denies network=outbound for non-admin users via code.run.network capability", async () => {
		const gate = new ToolPolicyGate();
		const fakeIsolated: ProcessExecutor = {
			backend: "bwrap",
			isolated: true,
			probe: async () => ({ available: true }),
			exec: async () => ({
				exitCode: 0,
				signal: null,
				stdout: "ok",
				stderr: "",
				truncated: false,
				timedOut: false,
				durationMs: 1,
				backend: "bwrap",
			}),
		};

		const nonAdminChain = buildRootAuthChainFromCaller({
			rootConversationId: "conv-net",
			surface: "chat",
			caller: { chatKind: "private", isAdmin: false, senderPlatformId: "user-2" },
			policyFlags: { sandboxWorkspaceEnabled: true },
		});

		const reg = createCodeRunToolRegistration({
			gate,
			isolatedExecutor: fakeIsolated,
			logger: createLogger({ level: "error" }),
			resolveAuthChain: async () => nonAdminChain,
		});

		const deniedNet = await reg.execute(
			{ runtime: "bash", code: "echo hi", network: "outbound" },
			testApi("conv-net"),
			undefined,
		);
		expect(JSON.parse(deniedNet.output[0]!.text!).error).toBe("admin_required");

		const allowedOffline = await reg.execute(
			{ runtime: "bash", code: "echo hi", network: "none" },
			testApi("conv-net"),
			undefined,
		);
		expect(JSON.parse(allowedOffline.output[0]!.text!).ok).toBe(true);
	});

	test("executes real bash snippet when admin host fallback is explicitly opted in", async () => {
		const gate = new ToolPolicyGate();
		const unavailableBwrap = createBwrapProcessExecutor({ bwrapPath: "/nonexistent/bwrap" });
		const direct = createDirectProcessExecutor();

		const adminChain = buildRootAuthChainFromCaller({
			rootConversationId: "conv-admin",
			surface: "chat",
			caller: { chatKind: "webui", isAdmin: true },
			policyFlags: { sandboxWorkspaceEnabled: true },
		});

		const reg = createCodeRunToolRegistration({
			gate,
			isolatedExecutor: unavailableBwrap,
			directExecutor: direct,
			allowAdminHostFallback: true,
			logger: createLogger({ level: "error" }),
			resolveAuthChain: async () => adminChain,
		});

		const res = await reg.execute(
			{ runtime: "bash", code: "printf 'sum=%d' $((2 + 3))" },
			testApi("conv-admin"),
			undefined,
		);
		const body = JSON.parse(res.output[0]!.text!);
		expect(body.ok).toBe(true);
		expect(body.stdout).toBe("sum=5");
		expect(body.backend).toBe("direct");
	});
});
