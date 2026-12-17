import { z } from "zod";

// ─── Memories ────────────────────────────────────────────────────────────────

export const memoryStatusSchema = z.enum(["active", "pending", "rejected", "expired", "revoked"]);
export type MemoryStatus = z.infer<typeof memoryStatusSchema>;

export const memoryScopeSchema = z.enum([
	"global",
	"persona",
	"user",
	"conversation",
	"project",
	"ephemeral",
]);
export type MemoryScope = z.infer<typeof memoryScopeSchema>;

export const memoryKindSchema = z.enum([
	"fact",
	"summary",
	"setting",
	"person",
	"preference",
	"style",
	"glossary",
	"todo",
	"event",
	"relationship",
	"observation",
]);
export type MemoryKind = z.infer<typeof memoryKindSchema>;

export const memoryRowSchema = z.object({
	confidence: z.number(),
	content: z.string(),
	conversationId: z.string().nullable(),
	createdAt: z.string(),
	createdBy: z.enum(["agent", "user", "migration", "system", "task"]),
	dedupeKey: z.string().nullable(),
	embeddingModel: z.string().nullable(),
	evidenceJson: z.string().nullable(),
	expiresAt: z.string().nullable(),
	extractionModel: z.string().nullable(),
	extractionPromptVersion: z.string().nullable(),
	id: z.string(),
	importance: z.number(),
	kind: z.string(),
	pinned: z.boolean(),
	projectId: z.string().nullable(),
	revokedAt: z.string().nullable(),
	scope: memoryScopeSchema,
	sourceActivityId: z.string().nullable(),
	sourceConversationId: z.string().nullable(),
	sourceEntryId: z.string().nullable(),
	sourceMessageId: z.string().nullable(),
	status: memoryStatusSchema,
	subjectUserId: z.string().nullable(),
	summary: z.string(),
	updatedAt: z.string(),
	visibility: z.string(),
});
export type MemoryRow = z.infer<typeof memoryRowSchema>;

export const memoryListInputSchema = z
	.object({
		conversationId: z.string().min(1).optional(),
		kind: z.string().min(1).optional(),
		limit: z.number().int().positive().max(500).optional(),
		offset: z.number().int().nonnegative().optional(),
		/** Project notebook owner id, e.g. `goal-<notebookKey>`. */
		projectId: z.string().min(1).max(128).optional(),
		query: z.string().trim().max(500).optional(),
		scope: memoryScopeSchema.optional(),
		status: memoryStatusSchema.optional(),
		subjectUserId: z.string().min(1).optional(),
	})
	.strict()
	.optional();

export const memoryGetInputSchema = z.object({ id: z.string().min(1) }).strict();

export const memoryCreateInputSchema = z
	.object({
		confidence: z.number().min(0).max(1).optional(),
		content: z.string().trim().max(20_000).optional(),
		conversationId: z.string().min(1).optional(),
		createdBy: z.enum(["agent", "user", "migration", "system", "task"]).optional(),
		dedupeKey: z.string().min(1).max(256).optional(),
		evidenceJson: z.string().max(20_000).optional(),
		expiresAt: z.string().min(1).optional(),
		importance: z.number().min(0).max(1).optional(),
		kind: z.string().trim().min(1).max(64),
		pinned: z.boolean().optional(),
		projectId: z.string().min(1).optional(),
		scope: memoryScopeSchema,
		status: memoryStatusSchema.optional(),
		subjectUserId: z.string().min(1).optional(),
		summary: z.string().trim().min(1).max(4_000),
		supersedes: z.array(z.string().min(1)).max(50).optional(),
		visibility: z.string().trim().min(1).max(64).optional(),
	})
	.strict();

export const memoryUpdateInputSchema = z
	.object({
		confidence: z.number().min(0).max(1).optional(),
		content: z.string().trim().max(20_000).optional(),
		dedupeKey: z.string().min(1).max(256).nullish(),
		expiresAt: z.string().min(1).nullish(),
		id: z.string().min(1),
		importance: z.number().min(0).max(1).optional(),
		kind: z.string().trim().min(1).max(64).optional(),
		pinned: z.boolean().optional(),
		status: memoryStatusSchema.optional(),
		summary: z.string().trim().min(1).max(4_000).optional(),
		supersedes: z.array(z.string().min(1)).max(50).optional(),
		visibility: z.string().trim().min(1).max(64).optional(),
	})
	.strict();

