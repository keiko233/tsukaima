import { z } from "zod";

export const toolSourceKindSchema = z.enum(["mcp", "plugin", "builtin"]);
export type ToolSourceKind = z.infer<typeof toolSourceKindSchema>;

export const toolCompressionScopeSchema = z.enum(["mcp", "plugin", "all"]);
export type ToolCompressionScope = z.infer<typeof toolCompressionScopeSchema>;

export const toolCompressionHookActionSchema = z.enum(["notify_only", "auto_compress"]);
export type ToolCompressionHookAction = z.infer<typeof toolCompressionHookActionSchema>;

export const toolCompressionModeSchema = z.enum(["manual", "workspace_agent", "auto_hook"]);
export type ToolCompressionMode = z.infer<typeof toolCompressionModeSchema>;

export const toolCompressionStatusSchema = z.enum([
	"uncompressed",
	"compressed",
	"stale",
	"disabled",
]);
export type ToolCompressionStatus = z.infer<typeof toolCompressionStatusSchema>;

export const TOOL_COMPRESSION_MAX_DESCRIPTION_CHARS = 8_000;
export const TOOL_COMPRESSION_DEFAULT_MIN_CHARS = 240;
export const TOOL_COMPRESSION_DEFAULT_SCHEDULE_MINUTES = 1_440;

export const toolCompressionSettingsSchema = z.object({
	enabled: z.boolean().default(true),
	hookTriggerOnNewTools: z.boolean().default(true),
	minDescriptionChars: z
		.number()
		.int()
		.min(40)
		.max(20_000)
		.default(TOOL_COMPRESSION_DEFAULT_MIN_CHARS),
	/** Reserved for future proactive/IM alert delivery when tools update. */
	notifySessionId: z.string().min(1).nullable().optional(),
	onToolsUpdated: toolCompressionHookActionSchema.default("notify_only"),
	scheduleAutoCompress: z.boolean().default(true),
	scheduleEnabled: z.boolean().default(false),
	scheduleIntervalMinutes: z
		.number()
		.int()
		.min(5)
		.max(43_200)
		.default(TOOL_COMPRESSION_DEFAULT_SCHEDULE_MINUTES),
	scope: toolCompressionScopeSchema.default("mcp"),
	targetPromptHint: z.string().max(2_000).optional(),
});
export type ToolCompressionSettings = z.infer<typeof toolCompressionSettingsSchema>;

export const toolCompressionSettingsPatchSchema = z
	.object({
		enabled: z.boolean().optional(),
		hookTriggerOnNewTools: z.boolean().optional(),
		minDescriptionChars: z.number().int().min(40).max(20_000).optional(),
		notifySessionId: z.string().min(1).nullable().optional(),
		onToolsUpdated: toolCompressionHookActionSchema.optional(),
		scheduleAutoCompress: z.boolean().optional(),
		scheduleEnabled: z.boolean().optional(),
		scheduleIntervalMinutes: z.number().int().min(5).max(43_200).optional(),
		scope: toolCompressionScopeSchema.optional(),
		targetPromptHint: z.string().max(2_000).nullable().optional(),
	})
	.refine(
		(input) =>
			input.enabled !== undefined ||
			input.hookTriggerOnNewTools !== undefined ||
			input.minDescriptionChars !== undefined ||
			input.notifySessionId !== undefined ||
			input.onToolsUpdated !== undefined ||
			input.scheduleAutoCompress !== undefined ||
			input.scheduleEnabled !== undefined ||
			input.scheduleIntervalMinutes !== undefined ||
			input.scope !== undefined ||
			input.targetPromptHint !== undefined,
		{ message: "At least one tool compression setting must be provided" },
	);
export type ToolCompressionSettingsPatch = z.infer<typeof toolCompressionSettingsPatchSchema>;

export const toolCatalogEntrySchema = z.object({
	compressedAt: z.string().nullable(),
	compressedBy: toolCompressionModeSchema.nullable(),
	compressedChars: z.number().int().nonnegative().nullable(),
	compressedDescription: z.string().nullable(),
	compressedSourceHash: z.string().nullable(),
	compressedTokens: z.number().int().nonnegative().nullable(),
	deferred: z.boolean(),
	effectiveDescription: z.string(),
	effectiveTokens: z.number().int().nonnegative(),
	inScope: z.boolean(),
	modelName: z.string().min(1),
	name: z.string().min(1),
	needsCompression: z.boolean(),
	originalChars: z.number().int().nonnegative(),
	originalDescription: z.string(),
	originalHash: z.string().min(1),
	originalTokens: z.number().int().nonnegative(),
	overrideEnabled: z.boolean(),
	parametersSummary: z.string().optional(),
	savedTokens: z.number().int(),
	sourceId: z.string().min(1),
	sourceKind: toolSourceKindSchema,
	sourceLabel: z.string().min(1),
	status: toolCompressionStatusSchema,
	surface: z.enum(["chat", "coding", "both"]),
});
export type ToolCatalogEntry = z.infer<typeof toolCatalogEntrySchema>;

export const toolCompressionAlertSchema = z.object({
	hookEventsCount: z.number().int().nonnegative(),
	lastCheckedAt: z.string().nullable(),
	lastSpawnedAt: z.string().nullable(),
	lastSpawnedSessionId: z.string().nullable(),
	pendingToolsCount: z.number().int().nonnegative(),
	scheduleNextRunAt: z.string().nullable(),
	staleCount: z.number().int().nonnegative(),
	totalSavedTokens: z.number().int(),
	uncompressedLongCount: z.number().int().nonnegative(),
});
export type ToolCompressionAlert = z.infer<typeof toolCompressionAlertSchema>;

export const toolCompressionStateSchema = z.object({
	alert: toolCompressionAlertSchema,
	settings: toolCompressionSettingsSchema,
	tools: z.array(toolCatalogEntrySchema),
});
export type ToolCompressionState = z.infer<typeof toolCompressionStateSchema>;

export const toolCompressionSaveInputSchema = z.object({
	compressedDescription: z.string().trim().min(1).max(TOOL_COMPRESSION_MAX_DESCRIPTION_CHARS),
	enabled: z.boolean().optional(),
	toolName: z.string().min(1),
});
export type ToolCompressionSaveInput = z.infer<typeof toolCompressionSaveInputSchema>;

export const toolCompressionResetInputSchema = z.object({
	toolName: z.string().min(1),
});
export type ToolCompressionResetInput = z.infer<typeof toolCompressionResetInputSchema>;

export const toolCompressionToggleInputSchema = z.object({
	enabled: z.boolean(),
	toolName: z.string().min(1),
});
export type ToolCompressionToggleInput = z.infer<typeof toolCompressionToggleInputSchema>;

export const toolCompressionSpawnInputSchema = z
	.object({
		instructions: z.string().trim().max(4_000).optional(),
		onlyPending: z.boolean().optional(),
		toolNames: z.array(z.string().min(1)).max(200).optional(),
	})
	.optional();
export type ToolCompressionSpawnInput = z.infer<typeof toolCompressionSpawnInputSchema>;

export const toolCompressionSpawnOutputSchema = z.object({
	chatId: z.string().min(1),
	sessionId: z.string().min(1),
	targetTools: z.array(z.string().min(1)),
	taskId: z.string().nullable(),
});
export type ToolCompressionSpawnOutput = z.infer<typeof toolCompressionSpawnOutputSchema>;
