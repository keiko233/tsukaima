# ADR 0013: Tiered L0/L1/L2 Episode Archive, Bi-Temporal Scoped VFS, and Lossless Harness Compaction

- Status: Accepted
- Date: 2026-12-21
- Related: [ADR 0010](0010-tanstack-ai-harness.md), [ADR 0011](0011-goal-execution-surface.md), [ADR 0012](0012-goal-notebook-memory.md), [Tiered Memory and Lossless Harness Spec](../specs/tiered-memory-and-lossless-harness.md), [Scoped Memory VFS Spec](../specs/scoped-memory-vfs.md), [Goal Notebook Memory Spec](../specs/goal-notebook-memory.md), [Realtime Co-Pilot Spec](../specs/realtime-copilot-and-live-interactions.md)

## Context

Tsukaima's memory stack after `v0.67.2` combines flat `memories` rows, the hierarchical Markdown `Scoped Memory VFS` (migration `0028_scoped_memory_vfs.sql`), and Goal read lineage / write-chrooted notebooks (migration `0032_goal_notebook_key.sql`). Four empirical and architectural constraints drive the redesign:

1. **Empirical benchmark evidence (2025-2026)**: Clavia Labs' `agent-memory-benchmarks` report that `raw SQLite + FTS5` achieved **85.7% accuracy at $4.73** on DolphinBench versus **70.7% at $96.21** for Mem0, and that a `log+wiki` consolidation loop lifted Flash- and Mid-tier models by **+0.118 to +0.227**. Introducing an external vector database (Qdrant, Milvus, or Postgres/pgvector) breaks Tsukaima's single-file `domain.sqlite` WAL backup invariant (`tools/ops/backup-drill.ts`) without beating indexed SQLite + structured Markdown.
2. **Bilingual (`zh-cn` / `en`) lexical recall gap**: Existing `memory_vfs_fts` and `memories_fts` tables use `tokenize = 'trigram'` exclusively. Trigram indexes excel at 3+ character CJK phrases and identifiers, but lack English morphological stemming (`porter unicode61`).
3. **Flash-tier default models and latency ceilings**: Tsukaima runs Flash-tier models by default (`deepseek-v4.1-flash-1214`, `hy4flash-free`) and serves Realtime Duplex (`gemini-live-duplex-1`) under a `4,500ms` tool ceiling with zero tolerance for blocking LLM calls during session setup. Lossy transcript compaction discards exact IDs and tool errors that Flash-tier models cannot reconstruct from prose summaries.
4. **Budget starvation and strict 4-surface isolation**: `turn-renderer.ts` previously allowed `observation` to consume `75%` of `6,000` chars, starving `memory-tier-renderer.ts` below `400` chars and dropping `VFS_TOC_HEADER`. Simultaneously, `surface-isolation.ts` lacked a constructive `chat`+`goal`-only boundary because `surface: "both"` passed `filterToolsForSurface(..., "workspace")`.

## Decision

Adopt a unified **L0 / L1 / L2 Tiered Memory Architecture** and **3-Tier Lossless Harness Compaction Pipeline** inside `domain.sqlite` (WAL mode) with zero new external services:

1. **L2 Lossless Episode Archive (migration `0033`)**: Persist secret-redacted, `64 KiB`-capped episode transcripts and tool outputs in `memory_episodes` indexed by dual external-content FTS5 tables (`memory_episodes_fts_trigram` and `memory_episodes_fts_porter`), exposed strictly on `chat` and `goal` surfaces via read-only `episode_search` and `episode_read` tools wrapped in `<untrusted-episode-log>`.
2. **L1 Bi-Temporal Transactional Scoped VFS & Bounded Hybrid Recall (migration `0034`)**: Extend `memory_vfs_nodes` with `valid_from`, `valid_until`, `superseded_by_id`, and `source_episode_ids_json`; add `memory_vfs_chunks` storing Markdown section slices with little-endian `Float32` embedding blobs inside a single atomic `database.transaction()`; fuse lexical BM25 and dense cosine rankings via `RRF (k = 60)` under a `60ms` query-embedding timeout on active `memory_recall` searches while keeping prompt-render hot paths at `0` network embedding calls.
3. **L0 Hot Manifest Cache & Reserved Turn-Renderer Budget Floor**: Reserve `MIN_L0_MEMORY_FLOOR_CHARS = 1_600` (scaling proportionally for small test budgets and spilling back to `observation` when memory is empty) and cache revision-stamped L0 manifests via `L0ManifestCache`.
4. **3-Tier Lossless Harness Compaction**: Stage A archives active messages to L2 before eviction; Stage B deterministically microcompacts bulky tool payloads (`> 1_200` chars older than `keepRecentMessages = 6`) into `[Archived tool output -> episode:...]` pointers and skips Stage C when tokens drop below `triggerTokens`; Stage C guards LLM summarization with a 3-strike `CompactionCircuitBreaker`.
5. **Realtime Co-Pilot & Post-Goal Integration**: Inject a frozen-`AuthChain` L0 `<memory-snapshot>` (`<= 1_500` chars, `0` LLM calls) into `duplex-prompt-harness.ts`, archive closed Realtime transcripts to L2, and write chrooted `/projects/goal-<notebookKey>/outcome-summary.md` entries via `PostGoalConsolidator` upon terminal Goal transitions.

## Consequences

- Flash-tier models retain lossless access to historical IDs, tool errors, and bilingual `zh-cn`/`en` facts without external vector-DB operational complexity.
- Prompt-cache prefix stability improves through Stage B microcompaction and L0 manifest caching, while Realtime Duplex setup remains synchronous/fast with zero LLM calls.
- Two generated Drizzle migrations (`0033_memory_episodes_l2.sql` and `0034_bitemporal_vfs_hybrid_recall.sql`) extend `domain.sqlite` while leaving migrations `0000`-`0032` immutable.
