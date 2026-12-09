import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
	auditLog,
	conversations,
	messages,
	memories,
	meta,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { createAdapterBackedModelPort, createOpenAICompatibleAdapter } from "@tsukaima/core";
import type { AuditEntry } from "@tsukaima/sdk";
import { createApp } from "../src/app.ts";
import { createLogger } from "../src/logging.ts";
import { writeRuntimeSettings } from "../src/runtime-settings.ts";
import { DataHygieneService } from "../src/services/data-hygiene.ts";
import {
	authorizeDataHygieneToolCall,
	createDataHygieneToolsExtension,
	createMaintenanceDataHygieneTools,
	DATA_HYGIENE_ADMIN_TOOL_NAMES,
	DATA_HYGIENE_MAINTENANCE_TOOL_NAMES,
} from "../src/services/data-hygiene-tools.ts";
import { MemoryService } from "../src/services/memory-service.ts";
import { computeOmittedSessionTools } from "../src/services/session-tool-policy.ts";
import { signIn } from "./test-auth.ts";

const directories: string[] = [];
const logger = createLogger({ level: "error" });
const nowMs = 1_800_000_000_000;
const TEST_ADMIN = { password: "test-admin-password", username: "admin" };

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

async function setup() {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-data-hygiene-"));
	directories.push(directory);
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	migrateDomainDatabase(database);
	const audits: AuditEntry[] = [];
	const memory = new MemoryService({
		audit: async (entry) => {
			audits.push(entry);
		},
		database: () => database,
		logger,
		now: () => new Date(nowMs),
	});
	return { audits, database, directory, memory };
}

async function seedSession(database: TsukaimaDatabase, id: string): Promise<void> {
	await database.insert(conversations).values({
		durableConversationId: `durable-${id}`,
		id,
		kind: "private",
		title: id,
	});
}

async function waitFor<T>(
	read: () => Promise<T | undefined> | T | undefined,
	timeoutMs = 20_000,
): Promise<T> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutMs) {
		const value = await read();
		if (value !== undefined) return value;
		await Bun.sleep(25);
	}
	throw new Error("Timed out waiting for condition");
}

function workspaceSpy() {
	const runs: {
		dryRun?: boolean | undefined;
		goal?: string;
		requestedBy?: string;
		tags?: readonly string[];
		workspaceKind?: string;
	}[] = [];
	const sent: { sessionId: string; text: string }[] = [];
	return {
		port: {
			create: async (input: {
				goal?: string;
				model?: unknown;
				requestedBy?: string;
				tags?: readonly string[];
				workspaceKind?: string;
			}) => {
				runs.push({
					...(input.tags?.includes("hygiene-dry-run") === true ? { dryRun: true } : {}),
					...(input.goal === undefined ? {} : { goal: input.goal }),
					...(input.requestedBy === undefined ? {} : { requestedBy: input.requestedBy }),
					...(input.tags === undefined ? {} : { tags: input.tags }),
					...(input.workspaceKind === undefined ? {} : { workspaceKind: input.workspaceKind }),
				});
				return {
					chatId: `chat-${runs.length}`,
					sessionId: `session-${runs.length}`,
					taskId: null,
					workspaceKind: "maintenance" as const,
				};
			},
			sendToWorkspace: async (input: { sessionId: string; text: string }) => {
				sent.push({ sessionId: input.sessionId, text: input.text });
				return { deliveryMode: "steer" as const, messageId: "msg-1", sessionId: input.sessionId };
			},
		},
		runs,
		sent,
	};
}

