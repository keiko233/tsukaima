import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	auditLog,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
	pluginTasks,
	scheduleOccurrences,
	schedules,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { pruneRuntimeRetention, RuntimeHygieneService } from "../src/services/runtime-hygiene.ts";

const directories: string[] = [];
const DAY_MS = 24 * 60 * 60 * 1_000;
const NOW_MS = Date.parse("2026-12-01T00:00:00.000Z");

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
	);
});

async function setup(): Promise<TsukaimaDatabase> {
	const directory = await mkdtemp(join(tmpdir(), "tsukaima-runtime-hygiene-"));
	directories.push(directory);
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	migrateDomainDatabase(database);
	return database;
}

async function seedSchedule(database: TsukaimaDatabase): Promise<string> {
	await database.insert(conversations).values({
		durableConversationId: "synthetic-hygiene-conversation",
		id: "synthetic-session",
		kind: "private",
		title: "Synthetic hygiene session",
	});
	await database.insert(schedules).values({
		actionKind: "notify",
		catchUp: "skip",
		createdAtMs: NOW_MS - 100 * DAY_MS,
		graceMs: 0,
		id: "synthetic-schedule",
		maxAttempts: 1,
		ownerId: "synthetic-owner",
		ownerKind: "user",
		prompt: "Synthetic reminder",
		recurrenceJson: JSON.stringify({ at: new Date(NOW_MS).toISOString(), kind: "once" }),
		recurrenceKind: "once",
		source: "test",
		targetSessionId: "synthetic-session",
		timeZone: "UTC",
		title: "Synthetic schedule",
		updatedAtMs: NOW_MS - 100 * DAY_MS,
	});
	return "synthetic-schedule";
}

async function seedOccurrence(
	database: TsukaimaDatabase,
	input: {
		readonly id: string;
		readonly scheduleId: string;
		readonly status: "cancelled" | "failed" | "pending" | "skipped" | "succeeded";
		readonly updatedAtMs: number;
	},
): Promise<void> {
	await database.insert(scheduleOccurrences).values({
		availableAtMs: input.updatedAtMs,
		createdAtMs: input.updatedAtMs,
		finishedAtMs: input.status === "pending" ? null : input.updatedAtMs,
		id: input.id,
		occurrenceKey: input.id,
		scheduleId: input.scheduleId,
		scheduleRevision: 1,
		scheduledForMs: input.updatedAtMs,
		snapshotJson: "{}",
		status: input.status,
		triggerKind: "manual",
		updatedAtMs: input.updatedAtMs,
	});
}

describe("runtime hygiene retention", () => {
	test("prunes only terminal plugin tasks, schedule occurrences, and old audit rows", async () => {
		const database = await setup();
		const oldTaskMs = NOW_MS - 20 * DAY_MS;
		const recentTaskMs = NOW_MS - DAY_MS;
		await database.insert(pluginTasks).values([
			{
				createdAtMs: oldTaskMs,
				id: "task-completed-old",
				kind: "synthetic",
				nextRunAtMs: oldTaskMs,
				pluginId: "synthetic-plugin",
				status: "completed",
				updatedAtMs: oldTaskMs,
			},
			{
				createdAtMs: oldTaskMs,
				id: "task-failed-old",
				kind: "synthetic",
				nextRunAtMs: oldTaskMs,
				pluginId: "synthetic-plugin",
				status: "failed",
				updatedAtMs: oldTaskMs,
			},
			{
				createdAtMs: oldTaskMs,
				id: "task-cancelled-old",
				kind: "synthetic",
				nextRunAtMs: oldTaskMs,
				pluginId: "synthetic-plugin",
				status: "cancelled",
				updatedAtMs: oldTaskMs,
			},
			{
				createdAtMs: oldTaskMs,
				id: "task-pending-old",
				kind: "synthetic",
				nextRunAtMs: oldTaskMs,
				pluginId: "synthetic-plugin",
				status: "pending",
				updatedAtMs: oldTaskMs,
			},
			{
				createdAtMs: recentTaskMs,
				id: "task-completed-recent",
				kind: "synthetic",
				nextRunAtMs: recentTaskMs,
				pluginId: "synthetic-plugin",
				status: "completed",
				updatedAtMs: recentTaskMs,
			},
		]);
		await database.$client.run(
			`INSERT INTO plugin_tasks
				(attempts, created_at_ms, id, kind, max_attempts, next_run_at_ms, plugin_id, status, updated_at_ms)
			VALUES (0, ?, 'task-succeeded-old', 'synthetic', 3, ?, 'synthetic-plugin', 'succeeded', ?)`,
			[oldTaskMs, oldTaskMs, oldTaskMs],
		);
		const scheduleId = await seedSchedule(database);
		const oldOccurrenceMs = NOW_MS - 40 * DAY_MS;
		const recentOccurrenceMs = NOW_MS - DAY_MS;
		for (const status of ["succeeded", "failed", "skipped", "cancelled"] as const) {
			await seedOccurrence(database, {
				id: `occurrence-${status}-old`,
				scheduleId,
				status,
				updatedAtMs: oldOccurrenceMs,
			});
		}
		await seedOccurrence(database, {
			id: "occurrence-pending-old",
			scheduleId,
			status: "pending",
			updatedAtMs: oldOccurrenceMs,
		});
		await seedOccurrence(database, {
			id: "occurrence-succeeded-recent",
			scheduleId,
			status: "succeeded",
			updatedAtMs: recentOccurrenceMs,
		});
		await database.insert(auditLog).values([
			{
				action: "synthetic.old",
				actorKind: "system",
				id: "audit-old",
				occurredAt: new Date(NOW_MS - 100 * DAY_MS).toISOString(),
				result: "ok",
				targetKind: "synthetic",
			},
			{
				action: "synthetic.recent",
				actorKind: "system",
				id: "audit-recent",
				occurredAt: new Date(NOW_MS - DAY_MS).toISOString(),
				result: "ok",
				targetKind: "synthetic",
			},
		]);

		expect(await pruneRuntimeRetention(database, { nowMs: NOW_MS })).toEqual({
			auditLogsDeleted: 1,
			pluginTasksDeleted: 4,
			scheduleOccurrencesDeleted: 4,
		});
		const remainingTasks = await database.select().from(pluginTasks);
		expect(remainingTasks.map((task) => task.id).toSorted()).toEqual([
			"task-completed-recent",
			"task-pending-old",
		]);
		const remainingOccurrences = await database.select().from(scheduleOccurrences);
		expect(remainingOccurrences.map((occurrence) => occurrence.id).toSorted()).toEqual([
			"occurrence-pending-old",
			"occurrence-succeeded-recent",
		]);
		const remainingAudit = await database.select().from(auditLog);
		expect(remainingAudit.map((entry) => entry.id)).toEqual(["audit-recent"]);
	});

	test("can disable audit retention while still pruning runtime tables", async () => {
		const database = await setup();
		await database.insert(auditLog).values({
			action: "synthetic.old",
			actorKind: "system",
			id: "audit-kept",
			occurredAt: new Date(NOW_MS - 200 * DAY_MS).toISOString(),
			result: "ok",
			targetKind: "synthetic",
		});
		const service = new RuntimeHygieneService({ database, nowMs: () => NOW_MS });
		expect(await service.prune({ auditRetentionEnabled: false })).toEqual({
			auditLogsDeleted: 0,
			pluginTasksDeleted: 0,
			scheduleOccurrencesDeleted: 0,
		});
		expect((await database.select().from(auditLog)).map((entry) => entry.id)).toEqual([
			"audit-kept",
		]);
	});
});
