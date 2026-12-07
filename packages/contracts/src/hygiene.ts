import { z } from "zod";

export const dataHygieneScopeSchema = z.enum(["memory", "sticker", "runtime", "all"]);
export type DataHygieneScope = z.infer<typeof dataHygieneScopeSchema>;

export const DATA_HYGIENE_DEFAULT_COOLDOWN_MINUTES = 60;
export const DATA_HYGIENE_DEFAULT_SCHEDULE_INTERVAL_MINUTES = 1_440;
export const DATA_HYGIENE_DEFAULT_MEMORY_STALE_THRESHOLD_DAYS = 30;
export const DATA_HYGIENE_DEFAULT_STICKER_MISSING_THRESHOLD = 50;
export const DATA_HYGIENE_DEFAULT_MAX_ITEMS_PER_RUN = 200;

export const dataHygieneSettingsSchema = z.object({
	cooldownMinutes: z
		.number()
		.int()
		.min(1)
		.max(10_080)
		.default(DATA_HYGIENE_DEFAULT_COOLDOWN_MINUTES),
	dryRunDefault: z.boolean().default(false),
	enabled: z.boolean().default(true),
	maxItemsPerRun: z
		.number()
		.int()
		.min(1)
		.max(1_000)
		.default(DATA_HYGIENE_DEFAULT_MAX_ITEMS_PER_RUN),
	memoryStaleThreshold: z
		.number()
		.int()
		.min(1)
		.max(365)
		.default(DATA_HYGIENE_DEFAULT_MEMORY_STALE_THRESHOLD_DAYS),
	/** Optional maintenance model override; `null` means use the runtime hygiene model. */
	model: z
		.object({
			modelId: z.string().min(1).optional(),
			providerId: z.string().min(1).optional(),
		})
		.nullish()
		.transform((value) => value ?? undefined),
	preRunSnapshotEnabled: z.boolean().default(true),
	scheduleEnabled: z.boolean().default(false),
	scheduleIntervalMinutes: z
		.number()
		.int()
		.min(5)
		.max(43_200)
		.default(DATA_HYGIENE_DEFAULT_SCHEDULE_INTERVAL_MINUTES),
	stickerMissingThreshold: z
		.number()
		.int()
		.min(1)
		.max(100_000)
		.default(DATA_HYGIENE_DEFAULT_STICKER_MISSING_THRESHOLD),
});
export type DataHygieneSettings = z.infer<typeof dataHygieneSettingsSchema>;

export const dataHygieneSettingsPatchSchema = z
	.object({
		cooldownMinutes: z.number().int().min(1).max(10_080).optional(),
		dryRunDefault: z.boolean().optional(),
		enabled: z.boolean().optional(),
		maxItemsPerRun: z.number().int().min(1).max(1_000).optional(),
		memoryStaleThreshold: z.number().int().min(1).max(365).optional(),
		model: z
			.object({
				modelId: z.string().min(1).optional(),
				providerId: z.string().min(1).optional(),
			})
			.nullable()
			.optional(),
		preRunSnapshotEnabled: z.boolean().optional(),
		scheduleEnabled: z.boolean().optional(),
		scheduleIntervalMinutes: z.number().int().min(5).max(43_200).optional(),
		stickerMissingThreshold: z.number().int().min(1).max(100_000).optional(),
	})
	.refine(
		(input) =>
			input.cooldownMinutes !== undefined ||
			input.dryRunDefault !== undefined ||
			input.enabled !== undefined ||
			input.maxItemsPerRun !== undefined ||
			input.memoryStaleThreshold !== undefined ||
			input.model !== undefined ||
			input.preRunSnapshotEnabled !== undefined ||
			input.scheduleEnabled !== undefined ||
			input.scheduleIntervalMinutes !== undefined ||
			input.stickerMissingThreshold !== undefined,
		{ message: "At least one data hygiene setting must be provided" },
	);
export type DataHygieneSettingsPatch = z.infer<typeof dataHygieneSettingsPatchSchema>;

