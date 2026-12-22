# Tiered Memory (L0/L1/L2) and Lossless Harness Compaction Specification

- Status: Accepted
- Baseline: `v0.67.2` (`f787922`)
- Owner: `@tsukaima/db`, `@tsukaima/core`, `@tsukaima/sdk`, `@tsukaima/server`
- Related specs: [Memory Context](memory-context.md), [Scoped Memory VFS](scoped-memory-vfs.md), [Goal Notebook Memory](goal-notebook-memory.md), [Goal Execution Surface](goal-execution-surface.md), [Realtime Co-Pilot and Live Interactions](realtime-copilot-and-live-interactions.md), [Module Decomposition and File Budget](module-decomposition-and-file-budget.md)
- Related ADRs: [ADR 0010](../adrs/0010-tanstack-ai-harness.md), [ADR 0011](../adrs/0011-goal-execution-surface.md), [ADR 0012](../adrs/0012-goal-notebook-memory.md), [ADR 0013](../adrs/0013-tiered-episode-vfs-memory.md)

## 1. Motivation & Non-Goals

### 1.1 Motivation

After `ADR 0012`, Tsukaima provides hierarchical Markdown VFS mounts (`memory_vfs_nodes`), trigram FTS5, and write-chrooted Goal notebooks, yet four operational gaps remain:

1. **Lossy compaction discards ground truth**: When chat or Goal turns compact or prune `harness_log_entries` (`seq <= snapshot_seq`), oversized tool payloads and exact error strings are lost, impairing Flash-tier defaults (`deepseek-v4.1-flash-1214`, `hy4flash-free`).
2. **Single-tokenizer & pseudo-vector recall gap**: `memory_vfs_fts` uses `trigram` exclusively (missing English morphological stemming via `porter unicode61`), and `recall-engine.ts` previously computed centroid vectors from the top-3 lexical hits without embedding the query.
3. **L0 budget starvation**: `turn-renderer.ts` previously allowed `observation` to consume `75%` of `DEFAULT_TURN_BUDGET_CHARS = 6_000`, which could leave `< 400` chars for memory and drop `VFS_TOC_HEADER`.
4. **Disconnected surfaces**: Realtime Duplex (`duplex-prompt-harness.ts`) lacked a scope-frozen L0 `<memory-snapshot>` and session-close transcript archival, while Goal completions lacked an episode-verified `/projects/goal-<notebookKey>/outcome-summary.md` fallback.

### 1.2 Non-Goals

- **No external vector database**: Single-file `bun:sqlite` WAL (`domain.sqlite`) remains the sole durable store.
- **No surface tool leakage**: `workspace`, `coding`, `maintenance`, and `realtime` never receive `episode_search` or `episode_read`; ordinary `chat` and `goal` never receive coding execution tools.
- **No LLM or network embedding calls on hot prompt renders or Realtime Duplex setup**: Prompt rendering (`renderMemories`) and `buildRealtimeMemorySnapshot` execute with `0` LLM calls and `0` network embedding requests.
- **No edits to applied migrations**: `0000`–`0032` remain immutable; schema additions land in migrations `0033` and `0034`.

## 2. Unified L0 / L1 / L2 Tiered Memory Architecture

| Tier | Durable / Runtime Store | Latency Target | Purpose | Mutability |
| --- | --- | --- | --- | --- |
| **L0** | `L0ManifestCache` + reserved `turn-renderer` floor | `< 2ms` (`< 15ms` Duplex snapshot) | Hot VFS TOC manifest & frozen Realtime `<memory-snapshot>` | Revision-invalidated cache |
| **L1** | `memory_vfs_nodes` + `memory_vfs_chunks` + `memories` | `< 10ms` lexical / `<= 60ms` hybrid | Bi-temporal Markdown VFS wiki + section `Float32` embeddings | Atomic `database.transaction()` |
| **L2** | `memory_episodes` + dual FTS5 (`trigram` + `porter`) | `< 15ms` search / `< 5ms` slice read | Lossless credential-redacted episode & tool-output archive | Append-only + tombstones |

