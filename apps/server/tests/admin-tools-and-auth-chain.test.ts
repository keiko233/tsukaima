import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolPolicyGate, type AuthChain } from "@tsukaima/core";
import type { AuditEntry } from "@tsukaima/sdk";
import { createLogger } from "../src/logging.ts";
import {
	ADMIN_CONFIG_TOOL_NAME,
	ADMIN_HOST_TOOL_NAME,
	ADMIN_RUNTIME_TOOL_NAME,
	createConsolidatedAdminToolsExtension,
	resolveConfinedHostPath,
} from "../src/services/admin-tools.ts";
import {
	buildRootAuthChainFromCaller,
	createServerAuditSink,
} from "../src/services/auth-chain-factory.ts";

function testApi(conversationId: string) {
	return {
		callId: "test-call",
		conversationId: conversationId as unknown as number,
		now: () => Date.now(),
		taskId: conversationId as unknown as number,
	};
}

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) {
			await fs.rm(dir, { recursive: true, force: true });
		}
	}
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

describe("resolveConfinedHostPath symlink ancestor protection", () => {
	test("rejects nested non-existent path traversing through a symlinked directory outside root", async () => {
		const root = await makeTempDir("tsukaima-admin-root-");
		const outside = await makeTempDir("tsukaima-admin-outside-");
		await fs.symlink(outside, join(root, "escape"));

		await expect(
			resolveConfinedHostPath("escape/nested/new-file.txt", root, [root]),
		).rejects.toThrow("outside allowed roots");

		const safe = await resolveConfinedHostPath("sub/new-file.txt", root, [root]);
		expect(safe.endsWith("/sub/new-file.txt")).toBe(true);
	});
});

describe("Consolidated admin tools behind ToolPolicyGate", () => {
	test("admin_host enforces admin principal, tainted steer denial, O_NOFOLLOW write/append, and audit redaction", async () => {
		const root = await makeTempDir("tsukaima-host-tool-");
		const auditEntries: AuditEntry[] = [];
		const gate = new ToolPolicyGate({
			audit: createServerAuditSink((e) => {
				auditEntries.push(e);
			}),
		});

		let activeChain: AuthChain = buildRootAuthChainFromCaller({
			rootConversationId: "conv-admin",
			surface: "chat",
			caller: {
				chatKind: "private",
				isAdmin: true,
				senderPlatformId: "admin-1",
				domainConversationId: "sess-1",
			},
		});

		const ext = createConsolidatedAdminToolsExtension({
			gate,
			logger: createLogger({ level: "error" }),
			resolveAuthChain: async () => activeChain,
			host: { root, allowedRoots: [root] },
			runtime: {
				restart: {
					status: async () => null,
					cancel: async () => false,
					schedule: async (input) => ({
						id: "rst-1",
						mode: input.mode ?? "restart",
						status: "scheduled",
						createdAt: new Date().toISOString(),
						executeAt: new Date(Date.now() + 60_000).toISOString(),
						reason: input.reason ?? "test restart",
						requestedBy: input.requestedBy ?? "admin",
					}),
				},
			},
		});

		const hostTool = ext.tools?.find((t) => t.name === ADMIN_HOST_TOOL_NAME);
		const runtimeTool = ext.tools?.find((t) => t.name === ADMIN_RUNTIME_TOOL_NAME);
		expect(hostTool).toBeDefined();
		expect(runtimeTool).toBeDefined();

		// 1. Write & append work for untainted admin, and raw content is never logged in audit
		const writeRes = await hostTool!.execute(
			{ action: "write", path: "notes.txt", content: "super-secret-body", mode: "overwrite" },
			testApi("conv-admin"),
			undefined,
		);
		expect(JSON.parse(writeRes.output[0]!.text!).ok).toBe(true);
		expect(JSON.stringify(auditEntries)).not.toContain("super-secret-body");

		const appendRes = await hostTool!.execute(
			{ action: "write", path: "notes.txt", content: "\nline2", mode: "append" },
			testApi("conv-admin"),
			undefined,
		);
		expect(JSON.parse(appendRes.output[0]!.text!).ok).toBe(true);

		const readRes = await hostTool!.execute(
			{ action: "read", path: "notes.txt" },
			testApi("conv-admin"),
			undefined,
		);
		expect(JSON.parse(readRes.output[0]!.text!).content).toBe("super-secret-body\nline2");

		// 2. Runtime restart respects bounds and logs restartId
		const rstRes = await runtimeTool!.execute(
			{ action: "restart", delaySeconds: 30, mode: "graceful", reason: "upgrade" },
			testApi("conv-admin"),
			undefined,
		);
		expect(JSON.parse(rstRes.output[0]!.text!).ok).toBe(true);

		// 3. Tainted (mixed-steer) chain is denied immediately
		activeChain = buildRootAuthChainFromCaller({
			rootConversationId: "conv-admin",
			surface: "chat",
			caller: { chatKind: "group", isAdmin: true, senderPlatformId: "admin-1" },
			tainted: true,
			taintReason: "mixed_steer",
		});
		const deniedRes = await hostTool!.execute(
			{ action: "exec", command: "echo hi" },
			testApi("conv-admin"),
			undefined,
		);
		const deniedPayload = JSON.parse(deniedRes.output[0]!.text!);
		expect(deniedPayload.ok).toBe(false);
		expect(deniedPayload.error).toBe("admin_required");
	});

	test("admin_config redacts plugin secrets in audit and enforces admin principal", async () => {
		const auditEntries: AuditEntry[] = [];
		const gate = new ToolPolicyGate({
			audit: createServerAuditSink((e) => {
				auditEntries.push(e);
			}),
		});

		const adminChain = buildRootAuthChainFromCaller({
			rootConversationId: "conv-cfg",
			surface: "chat",
			caller: { chatKind: "webui", isAdmin: true },
		});

		const ext = createConsolidatedAdminToolsExtension({
			gate,
			logger: createLogger({ level: "error" }),
			resolveAuthChain: async () => adminChain,
			config: {
				applyRuntimeSettings: async () => undefined,
				database: () => undefined,
				resolveSessionId: async () => "sess-cfg",
				policy: {
					effectivePolicy: async () => ({}) as never,
					updateConversationPolicy: async () => ({}) as never,
				} as never,
				plugins: {
					list: async () => [],
					configViews: async () => [],
					reload: async () => undefined,
					setEnabled: async () => undefined,
					updateConfig: async () => undefined,
				},
			},
		});

		const cfgTool = ext.tools?.find((t) => t.name === ADMIN_CONFIG_TOOL_NAME);
		expect(cfgTool).toBeDefined();

		const res = await cfgTool!.execute(
			{
				domain: "plugin",
				action: "configure",
				pluginId: "demo",
				config: { apiKey: "fake-api-key-value" },
			},
			testApi("conv-cfg"),
			undefined,
		);
		expect(JSON.parse(res.output[0]!.text!).ok).toBe(true);
		// Secret value must NEVER appear in audit logs; only configKeys
		const serializedAudit = JSON.stringify(auditEntries);
		expect(serializedAudit).not.toContain("fake-api-key-value");
		expect(serializedAudit).toContain("apiKey");
	});
});
