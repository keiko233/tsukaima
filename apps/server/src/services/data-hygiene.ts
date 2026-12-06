import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
	dataHygieneRecordOutcomeInputSchema,
	dataHygieneSettingsPatchSchema,
	dataHygieneSettingsSchema,
	type DataHygieneDeterministicPassResult,
	type DataHygieneHealth,
	type DataHygieneMetrics,
	type DataHygieneRecordOutcomeInput,
	type DataHygieneRuntimeState,
	type DataHygieneScope,
	type DataHygieneSettings,
	type DataHygieneSettingsPatch,
	type DataHygieneSpawnInput,
	type DataHygieneSpawnOutput,
	type DataHygieneState,
} from "@tsukaima/contracts";
import { meta, type TsukaimaDatabase } from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import type { MemoryService } from "./memory-service.ts";
import { pruneRuntimeRetention } from "./runtime-hygiene.ts";
import type { WorkspaceService } from "./workspace.ts";

const SETTINGS_META_KEY = "data-hygiene-settings";
const RUNTIME_META_KEY = "data-hygiene-runtime";
const MAX_BACKOFF_MULTIPLIER = 16;
const ZERO_PROGRESS_BREAKER = 3;
const FAILURE_BREAKER = 5;

export interface DataHygieneStickerPort {
	readonly listHygieneCandidates: (limit?: number) => Promise<
		readonly {
			readonly id: string;
			readonly name: string;
			readonly reasons: readonly string[];
		}[]
	>;
	readonly purgeExpiredSendTokens: (nowMs?: number) => Promise<number>;
	readonly reclassifyMissingSemantics: (options?: {
		readonly dryRun?: boolean;
		readonly limit?: number;
		readonly runId?: string;
	}) => Promise<{ readonly skipped?: number; readonly updated: number }>;
}

export interface DataHygieneServiceOptions {
	readonly audit?: (entry: AuditEntry) => Promise<void> | void;
	readonly database: () => TsukaimaDatabase | undefined;
	readonly isWorkspaceRunning?: (sessionId: string) => boolean;
	readonly logger: Logger;
	readonly memory: () => Pick<
		MemoryService,
		| "embeddingStatus"
		| "embedPending"
		| "expireStalePendingAndTodos"
		| "get"
		| "hygieneAuditCandidates"
		| "isConsolidating"
		| "mergeForHygiene"
		| "resolveForHygiene"
		| "revokeForHygiene"
	>;
	readonly now?: () => number;
	readonly onBeforeWriteRun?: (input: {
		readonly runId: string;
		readonly scope: DataHygieneScope;
	}) => Promise<boolean | void> | boolean | void;
	readonly sticker?: () => DataHygieneStickerPort | undefined;
	readonly tickIntervalMs?: number;
	readonly workspace: () => Pick<WorkspaceService, "create" | "sendToWorkspace"> | undefined;
}

type RuntimeMetaState = DataHygieneRuntimeState;
type DataHygieneSpawnRequest = NonNullable<DataHygieneSpawnInput>;
type DataHygieneRunPreparation = {
	readonly preparedRuns: Set<string>;
	readonly inFlight: Map<string, Promise<void>>;
};

function defaultRuntimeMeta(): RuntimeMetaState {
	return {
		cooldownUntilMs: null,
		consecutiveFailures: 0,
		lastCheckedAtMs: null,
		lastCompletedAtMs: null,
		lastMigrationVersion: null,
		lastSpawnedAtMs: null,
		lastSpawnedSessionId: null,
		scheduleNextRunAtMs: null,
		zeroProgressStreak: 0,
	};
}

function parseJsonObject<T>(raw: string | undefined): T | undefined {
	if (raw === undefined) return undefined;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return undefined;
	}
}

function isoOrNull(ms: number | null): string | null {
	return ms === null ? null : new Date(ms).toISOString();
}