### 2.1 L2 Lossless Episode Archive (Migration `0033`)

- **Schema (`packages/db/src/schema/memory-episodes.ts`)**:
  - `memory_episodes`: `id`, `conversation_id` (`ON DELETE CASCADE`), `harness_log_id`, `seq_start`, `seq_end`, `surface` (`"chat" | "goal" | "realtime"`), `scope` (`"user" | "conversation" | "project"`), `owner_id`, `subject_user_id` (`ON DELETE CASCADE`), `role_summary`, `tool_name`, `content_text` (credential-redacted UTF-8 capped at `64 KiB`), `content_sha256`, `char_count`, `occurred_at`, `archived_at`, `status` (`"active" | "tombstoned"`), `revoked_at`, `metadata_json`.
  - Partial unique index `memory_episodes_log_seq_unique` on `(harness_log_id, seq_start, seq_end) WHERE harness_log_id IS NOT NULL` ensures idempotent archival.
  - Dual external-content FTS5 virtual tables (`memory_episodes_fts_trigram` and `memory_episodes_fts_porter`) synchronized via active-only `INSERT`, `UPDATE`, and `DELETE` triggers so tombstoned or cascade-deleted rows vanish from both FTS5 indexes immediately.
- **Pre-Prune Archival & Constructive Tool Isolation**:
  - `compactHarnessHistory` invokes `EpisodeArchiverPort.archiveBeforePrune` prior to deleting `seq <= snapshot_seq` rows; if archival throws, pruning aborts without data loss. `workspace` and `coding` logs are never archived into user/project episodes.
  - `memory.episode_search` (`episode_search`) and `memory.episode_read` (`episode_read`) require `memory.read`, enforce `goal-lineage.ts` / `session-ownership.ts` scopes, wrap slices in `<untrusted-episode-log ...>`, and are listed in `RESERVED_CHAT_GOAL_ONLY_TOOL_NAMES` so `filterToolsForSurface`, `assertSurfaceToolIsolation`, and `SurfaceToolAssembler` exclude them from `workspace`, `coding`, `maintenance`, and `realtime`.

### 2.2 L1 Bi-Temporal Transactional Scoped VFS & Hybrid Recall (Migration `0034`)

- **Bi-Temporal Columns & Section Chunks (`packages/db/src/schema/memory-vfs.ts`)**:
  - `memory_vfs_nodes` gains `valid_from`, `valid_until`, `superseded_by_id`, and `source_episode_ids_json` (verified against active in-scope `memory_episodes` rows inside the write transaction).
  - `memory_vfs_chunks` stores heading-aware Markdown sections (`(node_id, chunk_index)` unique, `ON DELETE CASCADE`) with little-endian `Float32` `embedding_blob` vectors populated by `embedPendingChunks`.
  - `patchVfsDocument` runs legacy `memories` upsert, `memory_vfs_nodes` optimistic-lock write, `memory_vfs_revisions` append, `syncNodeChunksTx`, citation verification, and optional `supersedeVfsNodeTx` inside a single synchronous `database.transaction()`.
  - Relative temporal expressions (`tomorrow`, `next week`, `昨天`, `明天`, `下周`, etc.) are normalized against the session reference date via `normalizeRelativeTemporalAnchors`.
- **Bounded `60ms` Query Embedding + `RRF (k = 60)`**:
  - Explicit `memory_recall` searches (`recordSearch` -> `allowQueryEmbedding: true`) embed the query via `embedQueryWithBudget` (`60ms` `Promise.race` with timer cleanup + 64-entry LRU cache), compute `Float32` chunk cosine similarity over temporally valid (`valid_until IS NULL OR valid_until > now`) nodes, and fuse lexical, trigram FTS5, and dense rankings via Reciprocal Rank Fusion (`k = 60`).
  - Timeout or unconfigured embedding providers degrade in `0ms` to lexical + FTS5 scoring with zero thrown errors. Hot prompt rendering (`allowQueryEmbedding !== true`) performs `0` network embedding calls.

