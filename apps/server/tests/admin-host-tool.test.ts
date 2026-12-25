import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { eq } from "drizzle-orm";
import {
	chatObjects,
	conversations,
	messages,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
	workspaceSessions,
} from "@tsukaima/db";
import { ToolPolicyGate, type DurableToolRegistration } from "@tsukaima/core";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../src/logging.ts";
import { buildAdminCommandEnv } from "../src/services/admin-command-env.ts";
import {
	createAdminHostToolRegistration,
	type AdminHostToolOptions,
} from "../src/services/admin-host-tool.ts";
import {
	buildRootAuthChainFromCaller,
	createServerAuditSink,
} from "../src/services/auth-chain-factory.ts";
import { resolveImCallerContext } from "../src/services/im-caller-context.ts";
import type { PluginSettingsStore } from "../src/services/plugin-settings.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(
		temporaryDirectories
			.splice(0)
			.map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

const logger = {
	debug: () => undefined,
	info: () => undefined,
	trace: () => undefined,
	warn: () => undefined,
} as unknown as Logger;

function settingsWithAdmins(adminUsers: readonly string[]): PluginSettingsStore {
	return {
		read: async () => ({ adminUsers: [...adminUsers] }),
	} as unknown as PluginSettingsStore;
}

async function createHarness(): Promise<{
	readonly cleanup: () => Promise<void>;
	readonly database: TsukaimaDatabase;
	readonly directory: string;
	readonly opsRoot: string;
}> {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-admin-host-"));
	temporaryDirectories.push(directory);
	const opsRoot = join(directory, "ops");
	await fs.mkdir(opsRoot);
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	migrateDomainDatabase(database);
	return {
		cleanup: async () => {
			try {
				(database as unknown as { $client?: { close?: () => void } }).$client?.close?.();
			} catch {}
			await fs.rm(directory, { force: true, recursive: true });
		},
		database,
		directory,
		opsRoot,
	};
}

async function seedConversation(
	database: TsukaimaDatabase,
	input: {
		readonly kind: "group" | "private" | "webui" | "workspace";
		readonly messages?: readonly { readonly senderExternalId: string }[];
		readonly platformConversationId?: string;
	},
): Promise<{
	readonly durableConversationId: string;
	readonly platformConversationId: string | undefined;
	readonly sessionId: string;
}> {
	const durableConversationId = `durable-${randomUUID()}`;
	const chatId = randomUUID();
	const sessionId = randomUUID();
	const now = new Date().toISOString();
	const platformConversationId = input.platformConversationId;
	await database.insert(chatObjects).values({
		channelId: "onebot",
		createdAt: now,
		id: chatId,
		kind: input.kind,
		...(platformConversationId === undefined ? {} : { platformConversationId }),
		title: "Synthetic admin host chat",
		updatedAt: now,
	});
	await database.insert(conversations).values({
		channelId: "onebot",
		chatObjectId: chatId,
		createdAt: now,
		durableConversationId,
		id: sessionId,
		isReceiving: 1,
		kind: input.kind,
		...(platformConversationId === undefined ? {} : { platformConversationId }),
		title: "Synthetic admin host chat",
		updatedAt: now,
	});
	if (input.kind === "workspace") {
		await database.insert(workspaceSessions).values({
			baseRef: "HEAD",
			chatObjectId: chatId,
			createdAtMs: Date.now(),
			id: sessionId,
			mode: "maintenance",
			repositoryRoot: process.cwd(),
			updatedAtMs: Date.now(),
			workspaceKind: "coding",
		});
	}
	let occurredAtMs = Date.now() - 60_000;
	for (const message of input.messages ?? []) {
		occurredAtMs += 1_000;
		await database.insert(messages).values({
			chatObjectId: chatId,
			contentText: "synthetic message",
			conversationId: sessionId,
			direction: "inbound",
			id: randomUUID(),
			ingestedAt: new Date(occurredAtMs).toISOString(),
			kind: "onebot-v11",
			occurredAt: new Date(occurredAtMs).toISOString(),
			platformMessageId: `msg-${randomUUID()}`,
			senderDisplayName: "Synthetic speaker",
			senderExternalId: message.senderExternalId,
		});
	}
	return { durableConversationId, platformConversationId, sessionId };
}

