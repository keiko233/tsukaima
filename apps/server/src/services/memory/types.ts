import type { SQL } from "drizzle-orm";
import type { MemoryScope, MemoryStatus } from "@tsukaima/contracts";
import type { memories, messages, TsukaimaDatabase } from "@tsukaima/db";
import type { AuditEntry, PluginPermission } from "@tsukaima/sdk";
import type { Logger } from "../../logging.ts";
import type { ConversationPolicyService } from "../conversation-policy.ts";
import type { PluginTaskService } from "../plugin-task-service.ts";

export const MEMORY_PLUGIN_ID = "memory";
export const MEMORY_SERVICE_BINDING = "tsukaima.memory.service";
export const MEMORY_EXTRACTION_PROMPT_VERSION = "memory-extract-v1";

export const CONSOLIDATION_RETRY_BASE_MS = 30_000;
export const CONSOLIDATION_TIMEOUT_MS = 90_000;
export const QA_RECALL_LIMIT = 2;
export const QA_MATCH_THRESHOLD = 0.35;
export const EXTRACTION_MESSAGE_LIMIT = 30;
export const CANDIDATE_LIMIT = 120;
export const KEYWORD_CANDIDATES_PER_TOKEN = 30;
export const MAX_QUERY_TOKENS = 24;
/** Memory kinds that carry an always-on behavioral directive rather than a topic-bound fact. */
export const BEHAVIORAL_DIRECTIVE_KINDS = ["style", "preference", "persona"] as const;

export const RECALL_WEIGHTS = {
	importance: 0.1,
	lexical: 0.5,
	recency: 0.05,
	vector: 0.35,
} as const;

export const LOCAL_VECTOR_SEEDS = 3;
export const EMBED_BATCH_SIZE = 32;
export const EMBED_BACKFILL_DELAY_MS = 5_000;
export const EMBED_RETRY_BASE_MS = 30_000;
export const EMBED_RETRY_MAX_MS = 15 * 60_000;
export const EMBED_PROMPT_MEMORY_LIMIT = 40;
export const EMBED_PROMPT_TODO_LIMIT = 20;
export const DEFAULT_STALE_PENDING_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1_000;
export const DEFAULT_STALE_TODO_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;
export const HYGIENE_BATCH_LIMIT = 200;
export const LOW_CONFIDENCE_THRESHOLD = 0.5;

export const MEMORY_TASK_PERMISSIONS: readonly PluginPermission[] = [
	"tasks.create",
	"tasks.get",
	"tasks.list",
	"tasks.cancel",
	"tasks.watch",
];

export type MemoryRow = typeof memories.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
export type MemoryRecord = MemoryRow;

export interface MemoryCreateInput {
	readonly allowRevive?: boolean | undefined;
	readonly confidence?: number | undefined;
	readonly content?: string | undefined;
	readonly conversationId?: string | undefined;
	readonly createdBy?: "agent" | "user" | "migration" | "system" | "task" | undefined;
	readonly dedupeKey?: string | undefined;
	readonly evidence?: Record<string, unknown> | undefined;
	readonly evidenceJson?: string | undefined;
	readonly expiresAt?: string | undefined;
	readonly extractionModel?: string | undefined;
	readonly extractionPromptVersion?: string | undefined;
	readonly importance?: number | undefined;
	readonly kind: string;
	readonly pinned?: boolean | undefined;
	readonly projectId?: string | undefined;
	readonly scope: MemoryScope;
	readonly sourceActivityId?: string | undefined;
	readonly sourceConversationId?: string | undefined;
	readonly sourceEntryId?: string | undefined;
	readonly sourceMessageId?: string | undefined;
	readonly status?: MemoryStatus | undefined;
	readonly subjectUserId?: string | undefined;
	readonly summary: string;
	readonly supersedes?: readonly string[] | undefined;
	readonly visibility?: string | undefined;
}