describe("DataHygieneService", () => {
	test("evaluates memory/sticker thresholds and persistence", async () => {
		const { database, memory } = await setup();
		const sticker = {
			listHygieneCandidates: async (limit?: number) =>
				[{ id: "sticker-1", name: "Synthetic sticker", reasons: ["empty_description"] }].slice(
					0,
					limit ?? 1,
				),
			purgeExpiredSendTokens: async () => 2,
			reclassifyMissingSemantics: async () => ({ updated: 0 }),
		};
		const service = new DataHygieneService({
			database: () => database,
			logger,
			memory: () => memory,
			now: () => nowMs,
			sticker: () => sticker,
			workspace: () => workspaceSpy().port,
		});
		await service.start();
		try {
			await seedSession(database, "hygiene-health");
			const pending = await memory.create({
				kind: "fact",
				scope: "global",
				status: "pending",
				summary: "Synthetic stale hygiene health memory",
			});
			await database
				.update(memories)
				.set({ createdAt: "2020-01-01T00:00:00.000Z" })
				.where(eq(memories.id, pending.memory.id));
			await service.updateSettings({ stickerMissingThreshold: 1 });
			const health = await service.checkHealth();
			expect(health.healthy).toBe(false);
			expect(health.reasons).toContain("memory_candidates");
			expect(health.reasons).toContain("sticker_candidates");
			expect(health.metrics.memoryCandidateCount).toBeGreaterThan(0);
			expect(health.metrics.stickerCandidateCount).toBe(1);
			const stored = await database.select().from(meta).where(eq(meta.key, "data-hygiene-runtime"));
			expect(JSON.parse(stored[0]?.value ?? "{}")).toMatchObject({
				lastCheckedAtMs: nowMs,
			});
		} finally {
			service.stop();
		}
	});

	test("reports migration freshness from the applied journal version", async () => {
		const { database, memory } = await setup();
		const service = new DataHygieneService({
			database: () => database,
			logger,
			memory: () => memory,
			now: () => nowMs,
			workspace: () => workspaceSpy().port,
		});
		await service.start();
		try {
			const first = await service.checkHealth();
			expect(first.metrics.migrationCurrent).toBe(true);
			const expectedVersion = first.metrics.migrationVersion;
			expect(expectedVersion).not.toBeNull();
			expect(first.reasons).not.toContain("migration_outdated");

			// Simulate an already-applied database trailing the checked-in journal.
			await database.$client.run(
				"DELETE FROM __drizzle_migrations WHERE created_at = (SELECT MAX(created_at) FROM __drizzle_migrations)",
			);
			const second = await service.checkHealth();
			expect(second.metrics.migrationVersion).not.toBe(expectedVersion);
			expect(second.metrics.migrationCurrent).toBe(false);
			expect(second.reasons).toContain("migration_outdated");
			expect((await service.getState()).runtime.lastMigrationVersion).toBe(
				second.metrics.migrationVersion,
			);
		} finally {
			service.stop();
		}
	});

	test("enforces cooldown and opens the zero-progress circuit breaker", async () => {
		const { database, memory } = await setup();
		const service = new DataHygieneService({
			database: () => database,
			logger,
			memory: () => memory,
			now: () => nowMs,
			workspace: () => workspaceSpy().port,
		});
		await service.start();
		try {
			await service.updateSettings({ cooldownMinutes: 1, dryRunDefault: false });
			await service.recordRunOutcome({ mutatedCount: 0, runId: "run-0" });
			await expect(service.spawnHygieneWorkspace({ force: true, scope: "all" })).rejects.toThrow(
				"cooling down",
			);
			await service.recordRunOutcome({ mutatedCount: 0, runId: "run-1" });
			await service.recordRunOutcome({ mutatedCount: 0, runId: "run-2" });
			await expect(service.spawnHygieneWorkspace({ force: true, scope: "all" })).rejects.toThrow(
				"circuit breaker",
			);
		} finally {
			service.stop();
		}
	});

	test("single-flights spawns and refuses while the last workspace is still running", async () => {
		const { database, memory } = await setup();
		const spy = workspaceSpy();
		let running = new Set<string>();
		let releaseCreate: (() => void) | undefined;
		const createGate = new Promise<void>((resolve) => {
			releaseCreate = resolve;
		});
		const port = {
			create: async (input: Parameters<typeof spy.port.create>[0]) => {
				await createGate;
				const created = await spy.port.create(input);
				running.add(created.sessionId);
				return created;
			},
			sendToWorkspace: spy.port.sendToWorkspace,
		};
		const service = new DataHygieneService({
			database: () => database,
			isWorkspaceRunning: (sessionId) => running.has(sessionId),
			logger,
			memory: () => memory,
			now: () => nowMs,
			workspace: () => port,
		});
		await service.start();
		try {
			const first = service.spawnHygieneWorkspace({ force: true, scope: "runtime" });
			const second = service.spawnHygieneWorkspace({ force: true, scope: "memory" });
			releaseCreate?.();
			const [resultA, resultB] = await Promise.all([first, second]);
			expect(resultA.sessionId).toBe(resultB.sessionId);
			expect(spy.runs).toHaveLength(1);
			await expect(
				service.spawnHygieneWorkspace({ force: true, scope: "sticker" }),
			).rejects.toThrow("still active");
			running = new Set();
			const third = await service.spawnHygieneWorkspace({ force: true, scope: "sticker" });
			expect(third.sessionId).not.toBe(resultA.sessionId);
			expect(spy.runs).toHaveLength(2);
		} finally {
			service.stop();
		}
	});

	test("spawns a maintenance workspace with run tags and deduplicated snapshot", async () => {
		const { audits, database, memory } = await setup();
		const spy = workspaceSpy();
		let snapshots = 0;
		const service = new DataHygieneService({
			audit: async (entry) => {
				audits.push(entry);
			},
			database: () => database,
			logger,
			memory: () => memory,
			now: () => nowMs,
			onBeforeWriteRun: async () => {
				snapshots += 1;
			},
			workspace: () => spy.port,
		});
		await service.start();
		try {
			const result = await service.spawnHygieneWorkspace({
				force: true,
				scope: "memory",
			});
			expect(result.taskId).toBeNull();
			expect(spy.runs[0]?.workspaceKind).toBe("maintenance");
			expect(spy.runs[0]?.tags).toEqual(
				expect.arrayContaining(["hygiene-run:" + result.runId, "hygiene-scope:memory"]),
			);
			expect(spy.runs[0]?.goal).toContain(`hygieneRunId: ${result.runId}`);
			expect(spy.sent[0]?.text).toContain("bounded batches");
			expect(snapshots).toBe(1);
			await service.prepareWriteRun({ runId: result.runId, scope: "memory" });
			expect(snapshots).toBe(1);
			expect(audits.some((entry) => entry.action === "data_hygiene.spawn")).toBe(true);
		} finally {
			service.stop();
		}
	});

	test("dryRun tool calls do not mutate memory while live calls do and audit", async () => {
		const { database, memory } = await setup();
		await seedSession(database, "hygiene-memory");
		const target = await memory.create({
			kind: "fact",
			scope: "global",
			summary: "Synthetic canonical target memory",
		});
		const redundant = await memory.create({
			conversationId: "hygiene-memory",
			dedupeKey: "synthetic-redundant-dedupe",
			kind: "fact",
			scope: "conversation",
			summary: "Synthetic redundant memory",
		});
		const stale = await memory.create({
			kind: "todo",
			scope: "global",
			summary: "Synthetic stale todo",
		});
		const service = new DataHygieneService({
			database: () => database,
			logger,
			memory: () => memory,
			now: () => nowMs,
			workspace: () => workspaceSpy().port,
		});
		let snapshots = 0;
		const tools = createMaintenanceDataHygieneTools({
			memory,
			onBeforeWriteRun: async () => {
				snapshots += 1;
			},
			run: { dryRun: true, runId: "run-dry", scope: "memory" },
			service,
		});
		const merge = tools.find((tool) => tool.name === "hygiene_memory_merge");
		const resolve = tools.find((tool) => tool.name === "hygiene_memory_resolve");
		expect(merge).toBeDefined();
		expect(resolve).toBeDefined();
		await merge!.execute(
			"call-1",
			{ redundantIds: [redundant.memory.id], targetId: target.memory.id },
			undefined,
			undefined,
			{} as never,
		);
		await resolve!.execute("call-2", { id: stale.memory.id }, undefined, undefined, {} as never);
		expect((await memory.get(redundant.memory.id))?.status).toBe("active");
		expect((await memory.get(stale.memory.id))?.status).toBe("active");
		expect(snapshots).toBe(0);
		const liveTools = createMaintenanceDataHygieneTools({
			memory,
			onBeforeWriteRun: async () => {
				snapshots += 1;
			},
			run: { dryRun: false, runId: "run-live", scope: "memory" },
			service,
		});
		await liveTools
			.find((tool) => tool.name === "hygiene_memory_merge")!
			.execute(
				"call-3",
				{ redundantIds: [redundant.memory.id], targetId: target.memory.id },
				undefined,
				undefined,
				{} as never,
			);
		await liveTools
			.find((tool) => tool.name === "hygiene_memory_resolve")!
			.execute("call-4", { id: stale.memory.id }, undefined, undefined, {} as never);
		expect((await memory.get(redundant.memory.id))?.status).toBe("revoked");
		expect((await memory.get(stale.memory.id))?.status).toBe("expired");
		expect(snapshots).toBe(1);
		expect((await memory.get(target.memory.id))?.status).toBe("active");
		const evidence = JSON.parse((await memory.get(redundant.memory.id))?.evidenceJson ?? "{}") as {
			hygieneRunId?: string;
			supersededBy?: string;
		};
		expect(evidence).toMatchObject({
			hygieneRunId: "run-live",
			supersededBy: target.memory.id,
		});
	});

	test("live revoke stores run evidence while dryRun leaves the row active", async () => {
		const { database, memory } = await setup();
		const invalid = await memory.create({
			kind: "fact",
			scope: "global",
			summary: "Synthetic contradictory memory",
		});
		const service = new DataHygieneService({
			database: () => database,
			logger,
			memory: () => memory,
			now: () => nowMs,
			workspace: () => workspaceSpy().port,
		});
		const dryTools = createMaintenanceDataHygieneTools({
			memory,
			run: { dryRun: true, runId: "run-revoke-dry", scope: "memory" },
			service,
		});
		await dryTools
			.find((tool) => tool.name === "hygiene_memory_revoke")!
			.execute(
				"call-1",
				{ id: invalid.memory.id, reason: "Synthetic dry run" },
				undefined,
				undefined,
				{} as never,
			);
		expect((await memory.get(invalid.memory.id))?.status).toBe("active");
		const liveTools = createMaintenanceDataHygieneTools({
			memory,
			run: { dryRun: false, runId: "run-revoke-live", scope: "memory" },
			service,
		});
		await liveTools
			.find((tool) => tool.name === "hygiene_memory_revoke")!
			.execute(
				"call-2",
				{ id: invalid.memory.id, reason: "Synthetic contradiction" },
				undefined,
				undefined,
				{} as never,
			);
		const revoked = await memory.get(invalid.memory.id);
		expect(revoked?.status).toBe("revoked");
		expect(JSON.parse(revoked?.evidenceJson ?? "{}")).toMatchObject({
			hygieneRunId: "run-revoke-live",
			reason: "Synthetic contradiction",
		});
	});

	test("sticker retag respects dryRun, scope, and audits the run id", async () => {
		const { database, memory } = await setup();
		const calls: { dryRun: boolean; limit: number; runId: string }[] = [];
		const audits: AuditEntry[] = [];
		const sticker = {
			auditBatch: async ({ limit }: { limit: number }) => ({
				candidates: [
					{ id: "sticker-1", name: "Synthetic sticker", reasons: ["empty_description"] },
				].slice(0, limit),
			}),
			retagBatch: async (input: { dryRun: boolean; limit: number; runId: string }) => {
				calls.push(input);
				return { skipped: 1, updated: 2 };
			},
		};
		const service = new DataHygieneService({
			database: () => database,
			logger,
			memory: () => memory,
			now: () => nowMs,
			workspace: () => workspaceSpy().port,
		});
		const dry = createMaintenanceDataHygieneTools({
			memory,
			run: { dryRun: true, runId: "run-sticker-dry", scope: "sticker" },
			service,
			sticker,
		});
		await dry
			.find((tool) => tool.name === "hygiene_sticker_retag_batch")!
			.execute("call-1", { limit: 10 }, undefined, undefined, {} as never);
		expect(calls).toEqual([]);
		const live = createMaintenanceDataHygieneTools({
			audit: async (entry) => {
				audits.push(entry);
			},
			memory,
			run: { dryRun: false, runId: "run-sticker-live", scope: "sticker" },
			service,
			sticker,
		});
		await live
			.find((tool) => tool.name === "hygiene_sticker_retag_batch")!
			.execute("call-2", { limit: 10 }, undefined, undefined, {} as never);
		expect(calls).toEqual([{ dryRun: false, limit: 10, runId: "run-sticker-live" }]);
		expect(audits.find((entry) => entry.action === "hygiene.sticker.retag")).toMatchObject({
			payload: { runId: "run-sticker-live", skipped: 1, updated: 2 },
			result: "ok",
		});
		const memoryScope = createMaintenanceDataHygieneTools({
			memory,
			run: { dryRun: false, runId: "run-memory-scope", scope: "memory" },
			service,
			sticker,
		});
		await expect(
			memoryScope
				.find((tool) => tool.name === "hygiene_sticker_retag_batch")!
				.execute("call-3", { limit: 10 }, undefined, undefined, {} as never),
		).rejects.toThrow("not in scope");
		expect(calls).toHaveLength(1);
	});

	test("run_finish records a failed outcome and increments the failure streak", async () => {
		const { database, memory } = await setup();
		const service = new DataHygieneService({
			database: () => database,
			logger,
			memory: () => memory,
			now: () => nowMs,
			workspace: () => workspaceSpy().port,
		});
		const tools = createMaintenanceDataHygieneTools({
			memory,
			run: { dryRun: false, runId: "run-failed", scope: "memory" },
			service,
		});
		await tools
			.find((tool) => tool.name === "hygiene_run_finish")!
			.execute(
				"call-1",
				{ failed: true, mutatedCount: 0, summary: "Synthetic failed run" },
				undefined,
				undefined,
				{} as never,
			);
		expect((await service.getState()).runtime).toMatchObject({
			consecutiveFailures: 1,
			lastCompletedAtMs: nowMs,
			zeroProgressStreak: 0,
		});
		expect((await service.getState()).runtime.cooldownUntilMs).toBeGreaterThan(nowMs);
	});

	test("dry-run finishes do not accrue zero-progress cooldowns", async () => {
		const { database, memory } = await setup();
		const service = new DataHygieneService({
			database: () => database,
			logger,
			memory: () => memory,
			now: () => nowMs,
			workspace: () => workspaceSpy().port,
		});
		for (const [index, runId] of ["run-dry-1", "run-dry-2", "run-dry-3"].entries()) {
			const dryTools = createMaintenanceDataHygieneTools({
				memory,
				run: { dryRun: true, runId, scope: "all" },
				service,
			});
			await dryTools
				.find((tool) => tool.name === "hygiene_run_finish")!
				.execute(
					`dry-${index}`,
					{ failed: false, mutatedCount: 0 },
					undefined,
					undefined,
					{} as never,
				);
		}
		const state = await service.getState();
		expect(state.runtime.zeroProgressStreak).toBe(0);
		expect(state.runtime.cooldownUntilMs).toBeNull();
		expect((await service.getState()).runtime).toMatchObject({
			cooldownUntilMs: null,
			lastCompletedAtMs: nowMs,
			zeroProgressStreak: 0,
		});
	});

	test("runDeterministicPass respects the selected scope", async () => {
		const { database, memory } = await setup();
		const stickerCalls: string[] = [];
		const sticker = {
			listHygieneCandidates: async () => {
				stickerCalls.push("list");
				return [];
			},
			purgeExpiredSendTokens: async () => {
				stickerCalls.push("purge");
				return 3;
			},
			reclassifyMissingSemantics: async () => ({ updated: 0 }),
		};
		const service = new DataHygieneService({
			database: () => database,
			logger,
			memory: () => memory,
			now: () => nowMs,
			sticker: () => sticker,
			workspace: () => workspaceSpy().port,
		});
		await service.start();
		try {
			await memory.create({
				kind: "fact",
				scope: "global",
				status: "pending",
				summary: "Synthetic stale scoped memory",
			});
			await database
				.update(memories)
				.set({ createdAt: "2020-01-01T00:00:00.000Z" })
				.where(eq(memories.status, "pending"));
			const result = await service.runDeterministicPass("runtime");
			expect(result.stickerExpiredSendTokensDeleted).toBe(0);
			expect(result.expiredStaleMemories).toBe(0);
			expect(result.embeddedMemories).toBe(0);
			expect(result.missingStickerSemantics).toBe(0);
			expect(await memory.get((await database.select().from(memories))[0]!.id)).toMatchObject({
				status: "pending",
			});
			expect(stickerCalls).toEqual([]);
			const stickerOnly = await service.runDeterministicPass("sticker");
			expect(stickerOnly.stickerExpiredSendTokensDeleted).toBe(3);
			expect(stickerOnly.expiredStaleMemories).toBe(0);
			expect(stickerCalls).toEqual(["purge", "list"]);
			const memoryOnly = await service.runDeterministicPass("memory");
			expect(memoryOnly.stickerExpiredSendTokensDeleted).toBe(0);
			expect((await memory.get((await database.select().from(memories))[0]!.id))?.status).toBe(
				"expired",
			);
			const all = await service.runDeterministicPass("all");
			expect(all.stickerExpiredSendTokensDeleted).toBe(3);
		} finally {
			service.stop();
		}
	});

	test("runDeterministicPass records an audit entry with the scope and result", async () => {
		const { audits, database, memory } = await setup();
		const service = new DataHygieneService({
			audit: async (entry) => {
				audits.push(entry);
			},
			database: () => database,
			logger,
			memory: () => memory,
			now: () => nowMs,
			workspace: () => workspaceSpy().port,
		});
		await service.start();
		try {
			const result = await service.runDeterministicPass("runtime");
			const audit = audits.find((entry) => entry.action === "data_hygiene.deterministic");
			expect(audit).toMatchObject({
				action: "data_hygiene.deterministic",
				actorKind: "system",
				payload: result,
				result: "ok",
				targetId: "runtime",
				targetKind: "data-hygiene",
			});
		} finally {
			service.stop();
		}
	});

	test("admin authorization fails closed and maintenance workspace isolation is explicit", () => {
		expect(
			authorizeDataHygieneToolCall({
				caller: { chatKind: "private", isAdmin: false, senderPlatformId: "user-1" },
				toolName: "hygiene_spawn",
			}).allowed,
		).toBe(false);
		expect(
			authorizeDataHygieneToolCall({
				caller: { chatKind: "workspace", isAdmin: true, workspaceKind: "maintenance" },
				toolName: "hygiene_spawn",
			}).allowed,
		).toBe(false);
		expect(
			authorizeDataHygieneToolCall({
				caller: { chatKind: "webui" },
				toolName: "hygiene_spawn",
			}).allowed,
		).toBe(true);
		const extension = createDataHygieneToolsExtension({
			logger,
			service: {
				checkHealth: async () => ({ ok: true }),
				getState: async () => ({ ok: true }),
				spawnHygieneWorkspace: async () => {
					throw new Error("unused");
				},
			},
		});
		expect(extension.tools?.map((tool) => tool.name).toSorted()).toEqual(
			[...DATA_HYGIENE_ADMIN_TOOL_NAMES].toSorted(),
		);
		const maintenance = new Set(
			computeOmittedSessionTools({
				agentAccess: true,
				capabilities: ["maintenance"],
				chatSurfaceOmitted: [],
				codingSurfaceOmitted: [],
				kind: "workspace",
				proactiveTools: [],
				workspaceDelegationEnabled: false,
			}),
		);
		for (const name of DATA_HYGIENE_ADMIN_TOOL_NAMES) {
			expect(maintenance.has(name)).toBe(true);
		}
		for (const name of DATA_HYGIENE_MAINTENANCE_TOOL_NAMES) {
			expect(maintenance.has(name)).toBe(false);
		}
		const ordinaryChat = new Set(
			computeOmittedSessionTools({
				agentAccess: true,
				capabilities: [],
				chatSurfaceOmitted: [],
				codingSurfaceOmitted: [],
				kind: "private",
				proactiveTools: [],
				workspaceDelegationEnabled: false,
			}),
		);
		for (const name of DATA_HYGIENE_MAINTENANCE_TOOL_NAMES) {
			expect(ordinaryChat.has(name)).toBe(false);
		}
	});
});

