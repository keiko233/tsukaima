import { and, inArray, lt, lte, sql } from "drizzle-orm";
import { auditLog, pluginTasks, scheduleOccurrences, type TsukaimaDatabase } from "@tsukaima/db";

const DAY_MS = 24 * 60 * 60 * 1_000;

export const DEFAULT_PLUGIN_TASK_RETENTION_MS = 14 * DAY_MS;
export const DEFAULT_SCHEDULE_OCCURRENCE_RETENTION_MS = 30 * DAY_MS;
export const DEFAULT_AUDIT_RETENTION_MS = 90 * DAY_MS;

export interface RuntimeRetentionOptions {
	readonly auditRetentionEnabled?: boolean | undefined;
	readonly auditRetentionMs?: number | undefined;
	readonly nowMs?: number | undefined;
	readonly pluginTaskRetentionMs?: number | undefined;
	readonly scheduleOccurrenceRetentionMs?: number | undefined;
}

export interface RuntimeRetentionResult {
	readonly auditLogsDeleted: number;
	readonly pluginTasksDeleted: number;
	readonly scheduleOccurrencesDeleted: number;
}

/**
 * Delete terminal runtime history that can never run again. Active/pending rows are untouched.
 * Audit retention is opt-out via `auditRetentionEnabled: false` because some deployments retain
 * the audit trail longer than the runtime tables.
 */
export async function pruneRuntimeRetention(
	database: TsukaimaDatabase,
	options: RuntimeRetentionOptions = {},
): Promise<RuntimeRetentionResult> {
	const nowMs = options.nowMs ?? Date.now();
	const pluginTaskCutoff =
		nowMs - Math.max(0, options.pluginTaskRetentionMs ?? DEFAULT_PLUGIN_TASK_RETENTION_MS);
	const scheduleOccurrenceCutoff =
		nowMs -
		Math.max(0, options.scheduleOccurrenceRetentionMs ?? DEFAULT_SCHEDULE_OCCURRENCE_RETENTION_MS);
	const deletedPluginTasks = await database
		.delete(pluginTasks)
		.where(
			and(
				// `completed` is the current terminal status; `succeeded` keeps older/manual rows prunable.
				sql`${pluginTasks.status} IN ('completed', 'succeeded', 'failed', 'cancelled')`,
				lte(pluginTasks.updatedAtMs, pluginTaskCutoff),
			),
		)
		.returning({ id: pluginTasks.id });
	const deletedScheduleOccurrences = await database
		.delete(scheduleOccurrences)
		.where(
			and(
				inArray(scheduleOccurrences.status, ["succeeded", "failed", "skipped", "cancelled"]),
				sql`COALESCE(${scheduleOccurrences.finishedAtMs}, ${scheduleOccurrences.updatedAtMs}) <= ${scheduleOccurrenceCutoff}`,
			),
		)
		.returning({ id: scheduleOccurrences.id });
	let auditLogsDeleted = 0;
	if (options.auditRetentionEnabled ?? true) {
		const auditCutoff = new Date(
			nowMs - Math.max(0, options.auditRetentionMs ?? DEFAULT_AUDIT_RETENTION_MS),
		).toISOString();
		const deletedAuditLogs = await database
			.delete(auditLog)
			.where(lt(auditLog.occurredAt, auditCutoff))
			.returning({ id: auditLog.id });
		auditLogsDeleted = deletedAuditLogs.length;
	}
	return {
		auditLogsDeleted,
		pluginTasksDeleted: deletedPluginTasks.length,
		scheduleOccurrencesDeleted: deletedScheduleOccurrences.length,
	};
}

export interface RuntimeHygieneServiceOptions {
	readonly database: TsukaimaDatabase | (() => TsukaimaDatabase | undefined);
	readonly nowMs?: () => number;
}

/** Thin lifecycle-friendly wrapper around {@link pruneRuntimeRetention}. */
export class RuntimeHygieneService {
	readonly #database: () => TsukaimaDatabase | undefined;
	readonly #nowMs: () => number;

	constructor(options: RuntimeHygieneServiceOptions) {
		this.#database =
			typeof options.database === "function"
				? options.database
				: () => options.database as TsukaimaDatabase;
		this.#nowMs = options.nowMs ?? Date.now;
	}

	async prune(
		options: Omit<RuntimeRetentionOptions, "nowMs"> = {},
	): Promise<RuntimeRetentionResult> {
		const database = this.#database();
		if (database === undefined) throw new Error("Domain database is not ready");
		return await pruneRuntimeRetention(database, { ...options, nowMs: this.#nowMs() });
	}
}