export interface MemoryUpdateInput {
	readonly confidence?: number | undefined;
	readonly content?: string | undefined;
	readonly dedupeKey?: string | null | undefined;
	readonly expiresAt?: string | null | undefined;
	readonly id: string;
	readonly importance?: number | undefined;
	readonly kind?: string | undefined;
	readonly pinned?: boolean | undefined;
	readonly status?: MemoryStatus | undefined;
	readonly summary?: string | undefined;
	readonly supersedes?: readonly string[] | undefined;
	readonly visibility?: string | undefined;
}

export interface MemoryListFilters {
	readonly conversationId?: string | undefined;
	readonly kind?: string | undefined;
	readonly limit?: number | undefined;
	readonly offset?: number | undefined;
	readonly projectId?: string | undefined;
	readonly query?: string | undefined;
	readonly scope?: MemoryScope | undefined;
	readonly status?: MemoryStatus | undefined;
	readonly subjectUserId?: string | undefined;
}

export interface MemoryRecallInput {
	readonly allowQueryEmbedding?: boolean | undefined;
	readonly conversationId?: string | undefined;
	readonly limit?: number | undefined;
	readonly query?: string | undefined;
	readonly scopeFilter?: SQL | undefined;
}

export interface MemoryStaleExpiryOptions {
	readonly limit?: number | undefined;
	readonly pendingMaxAgeMs?: number | undefined;
	readonly todoMaxAgeMs?: number | undefined;
}

export type MemoryHygieneReason =
	| "cross_conversation_duplicate"
	| "low_confidence"
	| "stale_pending"
	| "stale_todo";

export interface MemoryHygieneCandidate {
	readonly memory: MemoryRow;
	readonly reasons: readonly MemoryHygieneReason[];
}

export interface MemoryHygieneCandidateOptions {
	readonly limit?: number | undefined;
	readonly pendingMaxAgeMs?: number | undefined;
	readonly todoMaxAgeMs?: number | undefined;
}

export interface RankedMemory {
	readonly lexical: number;
	readonly memory: MemoryRow;
	readonly recency: number;
	readonly score: number;
	readonly vector: number;
}

export interface MemoryCompactInput {
	readonly conversationId: string;
	readonly throughMessageId?: string | undefined;
}

export interface MemoryCompactOutput {
	readonly created: boolean;
	readonly memory: MemoryRow | undefined;
}

export type MemoryConsolidationResult =
	| {
			readonly status: "consolidated";
			readonly memoryId: string;
			readonly messageCount: number;
			readonly written: number;
	  }
	| {
			readonly status: "skipped" | "failed" | "dropped";
			readonly reason: string;
	  };

export interface ConsolidationCursor {
	readonly droppedBatches: number;
	readonly failedBatchKey: string | null;
	readonly failureCount: number;
	readonly pendingSince: string | null;
	readonly watermarkMessageId: string | null;
	readonly watermarkOccurredAt: string | null;
}

export interface ConsolidatedMemoryInput {
	readonly confidence: number;
	readonly content?: string;
	readonly expiresAt?: string;
	readonly importance: number;
	readonly kind: string;
	readonly operation: "ADD" | "UPDATE" | "RESOLVE" | "DELETE";
	readonly subject?: string;
	readonly summary: string;
	readonly targetKey?: string;
	readonly targetMemoryId?: string;
}

export type MemoryEmbeddingResult =
	| {
			readonly modelId?: string;
			readonly status: "ok";
			readonly vectors: readonly (readonly number[])[];
	  }
	| {
			readonly reason: string;
			readonly status: "error" | "unavailable";
	  };

export interface MemoryEmbedPendingResult {
	readonly embedded: number;
	readonly lastError?: string;
	readonly modelId?: string;
	readonly pending: number;
	readonly status: "error" | "ok" | "unavailable";
}