function resultText(result: unknown): string {
	const output = (result as { readonly output?: readonly unknown[] }).output;
	for (const part of output ?? []) {
		if (
			typeof part === "object" &&
			part !== null &&
			"text" in part &&
			typeof part.text === "string"
		) {
			return part.text;
		}
	}
	return "";
}

function decodeResult(result: unknown): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(resultText(result));
		return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

async function invokeTool(
	tool: DurableToolRegistration,
	args: Record<string, unknown>,
	durableConversationId: string,
) {
	return await tool.execute(
		args,
		{ conversationId: durableConversationId } as unknown as Parameters<typeof tool.execute>[1],
		undefined as never,
	);
}

function createTool(input: {
	readonly adminUsers: readonly string[];
	readonly database: TsukaimaDatabase;
	readonly opsRoot: string;
	readonly options?: Partial<Omit<AdminHostToolOptions, "gate" | "logger" | "resolveAuthChain">>;
	readonly turnBoundSender: string | null | undefined;
}): { readonly audits: AuditEntry[]; readonly tool: DurableToolRegistration } {
	const audits: AuditEntry[] = [];
	const tool = createAdminHostToolRegistration({
		allowedRoots: [input.opsRoot],
		...input.options,
		gate: new ToolPolicyGate({
			audit: createServerAuditSink((entry) => {
				audits.push(entry);
			}),
		}),
		logger,
		resolveAuthChain: async (durableConversationId) =>
			buildRootAuthChainFromCaller({
				caller: await resolveImCallerContext({
					conversationId: durableConversationId,
					database: input.database,
					...(input.turnBoundSender === undefined
						? {}
						: { overrides: { turnBoundSender: input.turnBoundSender } }),
					settings: settingsWithAdmins(input.adminUsers),
				}),
				rootConversationId: durableConversationId,
				surface: "chat",
			}),
	});
	return { audits, tool };
}

describe("admin caller resolution", () => {
	test("webui and workspace resolve as admin while IM and synthetic kinds fail closed", async () => {
		const harness = await createHarness();
		try {
			for (const kind of ["webui", "workspace"] as const) {
				const session = await seedConversation(harness.database, { kind });
				const caller = await resolveImCallerContext({
					conversationId: session.durableConversationId,
					database: harness.database,
					settings: settingsWithAdmins([]),
				});
				expect(caller.chatKind).toBe(kind);
				expect(caller.isAdmin).toBe(true);
				expect(caller.role).toBe("admin");
			}
			const sandbox = await seedConversation(harness.database, { kind: "workspace" });
			await harness.database
				.update(workspaceSessions)
				.set({ workspaceKind: "sandbox" })
				.where(eq(workspaceSessions.id, sandbox.sessionId));
			const sandboxCaller = await resolveImCallerContext({
				conversationId: sandbox.durableConversationId,
				database: harness.database,
				settings: settingsWithAdmins([]),
			});
			expect(sandboxCaller.chatKind).toBe("workspace");
			expect(sandboxCaller.isAdmin).toBe(false);
			expect(sandboxCaller.role).toBeUndefined();
			const webui = await seedConversation(harness.database, { kind: "webui" });
			const explicitlyDenied = await resolveImCallerContext({
				conversationId: webui.durableConversationId,
				database: harness.database,
				overrides: { isAdmin: false },
				settings: settingsWithAdmins([]),
			});
			expect(explicitlyDenied.isAdmin).toBe(false);
			expect(explicitlyDenied.role).toBeUndefined();

			const privateChat = await seedConversation(harness.database, {
				kind: "private",
				messages: [{ senderExternalId: "10003" }],
				platformConversationId: "10003",
			});
			const nonAdminIm = await resolveImCallerContext({
				conversationId: privateChat.durableConversationId,
				database: harness.database,
				overrides: { turnBoundSender: "10003" },
				settings: settingsWithAdmins(["10002"]),
			});
			expect(nonAdminIm.chatKind).toBe("private");
			expect(nonAdminIm.isAdmin).toBeUndefined();
			expect(nonAdminIm.role).toBeUndefined();

			for (const chatKind of ["task", "plugin", "unknown"] as const) {
				const caller = await resolveImCallerContext({
					conversationId: "synthetic:unknown",
					database: undefined,
					overrides: { chatKind, turnBoundSender: "10002" },
					settings: settingsWithAdmins(["10002"]),
				});
				expect(caller.isAdmin).toBeUndefined();
				expect(caller.role).toBeUndefined();
			}
		} finally {
			await harness.cleanup();
		}
	});
});