export const memoryPinInputSchema = z
	.object({ id: z.string().min(1), pinned: z.boolean() })
	.strict();

export const memoryCompactInputSchema = z
	.object({
		conversationId: z.string().min(1),
		throughMessageId: z.string().min(1).optional(),
	})
	.strict();

export const memorySearchInputSchema = z
	.object({
		conversationId: z.string().min(1).optional(),
		limit: z.number().int().positive().max(100).optional(),
		query: z.string().trim().min(1).max(1_000),
	})
	.strict();

export const memorySearchResultSchema = z.object({
	lexical: z.number(),
	memory: memoryRowSchema,
	recency: z.number(),
	score: z.number(),
	vector: z.number(),
});
export type MemorySearchResult = z.infer<typeof memorySearchResultSchema>;

export const memoryCompactResultSchema = z.object({
	created: z.boolean(),
	memory: memoryRowSchema.nullable(),
});
export type MemoryCompactResult = z.infer<typeof memoryCompactResultSchema>;

// ─── Admin chat snapshots ──────────────────────────────────────────────────

export const chatSnapshotCountsSchema = z.object({
	/** Committed durable entries that backed the model context at capture time. */
	entries: z.number().int().nonnegative(),
	memories: z.number().int().nonnegative(),
	messages: z.number().int().nonnegative(),
	/** Shared/global/user/persona memories observed at capture but never restored. */
	quarantinedMemories: z.number().int().nonnegative(),
});
export type ChatSnapshotCounts = z.infer<typeof chatSnapshotCountsSchema>;

export const chatSnapshotRowSchema = z.object({
	appliedAt: z.string().nullable(),
	conversationId: z.string().min(1),
	createdAt: z.string().min(1),
	createdBy: z.string().min(1),
	counts: chatSnapshotCountsSchema,
	durableConversationId: z.string().nullable(),
	id: z.string().min(1),
	purpose: z.enum(["checkpoint", "undo"]),
	restoredFromId: z.string().nullable(),
	status: z.enum(["active", "applied"]),
	title: z.string().nullable(),
});
export type ChatSnapshotRow = z.infer<typeof chatSnapshotRowSchema>;

export const chatSnapshotCreateInputSchema = z
	.object({
		conversationId: z.string().min(1),
		title: z.string().trim().min(1).max(200).optional(),
	})
	.strict();
export type ChatSnapshotCreateInput = z.infer<typeof chatSnapshotCreateInputSchema>;

export const chatSnapshotIdInputSchema = z.object({ id: z.string().min(1) }).strict();

export const chatSnapshotListInputSchema = z
	.object({ conversationId: z.string().min(1).optional() })
	.strict();

export const chatSnapshotBlockSchema = z.object({
	code: z.enum([
		"conversation_missing",
		"context_changed",
		"unsupported_kind",
		"run_active",
		"delivery_pending",
		"already_applied",
		"snapshot_missing",
		"host_unavailable",
	]),
	message: z.string().min(1),
});
export type ChatSnapshotBlock = z.infer<typeof chatSnapshotBlockSchema>;

export const chatSnapshotPreviewSchema = z.object({
	blocked: z.array(chatSnapshotBlockSchema),
	/** True when nothing blocks a safe apply. */
	applicable: z.boolean(),
	modelContext: z.object({
		entries: z.number().int().nonnegative(),
		/** Restores rebuild context with the host's reset-with-handoff semantics. */
		strategy: z.literal("reset-with-handoff"),
	}),
	quarantinedSharedMemories: z.array(
		z.object({
			id: z.string().min(1),
			kind: z.string().min(1),
			scope: z.string().min(1),
			summary: z.string().min(1),
		}),
	),
	restorableMemories: z.number().int().nonnegative(),
	visibleTranscript: z.object({
		/** Visible history is immutable: applying never rewrites or replays message rows. */
		preserved: z.literal(true),
		messageCount: z.number().int().nonnegative(),
	}),
});
export type ChatSnapshotPreview = z.infer<typeof chatSnapshotPreviewSchema>;

export const chatSnapshotApplyResultSchema = z.object({
	ok: z.literal(true),
	preview: chatSnapshotPreviewSchema,
	/** Snapshot captured automatically right before the apply mutated state. */
	undoSnapshotId: z.string().min(1),
});
export type ChatSnapshotApplyResult = z.infer<typeof chatSnapshotApplyResultSchema>;