function cooldownMs(settings: DataHygieneSettings, failures: number, zeroProgress: number): number {
	const base = settings.cooldownMinutes * 60_000;
	const exponent = Math.min(MAX_BACKOFF_MULTIPLIER, Math.max(0, failures, zeroProgress));
	return base * 2 ** exponent;
}

function latestMigrationJournalVersion(): string | null {
	const candidates = [
		new URL("../../../../packages/db/drizzle/meta/_journal.json", import.meta.url).pathname,
		join(process.cwd(), "packages/db/drizzle/meta/_journal.json"),
	];
	for (const path of candidates) {
		if (!existsSync(path)) continue;
		try {
			const journal = JSON.parse(readFileSync(path, "utf8")) as {
				readonly entries?: readonly { readonly tag?: unknown; readonly when?: unknown }[];
			};
			const entries = journal.entries;
			if (!Array.isArray(entries) || entries.length === 0) return null;
			const last = entries[entries.length - 1];
			return typeof last?.when === "number" ? String(last.when) : null;
		} catch {
			return null;
		}
	}
	return null;
}

/**
 * Owns durable data-hygiene settings/health, deterministic cleanup passes, and isolated
 * maintenance workspace spawning. All privileged mutations go through the domain services.
 */
export class DataHygieneService {
	readonly #options: DataHygieneServiceOptions;
	readonly #logger: Logger;
	readonly #now: () => number;
	#settings: DataHygieneSettings = dataHygieneSettingsSchema.parse({});
	#runtimeMeta: RuntimeMetaState = defaultRuntimeMeta();
	#health: DataHygieneHealth | null = null;
	#spawnInFlight: Promise<DataHygieneSpawnOutput> | undefined;
	readonly #runPreparation: DataHygieneRunPreparation = {
		inFlight: new Map(),
		preparedRuns: new Set(),
	};
	#tickTimer: ReturnType<typeof setInterval> | undefined;
	#started = false;

	constructor(options: DataHygieneServiceOptions) {
		this.#options = options;
		this.#logger = options.logger.child("tsukaima::server::data-hygiene");
		this.#now = options.now ?? Date.now;
	}

	#db(): TsukaimaDatabase {
		const database = this.#options.database();
		if (database === undefined) throw new Error("Domain database is not ready");
		return database;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		await this.#loadFromDatabase();
		const tickMs = Math.max(1_000, this.#options.tickIntervalMs ?? 30_000);
		this.#tickTimer = setInterval(() => {
			void this.runDueSchedule().catch((error: unknown) => {
				this.#logger.warn("data hygiene schedule tick failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			});
		}, tickMs);
		this.#tickTimer.unref?.();
	}

	stop(): void {
		this.#started = false;
		if (this.#tickTimer !== undefined) {
			clearInterval(this.#tickTimer);
			this.#tickTimer = undefined;
		}
	}

	async getState(): Promise<DataHygieneState> {
		await this.#loadFromDatabase();
		return {
			health: this.#health,
			runtime: { ...this.#runtimeMeta },
			settings: { ...this.#settings },
		};
	}

	async updateSettings(patch: DataHygieneSettingsPatch): Promise<DataHygieneState> {
		await this.#loadFromDatabase();
		const validated = dataHygieneSettingsPatchSchema.parse(patch);
		const previous = this.#settings;
		this.#settings = dataHygieneSettingsSchema.parse({
			...this.#settings,
			...(validated.model === undefined
				? {}
				: { model: validated.model === null ? undefined : validated.model }),
			...(validated.cooldownMinutes === undefined
				? {}
				: { cooldownMinutes: validated.cooldownMinutes }),
			...(validated.dryRunDefault === undefined ? {} : { dryRunDefault: validated.dryRunDefault }),
			...(validated.enabled === undefined ? {} : { enabled: validated.enabled }),
			...(validated.maxItemsPerRun === undefined
				? {}
				: { maxItemsPerRun: validated.maxItemsPerRun }),
			...(validated.memoryStaleThreshold === undefined
				? {}
				: { memoryStaleThreshold: validated.memoryStaleThreshold }),
			...(validated.preRunSnapshotEnabled === undefined
				? {}
				: { preRunSnapshotEnabled: validated.preRunSnapshotEnabled }),
			...(validated.scheduleEnabled === undefined
				? {}
				: { scheduleEnabled: validated.scheduleEnabled }),
			...(validated.scheduleIntervalMinutes === undefined
				? {}
				: { scheduleIntervalMinutes: validated.scheduleIntervalMinutes }),
			...(validated.stickerMissingThreshold === undefined
				? {}
				: { stickerMissingThreshold: validated.stickerMissingThreshold }),
		});
		if (!this.#settings.scheduleEnabled) {
			this.#runtimeMeta.scheduleNextRunAtMs = null;
		} else if (
			this.#runtimeMeta.scheduleNextRunAtMs === null ||
			previous.scheduleIntervalMinutes !== this.#settings.scheduleIntervalMinutes ||
			!previous.scheduleEnabled
		) {
			this.#runtimeMeta.scheduleNextRunAtMs =
				this.#now() + this.#settings.scheduleIntervalMinutes * 60_000;
		}
		await Promise.all([this.#persistSettings(), this.#persistRuntimeMeta()]);
		await this.#audit("data_hygiene.settings.update", "ok", "data-hygiene", {
			settings: this.#settings,
		});
		return await this.getState();
	}

	/**
	 * Evaluate thresholds and persist the runtime health snapshot. A failing dependencies read
	 * marks the check unhealthy instead of throwing away the persisted state. Migration freshness
	 * compares the applied migration against the checked-in journal directly, so a database that
	 * trails the schema cannot be reported current by a later check.
	 */
	async checkHealth(): Promise<DataHygieneHealth> {
		await this.#loadFromDatabase();
		const now = this.#now();
		let metrics: DataHygieneMetrics;
		try {
			metrics = await this.#collectMetrics();
		} catch (error) {
			this.#logger.warn("data hygiene health check failed", {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
		const reasons: string[] = [];
		if (
			this.#settings.enabled &&
			metrics.memoryCandidateCount >= this.#thresholdMemoryCandidates()
		) {
			reasons.push("memory_candidates");
		}
		if (
			this.#settings.enabled &&
			metrics.stickerCandidateCount >= this.#settings.stickerMissingThreshold
		) {
			reasons.push("sticker_candidates");
		}
		if (this.#settings.enabled && metrics.embeddingPendingRows > 0) {
			reasons.push("embedding_backlog");
		}
		if (!metrics.migrationCurrent) reasons.push("migration_outdated");
		const health: DataHygieneHealth = {
			checkedAtMs: now,
			healthy: reasons.length === 0,
			metrics,
			reasons,
			thresholds: {
				memoryCandidates: this.#thresholdMemoryCandidates(),
				migrationCurrent: metrics.migrationCurrent,
				stickerCandidates: this.#settings.stickerMissingThreshold,
			},
		};
		this.#health = health;
		this.#runtimeMeta.lastCheckedAtMs = now;
		this.#runtimeMeta.lastMigrationVersion = metrics.migrationVersion;
		await this.#persistRuntimeMeta();
		return health;
	}

	/** Tier 1/2 cleanups that are safe to run without a model or workspace agent. */
	async runDeterministicPass(
		scope: DataHygieneScope = "all",
	): Promise<DataHygieneDeterministicPassResult> {
		await this.#loadFromDatabase();
		const memory = this.#options.memory();
		const sticker = this.#options.sticker?.();
		const max = this.#settings.maxItemsPerRun;
		const memoryScope = scope === "all" || scope === "memory";
		const stickerScope = scope === "all" || scope === "sticker";
		const runtimeScope = scope === "all" || scope === "runtime";
		const expiredStaleMemories = memoryScope
			? await memory.expireStalePendingAndTodos({
					limit: max,
					pendingMaxAgeMs: this.#settings.memoryStaleThreshold * 24 * 60 * 60_000,
					todoMaxAgeMs: this.#settings.memoryStaleThreshold * 24 * 60 * 60_000,
				})
			: 0;
		const embedding = memoryScope ? await memory.embedPending(max) : { embedded: 0 };
		const runtime = runtimeScope
			? await pruneRuntimeRetention(this.#db(), {
					nowMs: this.#now(),
				})
			: { auditLogsDeleted: 0, pluginTasksDeleted: 0, scheduleOccurrencesDeleted: 0 };
		let stickerExpiredSendTokensDeleted = 0;
		let missingStickerSemantics = 0;
		if (stickerScope && sticker !== undefined) {
			stickerExpiredSendTokensDeleted = await sticker.purgeExpiredSendTokens(this.#now());
			missingStickerSemantics = (await sticker.listHygieneCandidates(max)).length;
		}
		const result: DataHygieneDeterministicPassResult = {
			embeddedMemories: embedding.embedded,
			expiredStaleMemories,
			missingStickerSemantics,
			runtimeAuditLogsDeleted: runtime.auditLogsDeleted,
			runtimePluginTasksDeleted: runtime.pluginTasksDeleted,
			runtimeScheduleOccurrencesDeleted: runtime.scheduleOccurrencesDeleted,
			stickerExpiredSendTokensDeleted,
		};
		await this.#audit("data_hygiene.deterministic", "ok", scope, result);
		return result;
	}

	/** Scheduled entry point. A failed check/spawn must not reject the lifecycle timer. */
	async runDueSchedule(): Promise<boolean> {
		await this.#loadFromDatabase();
		if (!this.#settings.enabled || !this.#settings.scheduleEnabled) return false;
		const now = this.#now();
		if (this.#runtimeMeta.scheduleNextRunAtMs === null) {
			this.#runtimeMeta.scheduleNextRunAtMs = now + this.#settings.scheduleIntervalMinutes * 60_000;
			await this.#persistRuntimeMeta();
			return false;
		}
		if (now < this.#runtimeMeta.scheduleNextRunAtMs) return false;
		this.#runtimeMeta.scheduleNextRunAtMs = now + this.#settings.scheduleIntervalMinutes * 60_000;
		await this.#persistRuntimeMeta();
		try {
			await this.checkHealth();
			if (this.#health?.healthy === false) {
				await this.spawnHygieneWorkspace(
					{ scope: "all" },
					{ requestedBy: "schedule:data-hygiene" },
				);
			}
		} catch (error) {
			this.#logger.warn("scheduled data hygiene run skipped or failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return true;
	}

	async spawnHygieneWorkspace(
		input: DataHygieneSpawnRequest = { scope: "all" },
		options: { readonly requestedBy?: string } = {},
	): Promise<DataHygieneSpawnOutput> {
		if (this.#spawnInFlight !== undefined) {
			return this.#spawnInFlight;
		}
		const run = this.#spawnInner(input, options).finally(() => {
			if (this.#spawnInFlight === run) this.#spawnInFlight = undefined;
		});
		this.#spawnInFlight = run;
		return await run;
	}

	async recordRunOutcome(input: DataHygieneRecordOutcomeInput): Promise<DataHygieneState> {
		await this.#loadFromDatabase();
		const validated = dataHygieneRecordOutcomeInputSchema.parse(input);
		const failed = validated.failed === true;
		const dryRun = validated.dryRun === true;
		const mutatedCount = validated.mutatedCount ?? 0;
		const now = this.#now();
		this.#runtimeMeta.lastCompletedAtMs = now;
		if (failed) {
			this.#runtimeMeta.consecutiveFailures += 1;
		} else if (dryRun) {
			// A dry run never mutates, so its expected zero count is not evidence of no progress.
			this.#runtimeMeta.consecutiveFailures = 0;
		} else {
			this.#runtimeMeta.consecutiveFailures = 0;
			this.#runtimeMeta.zeroProgressStreak =
				mutatedCount > 0 ? 0 : this.#runtimeMeta.zeroProgressStreak + 1;
		}
		this.#runtimeMeta.cooldownUntilMs =
			dryRun && !failed
				? null
				: now +
					cooldownMs(
						this.#settings,
						this.#runtimeMeta.consecutiveFailures,
						this.#runtimeMeta.zeroProgressStreak,
					);
		await this.#persistRuntimeMeta();
		await this.#audit("data_hygiene.complete", failed ? "failed" : "ok", "data-hygiene", {
			dryRun,
			mutatedCount,
			runId: validated.runId,
			summary: validated.summary ?? null,
		});
		return await this.getState();
	}

	/**
	 * Run the optional pre-write hook once per run. Spawn calls this before the workspace is
	 * created; maintenance tools call it before their first actual mutation. Both paths share
	 * the same ledger so a spawn-time snapshot cannot be repeated by the first tool call.
	 */
	async prepareWriteRun(input: {
		readonly runId: string;
		readonly scope: DataHygieneScope;
	}): Promise<void> {
		if (this.#runPreparation.preparedRuns.has(input.runId)) return;
		const existing = this.#runPreparation.inFlight.get(input.runId);
		if (existing !== undefined) {
			await existing;
			return;
		}
		const task = (async () => {
			const snapshotOk = await this.#options.onBeforeWriteRun?.(input);
			if (snapshotOk === false) {
				throw new Error("Pre-run snapshot failed; refusing to mutate data");
			}
			this.#runPreparation.preparedRuns.add(input.runId);
			this.#runPreparation.inFlight.delete(input.runId);
		})().catch((error: unknown) => {
			this.#runPreparation.inFlight.delete(input.runId);
			throw error;
		});
		this.#runPreparation.inFlight.set(input.runId, task);
		await task;
	}

	async #spawnInner(
		input: DataHygieneSpawnRequest,
		options: { readonly requestedBy?: string },
	): Promise<DataHygieneSpawnOutput> {
		const spawnInput = input;
		await this.#loadFromDatabase();
		if (!this.#settings.enabled) throw new Error("Data hygiene is disabled");
		const workspace = this.#options.workspace();
		const now = this.#now();
		const previousSessionId = this.#runtimeMeta.lastSpawnedSessionId;
		if (
			previousSessionId !== null &&
			this.#options.isWorkspaceRunning?.(previousSessionId) === true
		)
			throw new Error("The previous data hygiene workspace is still active");
		if (
			this.#runtimeMeta.consecutiveFailures >= FAILURE_BREAKER ||
			this.#runtimeMeta.zeroProgressStreak >= ZERO_PROGRESS_BREAKER
		) {
			throw new Error("Data hygiene circuit breaker is open after repeated failures");
		}
		if (this.#runtimeMeta.cooldownUntilMs !== null && now < this.#runtimeMeta.cooldownUntilMs) {
			throw new Error(
				`Data hygiene is cooling down until ${isoOrNull(this.#runtimeMeta.cooldownUntilMs)}`,
			);
		}
		if (workspace === undefined) throw new Error("Workspace service is not ready");
		const scope = spawnInput.scope ?? "all";
		const force = spawnInput.force === true;
		const health = await this.checkHealth();
		if (!force && health.healthy) {
			throw new Error("Data hygiene is healthy; pass force to spawn a run");
		}
		const dryRun = spawnInput.dryRun ?? this.#settings.dryRunDefault;
		const runId = `hygiene-${randomUUID()}`;
		if (!dryRun && this.#settings.preRunSnapshotEnabled) {
			await this.prepareWriteRun({ runId, scope });
		}
		const goal = this.#buildGoal({ dryRun, input: spawnInput, runId, scope });
		const model =
			this.#settings.model?.modelId !== undefined
				? {
						modelId: this.#settings.model.modelId,
						...(this.#settings.model.providerId === undefined
							? {}
							: { providerId: this.#settings.model.providerId }),
					}
				: this.#settings.model?.providerId === undefined
					? undefined
					: { providerId: this.#settings.model.providerId };
		const created = await workspace.create(
			{
				goal,
				requestedBy: options.requestedBy ?? "webui-admin",
				tags: [
					"data-hygiene",
					`hygiene-run:${runId}`,
					`hygiene-scope:${scope}`,
					...(dryRun ? ["hygiene-dry-run"] : []),
				],
				...(model === undefined ? {} : { model }),
				workspaceKind: "maintenance",
			},
			{ start: true },
		);
		try {
			await workspace.sendToWorkspace({
				deliveryMode: "steer",
				sessionId: created.sessionId,
				text: goal,
			});
		} catch (error) {
			await this.#audit("data_hygiene.spawn", "failed", created.sessionId, {
				dryRun,
				error: error instanceof Error ? error.message : String(error),
				runId,
				scope,
			});
			throw error;
		}
		this.#runtimeMeta.lastSpawnedAtMs = now;
		this.#runtimeMeta.lastSpawnedSessionId = created.sessionId;
		await this.#persistRuntimeMeta();
		await this.#audit("data_hygiene.spawn", "ok", created.sessionId, {
			dryRun,
			runId,
			scope,
		});
		return {
			chatId: created.chatId,
			dryRun,
			runId,
			scope,
			sessionId: created.sessionId,
			taskId: created.taskId,
		};
	}

	#buildGoal(input: {
		readonly dryRun: boolean;
		readonly input: DataHygieneSpawnRequest;
		readonly runId: string;
		readonly scope: DataHygieneScope;
	}): string {
		const { dryRun, input: spawnInput, runId, scope } = input;
		const scopeLine =
			scope === "all"
				? "memory, sticker metadata, and runtime retention"
				: scope === "memory"
					? "memory"
					: scope === "sticker"
						? "sticker metadata"
						: "runtime retention";
		return [
			`Run data hygiene for ${scopeLine}.`,
			"",
			`hygieneRunId: ${runId}`,
			`dryRun: ${dryRun ? "true" : "false"}`,
			"",
			"This is an isolated maintenance workspace. Do not edit repository files and do not run shell commands.",
			"Use only the hygiene_* tools.",
			...(dryRun
				? ["Dry run: inspect candidates and report proposed changes without mutating data."]
				: ["Apply safe mutations in bounded batches, then call hygiene_run_finish."]),
			"",
			"Workflow:",
			"1. Audit only the requested scope with the matching hygiene_*_audit_batch tool.",
			"2. For memory, merge only true duplicates into the strongest target, resolve stale/completed todos, and revoke invalid or contradictory rows.",
			"3. For stickers, retag missing semantics with the smallest useful batch.",
			"4. Finish with hygiene_run_finish and report the actual mutatedCount and a concise summary.",
			...(spawnInput.instructions === undefined || spawnInput.instructions.trim().length === 0
				? []
				: ["", `Operator instructions: ${spawnInput.instructions.trim()}`]),
		].join("\n");
	}

	#thresholdMemoryCandidates(): number {
		return 1;
	}

	async #collectMetrics(): Promise<DataHygieneMetrics> {
		const memory = this.#options.memory();
		const sticker = this.#options.sticker?.();
		const candidates = await memory.hygieneAuditCandidates({
			limit: this.#settings.maxItemsPerRun,
			pendingMaxAgeMs: this.#settings.memoryStaleThreshold * 24 * 60 * 60_000,
			todoMaxAgeMs: this.#settings.memoryStaleThreshold * 24 * 60 * 60_000,
		});
		const embedding = await memory.embeddingStatus().catch(() => ({ pendingRows: 0 }));
		const stickerCandidates =
			sticker === undefined
				? 0
				: (await sticker.listHygieneCandidates(this.#settings.maxItemsPerRun)).length;
		const appliedVersion = await this.#readAppliedMigrationVersion();
		const expectedVersion = latestMigrationJournalVersion();
		return {
			embeddingPendingRows: embedding.pendingRows,
			memoryCandidateCount: candidates.length,
			migrationCurrent:
				expectedVersion === null
					? appliedVersion !== null && appliedVersion !== "none"
					: appliedVersion === expectedVersion,
			migrationVersion: appliedVersion,
			stickerCandidateCount: stickerCandidates,
		};
	}

	async #readAppliedMigrationVersion(): Promise<string | null> {
		const database = this.#options.database();
		if (database === undefined) return null;
		try {
			const rows = await database.$client
				.query<{ name: string }, []>(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'",
				)
				.all();
			if (rows.length === 0) return "none";
			const [row] = await database.$client
				.query<{ createdAt: number | string }, []>(
					"SELECT created_at AS createdAt FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1",
				)
				.all();
			return row === undefined ? "none" : String(row.createdAt);
		} catch {
			return null;
		}
	}

	async #loadFromDatabase(): Promise<void> {
		const database = this.#options.database();
		if (database === undefined) return;
		const [settingsRows, runtimeRows] = await Promise.all([
			database.select().from(meta).where(eq(meta.key, SETTINGS_META_KEY)).limit(1),
			database.select().from(meta).where(eq(meta.key, RUNTIME_META_KEY)).limit(1),
		]);
		const parsedSettings = dataHygieneSettingsSchema.safeParse(
			parseJsonObject(settingsRows[0]?.value) ?? {},
		);
		this.#settings = parsedSettings.success
			? parsedSettings.data
			: dataHygieneSettingsSchema.parse({});
		const parsedRuntime = parseJsonObject<Partial<RuntimeMetaState>>(runtimeRows[0]?.value);
		this.#runtimeMeta = {
			cooldownUntilMs:
				typeof parsedRuntime?.cooldownUntilMs === "number" ? parsedRuntime.cooldownUntilMs : null,
			consecutiveFailures:
				typeof parsedRuntime?.consecutiveFailures === "number"
					? parsedRuntime.consecutiveFailures
					: 0,
			lastCheckedAtMs:
				typeof parsedRuntime?.lastCheckedAtMs === "number" ? parsedRuntime.lastCheckedAtMs : null,
			lastCompletedAtMs:
				typeof parsedRuntime?.lastCompletedAtMs === "number"
					? parsedRuntime.lastCompletedAtMs
					: null,
			lastMigrationVersion:
				typeof parsedRuntime?.lastMigrationVersion === "string"
					? parsedRuntime.lastMigrationVersion
					: null,
			lastSpawnedAtMs:
				typeof parsedRuntime?.lastSpawnedAtMs === "number" ? parsedRuntime.lastSpawnedAtMs : null,
			lastSpawnedSessionId:
				typeof parsedRuntime?.lastSpawnedSessionId === "string"
					? parsedRuntime.lastSpawnedSessionId
					: null,
			scheduleNextRunAtMs:
				typeof parsedRuntime?.scheduleNextRunAtMs === "number"
					? parsedRuntime.scheduleNextRunAtMs
					: this.#settings.scheduleEnabled
						? this.#now() + this.#settings.scheduleIntervalMinutes * 60_000
						: null,
			zeroProgressStreak:
				typeof parsedRuntime?.zeroProgressStreak === "number"
					? parsedRuntime.zeroProgressStreak
					: 0,
		};
	}

	async #persistSettings(): Promise<void> {
		const value = JSON.stringify(this.#settings);
		await this.#db()
			.insert(meta)
			.values({ key: SETTINGS_META_KEY, value })
			.onConflictDoUpdate({ set: { value }, target: meta.key });
	}

	async #persistRuntimeMeta(): Promise<void> {
		const value = JSON.stringify(this.#runtimeMeta);
		await this.#db()
			.insert(meta)
			.values({ key: RUNTIME_META_KEY, value })
			.onConflictDoUpdate({ set: { value }, target: meta.key });
	}

	async #audit(
		action: string,
		result: "ok" | "denied" | "failed",
		targetId: string,
		payload: unknown,
	): Promise<void> {
		try {
			await this.#options.audit?.({
				action,
				actorKind: "system",
				payload,
				result,
				targetId,
				targetKind: "data-hygiene",
			});
		} catch (error) {
			this.#logger.warn("data hygiene audit failed", {
				action,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}
