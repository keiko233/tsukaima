import { z } from "zod";
import { outboundEmojiPolicySchema } from "./policy.ts";

/** Execution surface served by the unified TanStack AI Harness host. */
export const harnessSurfaceSchema = z.enum(["chat", "workspace", "goal"]);
export type HarnessSurface = z.infer<typeof harnessSurfaceSchema>;

/** Stable harness identifiers stored in `harness_logs.harness` and `harness_session_index.harness`. */
export const HARNESS_NAMES = {
	chat: "tsukaima/chat",
	goal: "tsukaima/goal",
	workspace: "tsukaima/workspace",
} as const;

export const harnessNameSchema = z.enum([
	HARNESS_NAMES.chat,
	HARNESS_NAMES.goal,
	HARNESS_NAMES.workspace,
]);
export type HarnessName = z.infer<typeof harnessNameSchema>;

/** Server mount descriptor used by WebUI clients (`createHarnessClient`) to connect via SSE. */
export const harnessSessionDescriptorSchema = z
	.object({
		endpoint: z.string().min(1),
		harness: harnessNameSchema,
		surface: harnessSurfaceSchema,
		threadId: z.string().min(1),
	})
	.strict();

export type HarnessSessionDescriptor = z.infer<typeof harnessSessionDescriptorSchema>;

/** Outbound channel context used to decide deterministic Unicode emoji enforcement. */
export const outboundEmojiChannelContextSchema = z
	.object({
		channelKind: z.string().min(1).optional(),
		chatKind: z.enum(["private", "group", "webui", "workspace", "goal", "task", "plugin"]),
		policy: outboundEmojiPolicySchema.optional(),
	})
	.strict();

export type OutboundEmojiChannelContext = z.infer<typeof outboundEmojiChannelContextSchema>;

/** Result of running the deterministic Unicode emoji guardrail on an outbound text payload. */
export const outboundEmojiSanitizeResultSchema = z
	.object({
		becameEmpty: z.boolean(),
		hadEmoji: z.boolean(),
		policy: outboundEmojiPolicySchema,
		removed: z.array(z.string()),
		removedCount: z.number().int().nonnegative(),
		text: z.string(),
	})
	.strict();

export type OutboundEmojiSanitizeResult = z.infer<typeof outboundEmojiSanitizeResultSchema>;

/** Media kinds supported by the MCP <-> MediaStore closed-loop bridge. */
export const mcpBridgeMediaKindSchema = z.enum(["image", "sticker", "audio", "video", "file"]);
export type McpBridgeMediaKind = z.infer<typeof mcpBridgeMediaKindSchema>;

/** Controlled temporary file staged from a canonical `mediaId` for MCP tool invocation. */
export const mcpStagedMediaFileSchema = z
	.object({
		expiresAtMs: z.number().int().nonnegative(),
		filePath: z.string().min(1),
		mediaId: z.string().min(1),
		mimeType: z.string().min(1),
		sizeBytes: z.number().int().nonnegative(),
	})
	.strict();

export type McpStagedMediaFile = z.infer<typeof mcpStagedMediaFileSchema>;

/** Canonical MediaStore record produced when an MCP tool returns image blocks or local files. */
export const mcpMediaIngestItemSchema = z
	.object({
		height: z.number().int().positive().nullable().optional(),
		kind: mcpBridgeMediaKindSchema,
		mediaId: z.string().min(1),
		mimeType: z.string().min(1),
		sha256: z.string().min(1),
		sizeBytes: z.number().int().nonnegative(),
		source: z.enum(["inline-image", "local-file"]),
		width: z.number().int().positive().nullable().optional(),
	})
	.strict();

export type McpMediaIngestItem = z.infer<typeof mcpMediaIngestItemSchema>;

/** Structured summary attached to MCP tool results after MediaStore ingestion. */
export const mcpMediaBridgeResultSchema = z
	.object({
		ingested: z.array(mcpMediaIngestItemSchema),
		stagedInputMediaIds: z.array(z.string().min(1)).default([]),
	})
	.strict();

export type McpMediaBridgeResult = z.infer<typeof mcpMediaBridgeResultSchema>;