describe("admin_host authorization", () => {
	test("a non-admin private chat is denied and audited", async () => {
		const harness = await createHarness();
		try {
			const session = await seedConversation(harness.database, {
				kind: "private",
				messages: [{ senderExternalId: "10003" }],
				platformConversationId: "10003",
			});
			const { audits, tool } = createTool({
				adminUsers: ["10002"],
				database: harness.database,
				opsRoot: harness.opsRoot,
				turnBoundSender: "10003",
			});
			const result = await invokeTool(
				tool,
				{ action: "exec", command: "echo synthetic-denied" },
				session.durableConversationId,
			);
			expect(result.isError).toBe(true);
			expect(resultText(result)).toContain("admin_required");
			expect(audits.at(-1)).toMatchObject({
				action: "admin-host.denied",
				actorId: "10003",
				payload: expect.objectContaining({ code: "admin_required" }),
				result: "denied",
				targetKind: "tool",
			});
		} finally {
			await harness.cleanup();
		}
	});

	test("non-admin group turn is denied even when an admin spoke earlier", async () => {
		const harness = await createHarness();
		try {
			const session = await seedConversation(harness.database, {
				kind: "group",
				messages: [{ senderExternalId: "10002" }],
				platformConversationId: "20001",
			});
			// The ambient message would authorize an admin, but the turn-bound sender is the
			// non-admin group member who actually triggered this turn.
			const ambient = await resolveImCallerContext({
				conversationId: session.durableConversationId,
				database: harness.database,
				settings: settingsWithAdmins(["10002"]),
			});
			expect(ambient.isAdmin).toBe(true);
			const turnCaller = await resolveImCallerContext({
				conversationId: session.durableConversationId,
				database: harness.database,
				overrides: { turnBoundSender: "10003" },
				settings: settingsWithAdmins(["10002"]),
			});
			expect(turnCaller.senderPlatformId).toBe("10003");
			expect(turnCaller.isAdmin).toBeUndefined();

			const { audits, tool } = createTool({
				adminUsers: ["10002"],
				database: harness.database,
				opsRoot: harness.opsRoot,
				turnBoundSender: "10003",
			});
			const result = await invokeTool(
				tool,
				{ action: "write", content: "synthetic", path: "denied.txt" },
				session.durableConversationId,
			);
			expect(result.isError).toBe(true);
			expect(resultText(result)).toContain("admin_required");
			expect(audits.at(-1)).toMatchObject({
				action: "admin-host.denied",
				actorId: "10003",
				payload: expect.objectContaining({ code: "admin_required" }),
				result: "denied",
			});
			await expect(fs.stat(join(harness.opsRoot, "denied.txt"))).rejects.toThrow();
		} finally {
			await harness.cleanup();
		}
	});

	test("a proactive background turn with no turn-bound sender fails closed", async () => {
		const harness = await createHarness();
		try {
			const session = await seedConversation(harness.database, {
				kind: "group",
				messages: [{ senderExternalId: "10002" }],
				platformConversationId: "20001",
			});
			const caller = await resolveImCallerContext({
				conversationId: session.durableConversationId,
				database: harness.database,
				overrides: { turnBoundSender: null },
				settings: settingsWithAdmins(["10002"]),
			});
			expect(caller.senderPlatformId).toBeUndefined();
			expect(caller.isAdmin).toBeUndefined();

			const { audits, tool } = createTool({
				adminUsers: ["10002"],
				database: harness.database,
				opsRoot: harness.opsRoot,
				turnBoundSender: null,
			});
			const result = await invokeTool(
				tool,
				{ action: "exec", command: "echo background-denied" },
				session.durableConversationId,
			);
			expect(result.isError).toBe(true);
			expect(resultText(result)).toContain("admin_required");
			expect(audits.at(-1)).toMatchObject({
				action: "admin-host.denied",
				payload: expect.objectContaining({ code: "admin_required" }),
				result: "denied",
			});
		} finally {
			await harness.cleanup();
		}
	});

	test("an admin IM turn is allowed and audited with the trusted caller identity", async () => {
		const harness = await createHarness();
		try {
			const session = await seedConversation(harness.database, {
				kind: "group",
				messages: [{ senderExternalId: "10002" }],
				platformConversationId: "20001",
			});
			const { audits, tool } = createTool({
				adminUsers: ["10002"],
				database: harness.database,
				opsRoot: harness.opsRoot,
				turnBoundSender: "10002",
			});
			const result = await invokeTool(
				tool,
				{ action: "exec", command: "printf synthetic-admin-output" },
				session.durableConversationId,
			);
			expect(result.isError).toBeUndefined();
			expect(decodeResult(result)).toMatchObject({
				exitCode: 0,
				stdout: "synthetic-admin-output",
				timedOut: false,
			});
			expect(audits.at(-1)).toMatchObject({
				action: "admin-host.ok",
				actorId: "10002",
				actorKind: "agent",
				payload: expect.objectContaining({
					chatKind: "group",
					channelId: "onebot",
					conversationId: session.durableConversationId,
					originSessionId: session.sessionId,
				}),
				result: "ok",
				targetKind: "tool",
			});
		} finally {
			await harness.cleanup();
		}
	});

	test("a WebUI conversation is allowed without an IM admin identity", async () => {
		const harness = await createHarness();
		try {
			const session = await seedConversation(harness.database, { kind: "webui" });
			const { audits, tool } = createTool({
				adminUsers: [],
				database: harness.database,
				opsRoot: harness.opsRoot,
				turnBoundSender: undefined,
			});
			const write = await invokeTool(
				tool,
				{ action: "write", content: "webui-content", path: "webui.txt" },
				session.durableConversationId,
			);
			expect(write.isError).toBeUndefined();
			const read = await invokeTool(
				tool,
				{ action: "read", path: "webui.txt" },
				session.durableConversationId,
			);
			expect(decodeResult(read)).toMatchObject({
				content: "webui-content",
				truncated: false,
			});
			expect(audits.filter((entry) => entry.action === "admin-host.ok")).toHaveLength(2);
		} finally {
			await harness.cleanup();
		}
	});
});