### 2.3 L0 Budget Floor & Hot Manifest Cache

- `turn-renderer.ts` reserves `MIN_L0_MEMORY_FLOOR_CHARS = 1_600` (scaling proportionally at `35%` when `totalBudget < 4_500`) whenever memory/VFS entries exist, capping `observation` at `totalBudget - floor` (`4_400` at `6_000` budget) while spilling back the full `75%` (`4_500`) when memory is empty.
- `memory-tier-renderer.ts` reserves `VFS_TOC_HEADER` plus the first VFS entry ahead of long-term recall whenever `memoryBudget >= 400`.
- `L0ManifestCache` caches per-`(scope, ownerId)` data with monotonic revision stamps invalidated synchronously on VFS writes and memory revocations.

## 3. 3-Tier Lossless Compaction & Multi-Surface Integration

1. **Stage A (Archive)** -> `EpisodeStorePort.archiveEntries` persists messages before eviction/compaction.
2. **Stage B (Zero-LLM Microcompaction)** -> `microcompactToolPayloads` collapses tool payloads `> 1_200` chars older than `keepRecentMessages = 6` (`keepRecentToolTurns = 2`) into deterministic `[Archived tool output (<tool>, <chars> chars, sha256:<hash>) -> episode:<ref>...]` pointers; if total tokens drop below `compaction.triggerTokens`, Stage C LLM summarization is skipped completely.
3. **Stage C (Circuit-Broken Summary)** -> `CompactionCircuitBreaker` (`MAX_CONSECUTIVE_COMPACTION_FAILURES = 3` per `(threadId, epoch)`) trips after 3 consecutive summarization failures and falls back to deterministic pointer-preserved tail truncation.
4. **Realtime Co-Pilot & Goal Surface**:
   - `RealtimeSessionManager` freezes a pre-prompt `AuthChain` and passes it to `RealtimeSessionPromptResolver` so `buildRealtimeMemorySnapshot` injects a `<= 1_500`-char XML-escaped `<memory-snapshot scope="frozen" untrusted="true">` block, while `RealtimeCoordinator` archives closed session transcripts via `archiveRealtimeTranscript`.
   - `PostGoalConsolidator` writes chrooted, idempotent `/projects/goal-<notebookKey>/outcome-summary.md` entries cross-referencing verified `sourceEpisodeIds` upon terminal Goal transitions (`completed`, `failed`, `cancelled`).

## 4. Stacked 4-PR Rollout & Verification Matrix

| PR | Branch | Verification Suites |
| --- | --- | --- |
| **PR 1** | `feat/memory-pr1-l2-episode-archive` | `packages/db/src/migration.test.ts`, `packages/core/src/harness/harness-foundation.test.ts`, `apps/server/tests/memory-episodes.test.ts` |
| **PR 2** | `feat/memory-pr2-l1-bitemporal-hybrid-recall` | `packages/db/src/migration.test.ts`, `apps/server/tests/memory-bitemporal-hybrid-recall.test.ts`, `apps/server/tests/memory-vfs.test.ts` |
| **PR 3** | `feat/memory-pr3-l0-budget-and-microcompaction` | `apps/server/tests/l0-budget-and-cache.test.ts`, `packages/core/src/harness/microcompact.test.ts`, `apps/server/tests/memory-context.test.ts` |
| **PR 4** | `feat/memory-pr4-realtime-snapshot-and-goal-consolidator` | `apps/server/tests/realtime-memory-snapshot.test.ts`, `apps/server/tests/post-goal-consolidator.test.ts`, `apps/server/tests/duplex-prompt-harness.test.ts` |