describe("DataHygieneService lifecycle wiring", () => {
	test("admin RPC persists audit rows for settings, status, checks, and spawn", async () => {
		const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-data-hygiene-rpc-"));
		directories.push(directory);
		const { app, lifecycle } = createApp({
			TSUKAIMA_ADMIN_PASSWORD: TEST_ADMIN.password,
			TSUKAIMA_ADMIN_USERNAME: TEST_ADMIN.username,
			TSUKAIMA_DATA_DIR: directory,
			TSUKAIMA_PORT: "7420",
			TSUKAIMA_WEB_ORIGIN: "http://127.0.0.1:7421",
		});
		await lifecycle.start();
		try {
			const cookie = await signIn(app, TEST_ADMIN.username, TEST_ADMIN.password);
			const rpc = async (procedure: string, input?: unknown) => {
				const response = await app.handle(
					new Request(`http://localhost/rpc/${procedure}`, {
						body: JSON.stringify(input === undefined ? {} : { json: input }),
						headers: { cookie, "content-type": "application/json" },
						method: "POST",
					}),
				);
				const payload = (await response.json()) as { json: unknown };
				if (response.status !== 200) {
					throw new Error(`RPC ${procedure} failed: ${response.status} ${JSON.stringify(payload)}`);
				}
				return payload.json;
			};
			const state = (await rpc("admin/hygiene/status")) as {
				runtime: { lastCheckedAtMs: number | null };
				settings: { cooldownMinutes: number };
			};
			expect(state.settings.cooldownMinutes).toBe(60);
			expect(state.runtime.lastCheckedAtMs).toBeNull();
			const deterministic = (await rpc("admin/hygiene/runDeterministic", {
				scope: "runtime",
			})) as {
				embeddedMemories: number;
				expiredStaleMemories: number;
				missingStickerSemantics: number;
				runtimeAuditLogsDeleted: number;
				runtimePluginTasksDeleted: number;
				runtimeScheduleOccurrencesDeleted: number;
				stickerExpiredSendTokensDeleted: number;
			};
			expect(deterministic).toMatchObject({
				embeddedMemories: 0,
				expiredStaleMemories: 0,
				missingStickerSemantics: 0,
				stickerExpiredSendTokensDeleted: 0,
			});
			const updated = (await rpc("admin/hygiene/updateSettings", {
				cooldownMinutes: 90,
				stickerMissingThreshold: 7,
			})) as { settings: { cooldownMinutes: number; stickerMissingThreshold: number } };
			expect(updated.settings).toMatchObject({ cooldownMinutes: 90, stickerMissingThreshold: 7 });
			const health = (await rpc("admin/hygiene/check")) as {
				checkedAtMs: number;
				health?: never;
			};
			expect(health.checkedAtMs).toBeGreaterThan(0);
			const spawned = (await rpc("admin/hygiene/spawn", {
				dryRun: true,
				force: true,
				scope: "memory",
			})) as { dryRun: boolean; runId: string; sessionId: string };
			expect(spawned).toMatchObject({ dryRun: true });
			expect(spawned.runId.startsWith("hygiene-")).toBe(true);
			const database = lifecycle.domainDatabase;
			if (database === undefined) throw new Error("Database not ready");
			const audits = (await database.select().from(auditLog)).map((row) => row.action);
			for (const action of [
				"data_hygiene.deterministic",
				"data_hygiene.settings.update",
				"data_hygiene.spawn",
			]) {
				expect(audits).toContain(action);
			}
			expect(audits.some((action) => action === "admin.rpc")).toBe(true);
			const stateAfter = (await rpc("admin/hygiene/status")) as {
				health: { checkedAtMs: number } | null;
				runtime: { lastSpawnedSessionId: string | null };
			};
			expect(stateAfter.health?.checkedAtMs).toBeGreaterThan(0);
			expect(stateAfter.runtime.lastSpawnedSessionId).toBe(spawned.sessionId);
			await lifecycle.dataHygiene.recordRunOutcome({
				mutatedCount: 0,
				runId: spawned.runId,
				summary: "Synthetic RPC run completed",
			});
			expect((await database.select().from(auditLog)).map((row) => row.action)).toContain(
				"data_hygiene.complete",
			);
		} finally {
			await lifecycle.stop();
		}
	});

	test("a hygiene-tagged maintenance workspace offers hygiene and compression tools only", async () => {
		const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-data-hygiene-native-"));
		directories.push(directory);
		const requests: string[][] = [];
		const model = createAdapterBackedModelPort({
			adapterPort: {
				resolveAdapter: async (input) => ({
					adapter: createOpenAICompatibleAdapter(input.modelId, {
						apiKey: "test-key",
						baseURL: "http://native-hygiene.invalid/v1",
						fetch: (async (_input, init) => {
							const body = JSON.parse(String(init?.body ?? "{}")) as {
								tools?: readonly { readonly function?: { readonly name?: string } }[];
							};
							requests.push((body.tools ?? []).map((tool) => tool.function?.name ?? ""));
							return Response.json({
								choices: [{ finish_reason: "stop", message: { content: "Hygiene complete." } }],
								id: "scripted-native-hygiene",
								model: "scripted-native-hygiene",
								usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
							});
						}) as typeof fetch,
					}),
					modelId: input.modelId,
					providerId: input.providerId,
					supportsReasoning: false,
				}),
			},
			api: "openai-compatible",
			baseUrl: "http://native-hygiene.invalid/v1",
			models: [{ capabilities: ["basic-chat", "tool-use"], id: "scripted-native-hygiene" }],
			providerId: "openai-compatible",
		});
		const { lifecycle } = createApp(
			{
				TSUKAIMA_ADMIN_PASSWORD: TEST_ADMIN.password,
				TSUKAIMA_ADMIN_USERNAME: TEST_ADMIN.username,
				TSUKAIMA_DATA_DIR: directory,
				TSUKAIMA_PORT: "7420",
				TSUKAIMA_WEB_ORIGIN: "http://127.0.0.1:7421",
			},
			{ model: model as never },
		);
		await lifecycle.start();
		try {
			const database = lifecycle.domainDatabase;
			if (database === undefined) throw new Error("Database not ready");
			await writeRuntimeSettings(database, {
				hygieneModel: { modelId: "scripted-native-hygiene", providerId: "openai-compatible" },
				logLevel: "error",
			});
			const workspace = await lifecycle.workspace.create({
				goal: "Synthetic hygiene maintenance run",
				requestedBy: "test-admin",
				tags: ["data-hygiene", "hygiene-run:synthetic-run", "hygiene-scope:memory"],
				workspaceKind: "maintenance",
			});
			const policy = await lifecycle.conversationPolicy.effectivePolicy(workspace.sessionId);
			expect(policy.capabilities).toEqual(["maintenance"]);
			await lifecycle.sessionMessaging.sendAgentMessage({
				messageId: "synthetic-hygiene-native-message",
				sessionId: workspace.sessionId,
				source: "webui",
				text: "Audit hygiene candidates.",
			});
			const answer = await waitFor(async () => {
				const rows = await database
					.select()
					.from(messages)
					.where(eq(messages.conversationId, workspace.sessionId));
				return rows.find(
					(row) => row.direction === "outbound" && row.contentText?.includes("Hygiene complete"),
				);
			});
			expect(answer.contentText).toContain("Hygiene complete");
			const offered = requests[0] ?? [];
			for (const name of [
				...DATA_HYGIENE_MAINTENANCE_TOOL_NAMES,
				"tool_compression_get",
				"tool_compression_list",
				"tool_compression_reset",
				"tool_compression_save",
			]) {
				expect(offered).toContain(name);
			}
			for (const name of [
				"read",
				"bash",
				"edit",
				"write",
				...DATA_HYGIENE_ADMIN_TOOL_NAMES,
				"workspace_spawn",
				"workspace_status",
				"workspace_send",
				"sandbox_spawn",
				"admin_exec",
				"settings_get",
			]) {
				expect(offered).not.toContain(name);
			}
		} finally {
			await lifecycle.stop();
		}
	}, 60_000);
});