export const dataHygieneRuntimeStateSchema = z.object({
	cooldownUntilMs: z.number().int().nonnegative().nullable(),
	consecutiveFailures: z.number().int().nonnegative(),
	lastCheckedAtMs: z.number().int().nonnegative().nullable(),
	lastCompletedAtMs: z.number().int().nonnegative().nullable(),
	lastMigrationVersion: z.string().nullable(),
	lastSpawnedAtMs: z.number().int().nonnegative().nullable(),
	lastSpawnedSessionId: z.string().nullable(),
	scheduleNextRunAtMs: z.number().int().nonnegative().nullable(),
	zeroProgressStreak: z.number().int().nonnegative(),
});
export type DataHygieneRuntimeState = z.infer<typeof dataHygieneRuntimeStateSchema>;

export const dataHygieneMetricsSchema = z.object({
	embeddingPendingRows: z.number().int().nonnegative(),
	memoryCandidateCount: z.number().int().nonnegative(),
	migrationCurrent: z.boolean(),
	migrationVersion: z.string().nullable(),
	stickerCandidateCount: z.number().int().nonnegative(),
});
export type DataHygieneMetrics = z.infer<typeof dataHygieneMetricsSchema>;

export const dataHygieneThresholdsSchema = z.object({
	memoryCandidates: z.number().int().nonnegative(),
	migrationCurrent: z.boolean(),
	stickerCandidates: z.number().int().nonnegative(),
});
export type DataHygieneThresholds = z.infer<typeof dataHygieneThresholdsSchema>;

export const dataHygieneHealthSchema = z.object({
	checkedAtMs: z.number().int().nonnegative(),
	healthy: z.boolean(),
	metrics: dataHygieneMetricsSchema,
	reasons: z.array(z.string().min(1)),
	thresholds: dataHygieneThresholdsSchema,
});
export type DataHygieneHealth = z.infer<typeof dataHygieneHealthSchema>;

export const dataHygieneDeterministicPassResultSchema = z.object({
	expiredStaleMemories: z.number().int().nonnegative(),
	embeddedMemories: z.number().int().nonnegative(),
	missingStickerSemantics: z.number().int().nonnegative(),
	runtimeAuditLogsDeleted: z.number().int().nonnegative(),
	runtimePluginTasksDeleted: z.number().int().nonnegative(),
	runtimeScheduleOccurrencesDeleted: z.number().int().nonnegative(),
	stickerExpiredSendTokensDeleted: z.number().int().nonnegative(),
});
export type DataHygieneDeterministicPassResult = z.infer<
	typeof dataHygieneDeterministicPassResultSchema
>;

export const dataHygieneDeterministicInputSchema = z
	.object({
		scope: dataHygieneScopeSchema.default("all"),
	})
	.default({ scope: "all" });
export type DataHygieneDeterministicInput = z.infer<typeof dataHygieneDeterministicInputSchema>;

export const dataHygieneStateSchema = z.object({
	health: dataHygieneHealthSchema.nullable(),
	runtime: dataHygieneRuntimeStateSchema,
	settings: dataHygieneSettingsSchema,
});
export type DataHygieneState = z.infer<typeof dataHygieneStateSchema>;

export const dataHygieneSpawnInputSchema = z
	.object({
		/** Skip even the pre-run snapshot, then run maintenance tools without mutating data. */
		dryRun: z.boolean().optional(),
		instructions: z.string().trim().max(4_000).optional(),
		/** Force a spawn even if no threshold currently trips. */
		force: z.boolean().optional(),
		scope: dataHygieneScopeSchema.default("all"),
	})
	.default({ scope: "all" });
export type DataHygieneSpawnInput = z.infer<typeof dataHygieneSpawnInputSchema>;

export const dataHygieneSpawnOutputSchema = z.object({
	chatId: z.string().min(1),
	dryRun: z.boolean(),
	runId: z.string().min(1),
	scope: dataHygieneScopeSchema,
	sessionId: z.string().min(1),
	taskId: z.string().nullable(),
});
export type DataHygieneSpawnOutput = z.infer<typeof dataHygieneSpawnOutputSchema>;

export const dataHygieneRecordOutcomeInputSchema = z.object({
	/** Dry runs inspect without mutating, so they must not count as zero-progress failures. */
	dryRun: z.boolean().optional(),
	failed: z.boolean().optional(),
	mutatedCount: z.number().int().nonnegative().optional(),
	runId: z.string().min(1),
	summary: z.string().trim().max(4_000).optional(),
});
export type DataHygieneRecordOutcomeInput = z.infer<typeof dataHygieneRecordOutcomeInputSchema>;
