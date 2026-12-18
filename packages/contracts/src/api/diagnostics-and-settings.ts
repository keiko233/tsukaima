import { z } from "zod";
import { modelSelectionSchema, thinkingLevelSchema } from "../policy.ts";
import { channelStateSchema, logLevelSchema } from "./messages.ts";

// ─── Diagnostics ─────────────────────────────────────────────────────────────

const logValueSchema: z.ZodType<unknown> = z.unknown();

export const logEntrySchema = z.object({
	ansi: z.string(),
	fields: z.record(z.string(), logValueSchema),
	id: z.number().int(),
	level: logLevelSchema,
	message: z.string(),
	span: z
		.object({
			fields: z.record(z.string(), logValueSchema),
			name: z.string(),
		})
		.nullable(),
	target: z.string(),
	text: z.string(),
	timestamp: z.string(),
});
export type LogEntry = z.infer<typeof logEntrySchema>;

export const logSnapshotSchema = z.object({
	capacity: z.number().int(),
	dropped: z.number().int(),
	entries: z.array(logEntrySchema),
});
export type LogSnapshot = z.infer<typeof logSnapshotSchema>;

export const modelUsageRecordSchema = z.object({
	audioSeconds: z.number().nonnegative().optional(),
	audioVideoSeconds: z.number().nonnegative().optional(),
	cachedInputTokens: z.number().int().nonnegative().optional(),
	capability: z.string(),
	costUsd: z.number().nonnegative().optional(),
	inputTokens: z.number().int(),
	modelId: z.string(),
	outputTokens: z.number().int(),
	providerId: z.string(),
	thoughtTokens: z.number().int().nonnegative().optional(),
});

export const modelRefSchema = modelSelectionSchema;

export const modelPolicySchema = z.object({
	capability: z.string(),
	fallbacks: z.array(modelRefSchema).optional(),
	maxOutputTokens: z.number().int().optional(),
	primary: modelRefSchema,
	thinking: z.enum(["off", "low", "medium", "high"]).optional(),
});
export type ModelPolicy = z.infer<typeof modelPolicySchema>;

export const diagnosticsDataSchema = z.object({
	cache: z
		.object({
			deletes: z.number().int(),
			gets: z.number().int(),
			hits: z.number().int(),
			misses: z.number().int(),
			publishes: z.number().int(),
			sets: z.number().int(),
			streamAppends: z.number().int(),
		})
		.optional(),
	channels: z.array(
		z.object({
			connected: z.boolean(),
			configured: z.boolean(),
			eventCount: z.number().int(),
			id: z.string(),
			kind: z.string(),
			lastErrorClass: z.string().nullable(),
			mode: z.string().optional(),
			origin: z.string().optional(),
			reconnectAttempts: z.number().int(),
			remoteAddress: z.string().optional(),
			restartRequired: z.boolean(),
			state: channelStateSchema,
		}),
	),
	lastError: z.string().optional(),
	logLevel: logLevelSchema,
	processedMessages: z.number().int(),
	providerRestartRequired: z.boolean(),
	routingPolicies: z.array(modelPolicySchema),
	state: z.object({
		reason: z.string().optional(),
		stage: z.string(),
		startedAtMs: z.number().int(),
		state: z.enum(["starting", "degraded", "ready", "maintenance", "failed"]),
	}),
	usage: z.array(modelUsageRecordSchema),
	usageTotals: z.object({
		inputTokens: z.number().int(),
		outputTokens: z.number().int(),
	}),
});
export type DiagnosticsData = z.infer<typeof diagnosticsDataSchema>;

// ─── Settings ────────────────────────────────────────────────────────────────

export const modelCatalogEntrySchema = z.object({
	/** Upstream wire dialect, when the provider reports one. */
	api: z.string().min(1).optional(),
	capabilities: z.array(z.string()),
	contextWindow: z.number().int().nonnegative().optional(),
	/** True when the upstream catalog marks the model free to call. */
	free: z.boolean().optional(),
	id: z.string(),
	input: z.array(z.string()).optional(),
	maxOutputTokens: z.number().int().nonnegative().optional(),
	/** Upstream model purpose; absent means `chat`. */
	modelType: z.string().min(1).optional(),
	name: z.string().optional(),
	output: z.array(z.string()).optional(),
	/** Plugin that registered the provider, when the host knows it. */
	pluginId: z.string().optional(),
	providerId: z.string(),
	/** Reasoning levels the provider advertises for this model. */
	reasoning: z
		.object({
			default: thinkingLevelSchema.optional(),
			levels: z.array(thinkingLevelSchema),
		})
		.optional(),
	/** Upstream owner/vendor as reported by the provider's model list. */
	vendor: z.string().min(1).optional(),
});
export type ModelCatalogEntry = z.infer<typeof modelCatalogEntrySchema>;