describe("admin command environment", () => {
	test("curates locale, home, and PATH without copying host secrets", () => {
		const env = buildAdminCommandEnv({
			HOME: "/home/synthetic",
			LANG: "C.UTF-8",
			PATH: ["/usr/bin", "/usr/local/bin", "/home/synthetic/.local/bin", "/bin"].join(delimiter),
			SYNTHETIC_SECRET_VALUE: "do-not-copy",
		});
		expect(env).toEqual({
			HOME: "/home/synthetic",
			LANG: "C.UTF-8",
			PATH: ["/usr/local/bin", "/home/synthetic/.local/bin", "/usr/bin", "/bin"].join(delimiter),
			TZ: "UTC",
		});
		const withoutHome = buildAdminCommandEnv({ PATH: "/usr/bin:/bin" });
		expect(withoutHome).toEqual({
			LANG: "C.UTF-8",
			PATH: ["/usr/local/bin", "/usr/bin", "/bin"].join(delimiter),
			TZ: "UTC",
		});
		expect(withoutHome.HOME).toBeUndefined();

		const withDataDir = buildAdminCommandEnv(
			{
				HOME: "/home/synthetic",
				PATH: "/usr/bin:/bin",
				TSUKAIMA_DATA_DIR: "/synthetic/data",
			},
			undefined,
		);
		expect(withDataDir).toEqual({
			HOME: "/home/synthetic",
			LANG: "C.UTF-8",
			PATH: [
				join("/synthetic/data", "mcp", "bin"),
				"/usr/local/bin",
				join("/home/synthetic", ".local/bin"),
				"/usr/bin",
				"/bin",
			].join(delimiter),
			TSUKAIMA_DATA_DIR: "/synthetic/data",
			TZ: "UTC",
			UV_TOOL_BIN_DIR: join("/synthetic/data", "mcp", "bin"),
			UV_TOOL_DIR: join("/synthetic/data", "mcp", "uv-tools"),
		});
	});

	test("exec inherits the curated PATH and HOME but no unrelated server env", async () => {
		const harness = await createHarness();
		const marker = "TSUKAIMA_SYNTHETIC_ADMIN_ENV_SECRET";
		const previous = process.env[marker];
		process.env[marker] = "synthetic-secret-value";
		try {
			const session = await seedConversation(harness.database, { kind: "webui" });
			const { tool } = createTool({
				adminUsers: [],
				database: harness.database,
				opsRoot: harness.opsRoot,
				turnBoundSender: undefined,
			});
			const result = await invokeTool(
				tool,
				{ action: "exec", command: "env" },
				session.durableConversationId,
			);
			const output = String(decodeResult(result).stdout ?? "");
			expect(output).toContain("/usr/local/bin");
			if (process.env.HOME !== undefined) {
				expect(output).toContain(`HOME=${process.env.HOME}`);
			}
			expect(output).not.toContain(marker);
			expect(output).not.toContain("synthetic-secret-value");
		} finally {
			if (previous === undefined) delete process.env[marker];
			else process.env[marker] = previous;
			await harness.cleanup();
		}
	});
});