export interface MemoryEmbeddingStatus {
	readonly embeddingModelId?: string;
	readonly lastError: string | null;
	readonly lastErrorAt: string | null;
	readonly lastSuccessAt: string | null;
	readonly pendingRows: number;
}

export interface WarmStateSession {
	readonly chatObjectId: string | null;
	readonly id: string;
	readonly kind: string;
	readonly snapshotIsolated?: boolean;
}

/**
 * Canonical warm-state dedupe key. Ordinary chat sessions share one row per `chatObjectId`;
 * workspace sessions and sessions isolated by an applied snapshot keep a per-session row.
 */
export function warmDedupeKey(session: WarmStateSession): string {
	if (
		session.kind === "workspace" ||
		session.snapshotIsolated === true ||
		session.chatObjectId === null ||
		session.chatObjectId.length === 0
	) {
		return `warm:session:${session.id}`;
	}
	return `warm:chat:${session.chatObjectId}`;
}

export interface MemoryServiceOptions {
	readonly audit?: (entry: AuditEntry) => Promise<void>;
	readonly complete?: (
		prompt: string,
		modelId?: string,
		signal?: AbortSignal,
	) => Promise<string | undefined>;
	readonly defaultModelId?: () => Promise<string | undefined>;
	readonly extractionPrompt?: () => Promise<string>;
	readonly database: () => TsukaimaDatabase | undefined;
	readonly embed?: (texts: readonly string[]) => Promise<MemoryEmbeddingResult | undefined>;
	readonly embeddingModelId?: () => Promise<string | undefined>;
	readonly id?: () => string;
	readonly llmEnabled?: () => boolean;
	readonly logger: Logger;
	readonly onNotebookPatched?: ((event: NotebookPatchedEvent) => void) | undefined;
	readonly onPendingChanged?: (() => void) | undefined;
	readonly now?: () => Date;
	readonly policyService?: ConversationPolicyService;
	readonly tasks?: PluginTaskService;
	readonly timeZone?: string | undefined;
}

export interface ExtractionCandidate {
	readonly confidence: number;
	readonly content: string;
	readonly expiresAt?: string;
	readonly importance: number;
	readonly kind: string;
	readonly summary: string;
}

export interface EmbeddingRuntimeState {
	failures: number;
	lastError: string | null;
	lastErrorAt: string | null;
	lastSuccessAt: string | null;
}

export interface MemoryRuntimeContext {
	readonly audit: ((entry: AuditEntry) => Promise<void>) | undefined;
	readonly complete:
		| ((prompt: string, modelId?: string, signal?: AbortSignal) => Promise<string | undefined>)
		| undefined;
	readonly consolidating: Set<string>;
	readonly db: () => TsukaimaDatabase;
	readonly defaultModelId: MemoryServiceOptions["defaultModelId"];
	readonly embed:
		| ((texts: readonly string[]) => Promise<MemoryEmbeddingResult | undefined>)
		| undefined;
	readonly embeddingModelId: MemoryServiceOptions["embeddingModelId"];
	readonly embeddingState: EmbeddingRuntimeState;
	readonly extractionPrompt: MemoryServiceOptions["extractionPrompt"];
	readonly id: () => string;
	readonly llmEnabled: () => boolean;
	readonly logger: Logger;
	readonly noting: Map<string, Promise<void>>;
	readonly now: () => Date;
	readonly onMemoryMutated?: (row: MemoryRow) => Promise<void>;
	readonly onNotebookPatched?: ((event: NotebookPatchedEvent) => void) | undefined;
	readonly onPendingChanged?: (() => void) | undefined;
	readonly policyService: ConversationPolicyService | undefined;
	readonly scheduleEmbeddingBackfill: (delayMs?: number) => Promise<void>;
	readonly tasks: PluginTaskService | undefined;
	readonly timeZone: string | undefined;
}

export interface NotebookPatchedEvent {
	readonly goalId: string;
	readonly ownerId: string;
	readonly sessionId: string;
}