/**
 * Roles the host routes through an explicit model choice. Chat, workspace, and hygiene use the
 * runtime model defaults; every other role resolves through `modelPolicies` first, then the
 * legacy bare-id runtime setting, then the capability catalog.
 */
export const MODEL_ROUTING_ROLES = [
	"decision.choice",
	"decision.fast",
	"chat.sidechat",
	"memory.extract",
	"embedding",
	"image.generate",
	"image.edit",
	"video.generate",
	"video.image2video",
	"audio.transcribe",
	"audio.tts",
	"audio.live_interactive",
	"media.understand",
] as const;

export type ModelRoutingRole = (typeof MODEL_ROUTING_ROLES)[number];

/** How the host picked the model that currently serves one role. */
export const modelRoutingSourceSchema = z.enum([
	"policy",
	"policy-fallback",
	"runtime-setting",
	"catalog",
	"active",
	"native",
	"unresolved",
]);
export type ModelRoutingSource = z.infer<typeof modelRoutingSourceSchema>;

export const modelRoleUsageSchema = z.object({
	audioSeconds: z.number().nonnegative().optional(),
	audioVideoSeconds: z.number().nonnegative().optional(),
	cachedInputTokens: z.number().int().nonnegative().optional(),
	calls: z.number().int().nonnegative(),
	costUsd: z.number().nonnegative().optional(),
	inputTokens: z.number().int().nonnegative(),
	outputTokens: z.number().int().nonnegative(),
	thoughtTokens: z.number().int().nonnegative().optional(),
});
export type ModelRoleUsage = z.infer<typeof modelRoleUsageSchema>;

export const modelRoleRoutingSchema = z.object({
	/** Role tag; matches the `modelPolicies` capability used to route it. */
	capability: z.string().min(1),
	/** Models a policy for this role would accept, in catalog order. */
	eligible: z.array(modelCatalogEntrySchema),
	/** Ordered primary + fallback candidates from the persisted policy. */
	fallbacks: z.array(modelRefSchema),
	/** Configured primary model for this role, when a policy exists. */
	primary: modelRefSchema.optional(),
	/** What the host would actually call right now, with no black box in between. */
	resolved: z
		.object({
			modelId: z.string().min(1),
			providerId: z.string().min(1),
			source: modelRoutingSourceSchema,
			/** Whether the resolved model accepts image input. */
			visionCapable: z.boolean().optional(),
		})
		.optional(),
	/** True when the model the host resolved is not offered by the role's capability catalog. */
	unavailable: z.boolean(),
	/** Ledger usage recorded for this role since process start. */
	usage: modelRoleUsageSchema,
});
export type ModelRoleRouting = z.infer<typeof modelRoleRoutingSchema>;

export const modelRoutingViewSchema = z.object({
	/** Full model catalog across every configured provider. */
	catalog: z.array(modelCatalogEntrySchema),
	roles: z.array(modelRoleRoutingSchema),
});
export type ModelRoutingView = z.infer<typeof modelRoutingViewSchema>;