describe("admin_host execution safety", () => {
	test("commands are killed after the configured timeout", async () => {
		const harness = await createHarness();
		try {
			const session = await seedConversation(harness.database, { kind: "webui" });
			const { tool } = createTool({
				adminUsers: [],
				database: harness.database,
				opsRoot: harness.opsRoot,
				options: { commandTimeoutMs: 40, maxCommandTimeoutMs: 40 },
				turnBoundSender: undefined,
			});
			const startedAt = performance.now();
			const result = await invokeTool(
				tool,
				{ action: "exec", command: "sleep 2" },
				session.durableConversationId,
			);
			const elapsedMs = performance.now() - startedAt;
			expect(decodeResult(result)).toMatchObject({
				ok: false,
				timedOut: true,
			});
			expect(elapsedMs).toBeLessThan(1_500);
		} finally {
			await harness.cleanup();
		}
	});

	test("stdout is truncated at the configured byte cap", async () => {
		const harness = await createHarness();
		try {
			const session = await seedConversation(harness.database, { kind: "webui" });
			const { tool } = createTool({
				adminUsers: [],
				database: harness.database,
				opsRoot: harness.opsRoot,
				options: { maxOutputBytes: 16 },
				turnBoundSender: undefined,
			});
			const result = await invokeTool(
				tool,
				{
					action: "exec",
					command: "printf 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'",
				},
				session.durableConversationId,
			);
			const decoded = decodeResult(result);
			expect(decoded.stdoutTruncated).toBe(true);
			expect(String(decoded.stdout).length).toBeLessThanOrEqual(16);
		} finally {
			await harness.cleanup();
		}
	});

	test("file read, write, list, and path allowlist behave safely", async () => {
		const harness = await createHarness();
		try {
			const session = await seedConversation(harness.database, { kind: "webui" });
			const { audits, tool } = createTool({
				adminUsers: [],
				database: harness.database,
				opsRoot: harness.opsRoot,
				options: { maxFileBytes: 64 },
				turnBoundSender: undefined,
			});
			const secret = "SYNTHETIC_SECRET_VALUE";
			const write = await invokeTool(
				tool,
				{ action: "write", content: secret, path: "notes/secret.txt" },
				session.durableConversationId,
			);
			expect(write.isError).toBeUndefined();
			expect(decodeResult(write)).toMatchObject({
				bytesWritten: secret.length,
				path: join(harness.opsRoot, "notes", "secret.txt"),
			});
			const read = await invokeTool(
				tool,
				{ action: "read", path: "notes/secret.txt" },
				session.durableConversationId,
			);
			expect(decodeResult(read)).toMatchObject({
				content: secret,
				truncated: false,
			});

			const oversized = "B".repeat(100);
			await fs.writeFile(join(harness.opsRoot, "large.txt"), oversized, "utf8");
			const truncatedRead = await invokeTool(
				tool,
				{ action: "read", path: "large.txt" },
				session.durableConversationId,
			);
			const truncated = decodeResult(truncatedRead);
			expect(truncated.truncated).toBe(true);
			expect(String(truncated.content)).toHaveLength(64);

			const list = await invokeTool(
				tool,
				{ action: "list", path: "." },
				session.durableConversationId,
			);
			const entries = (decodeResult(list).entries ?? []) as readonly {
				readonly name: string;
			}[];
			expect(entries.map((entry) => entry.name)).toEqual(
				expect.arrayContaining(["large.txt", "notes"]),
			);

			const escape = await invokeTool(
				tool,
				{ action: "read", path: "../outside.txt" },
				session.durableConversationId,
			);
			expect(resultText(escape)).toContain("outside allowed roots");

			const writeTooLarge = await invokeTool(
				tool,
				{ action: "write", content: oversized, path: "too-large.txt" },
				session.durableConversationId,
			);
			expect(writeTooLarge.isError).toBe(true);
			expect(resultText(writeTooLarge)).toContain("maxFileBytes (64)");

			expect(JSON.stringify(audits)).not.toContain(secret);
			expect(JSON.stringify(audits)).not.toContain(oversized);
		} finally {
			await harness.cleanup();
		}
	});

	test("defaults relative paths and omitted cwd to explicit root instead of repository root", async () => {
		const harness = await createHarness();
		try {
			const repoRoot = join(harness.directory, "repo");
			const dataRoot = join(harness.directory, "data");
			await fs.mkdir(repoRoot);
			await fs.mkdir(dataRoot);
			const session = await seedConversation(harness.database, { kind: "webui" });
			const { tool } = createTool({
				adminUsers: [],
				database: harness.database,
				opsRoot: harness.opsRoot,
				// `root` is deliberately not the first allowed root.
				options: { allowedRoots: [repoRoot, dataRoot], dataDir: dataRoot, root: dataRoot },
				turnBoundSender: undefined,
			});

			const execResult = await invokeTool(
				tool,
				{ action: "exec", command: "pwd; echo $TSUKAIMA_DATA_DIR" },
				session.durableConversationId,
			);
			const realDataRoot = await fs.realpath(dataRoot);
			expect(decodeResult(execResult)).toMatchObject({
				cwd: realDataRoot,
				exitCode: 0,
			});
			expect(decodeResult(execResult).stdout).toBe(`${realDataRoot}\n${dataRoot}\n`);

			const writeResult = await invokeTool(
				tool,
				{ action: "write", content: "data-only", path: "mcp/bin/marker.txt" },
				session.durableConversationId,
			);
			expect(decodeResult(writeResult)).toMatchObject({
				path: join(realDataRoot, "mcp", "bin", "marker.txt"),
			});
			expect(await fs.readdir(repoRoot)).toEqual([]);
		} finally {
			await harness.cleanup();
		}
	});

	test("secrets in audited commands are redacted", async () => {
		const harness = await createHarness();
		try {
			const session = await seedConversation(harness.database, { kind: "webui" });
			const { audits, tool } = createTool({
				adminUsers: [],
				database: harness.database,
				opsRoot: harness.opsRoot,
				turnBoundSender: undefined,
			});
			const command =
				": password=synthetic-a token: 'synthetic b' sk-syntheticvalue Bearer synthetic-c";
			await invokeTool(tool, { action: "exec", command }, session.durableConversationId);
			const audited = JSON.stringify(audits);
			expect(audited).toContain("password=[REDACTED]");
			expect(audited).not.toMatch(/synthetic-a|synthetic b|syntheticvalue|synthetic-c/u);
		} finally {
			await harness.cleanup();
		}
	});
});