export const settingsViewSchema = z.object({
	/** Models the active provider can serve, for chat and workspace selection. */
	availableModels: z.array(modelCatalogEntrySchema).optional(),
	chatModel: modelSelectionSchema.optional(),
	chatThinking: thinkingLevelSchema.optional(),
	/** Default model for isolated maintenance (hygiene) workspaces. */
	hygieneModel: modelSelectionSchema.optional(),
	logLevel: logLevelSchema,
	/** Models that plugins advertise for the busy-run sidechat classifier. */
	models: z.array(modelCatalogEntrySchema).optional(),
	/** Whether device goals may route turns through the audio.live_interactive model (default off). */
	deviceGoalLiveEnabled: z.boolean().optional(),
	/** Default lightweight model for cheap pre-model conversation gating. */
	gateModelId: z.string().optional(),
	/** Completed non-memory tool calls per Goal before the notebook reminder; `0` disables it. */
	goalNotebookNudgeToolCalls: z.number().int().min(0).max(500).optional(),
	/** Default lightweight model for background memory consolidation. */
	memoryModelId: z.string().optional(),
	modelProviderId: z.string().optional(),
	sidechatModelId: z.string().optional(),
	workspaceModel: modelSelectionSchema.optional(),
	workspaceThinking: thinkingLevelSchema.optional(),
	plugins: z.array(
		z.object({
			config: z.record(z.string(), z.unknown()),
			id: z.string(),
			secretsSet: z.array(z.string()),
		}),
	),
});
export type SettingsView = z.infer<typeof settingsViewSchema>;

export const runtimeSettingsSchema = z.object({
	/** Default conversation model for chat, workspace, and other non-workspace sessions. */
	chatModel: modelSelectionSchema.optional(),
	/** Default reasoning effort for chat sessions. */
	chatThinking: thinkingLevelSchema.optional(),
	/** Whether device goals may route turns through the audio.live_interactive model (default off). */
	deviceGoalLiveEnabled: z.boolean().optional(),
	/** Default lightweight model id for pre-model conversation gating (`ConversationGatePort`). */
	gateModelId: z.string().min(1).optional(),
	/** Completed non-memory tool calls per Goal before the notebook reminder; `0` disables it. */
	goalNotebookNudgeToolCalls: z.number().int().min(0).max(500).optional(),
	/** Default model for isolated maintenance (hygiene) workspaces. */
	hygieneModel: modelSelectionSchema.optional(),
	logLevel: logLevelSchema,
	/**
	 * Default model id (inside the active provider) for background memory consolidation, kept
	 * separate from the chat persona model. `ConversationPolicy.memoryExtractModel` overrides it.
	 */
	memoryModelId: z.string().min(1).optional(),
	/** Plugin id that owns the active model provider. */
	modelProviderId: z.string().min(1).optional(),
	/** Default model id for the busy-conversation sidechat classifier. */
	sidechatModelId: z.string().min(1).optional(),
	/** Default conversation model for workspace (coding) sessions. */
	workspaceModel: modelSelectionSchema.optional(),
	/** Default reasoning effort for workspace sessions. */
	workspaceThinking: thinkingLevelSchema.optional(),
});
export type RuntimeSettings = z.infer<typeof runtimeSettingsSchema>;

export const runtimeSettingsPatchSchema = z
	.object({
		chatModel: modelSelectionSchema.nullish(),
		chatThinking: thinkingLevelSchema.nullish(),
		deviceGoalLiveEnabled: z.boolean().nullish(),
		gateModelId: z.union([z.string().min(1), z.literal(""), z.null()]).optional(),
		goalNotebookNudgeToolCalls: z.number().int().min(0).max(500).nullish(),
		hygieneModel: modelSelectionSchema.nullish(),
		logLevel: logLevelSchema.optional(),
		memoryModelId: z.union([z.string().min(1), z.literal(""), z.null()]).optional(),
		modelProviderId: z.union([z.string().min(1), z.literal(""), z.null()]).optional(),
		sidechatModelId: z.union([z.string().min(1), z.literal(""), z.null()]).optional(),
		workspaceModel: modelSelectionSchema.nullish(),
		workspaceThinking: thinkingLevelSchema.nullish(),
	})
	.refine(
		(input) =>
			input.chatModel !== undefined ||
			input.chatThinking !== undefined ||
			input.deviceGoalLiveEnabled !== undefined ||
			input.gateModelId !== undefined ||
			input.goalNotebookNudgeToolCalls !== undefined ||
			input.hygieneModel !== undefined ||
			input.logLevel !== undefined ||
			input.memoryModelId !== undefined ||
			input.modelProviderId !== undefined ||
			input.sidechatModelId !== undefined ||
			input.workspaceModel !== undefined ||
			input.workspaceThinking !== undefined,
		{
			message: "At least one setting must be provided",
		},
	);
export type RuntimeSettingsPatch = z.infer<typeof runtimeSettingsPatchSchema>;
