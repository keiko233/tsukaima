# Scoped Memory VFS and Monolith Decomposition Specification

This specification defines the **Scoped Memory Virtual Filesystem (`Scoped Memory VFS`)** architecture, its SQLite FTS5 `trigram` indexing engine, file-native agent primitives (`mem_tree`, `mem_read`, `mem_grep`, `mem_patch`), zero-downtime dual-write migration from flat `memories` rows, and the concomitant decomposition of the memory and turn-context monoliths (`memory-service.ts`, `memory-consolidation.ts`, and `context-provider.ts`) below their archetype line budgets.

## 1. Problem Diagnosis

At baseline (`0.47.7`), Tsukaima stores long-term and warm conversational memories exclusively as flat rows in `memories` (`packages/db/src/schema/memories-and-system.ts`) managed by `apps/server/src/services/memory-service.ts` (4,242 lines) and rendered by `apps/server/src/services/context-provider.ts` (1,953 lines). Compared against `fs + docs` agent memory systems (hierarchical Markdown directories navigated with `ls`, `read`, `rg`, and surgical patches), the flat-row architecture exhibits three structural bottlenecks:

1. **$O(N)$ Unindexed Substring Scans on the Prompt Hot Path**: `MemoryService.recall()` extracts up to `MAX_QUERY_TOKENS` tokens and executes a sequential `SELECT * FROM memories WHERE ... AND (summary LIKE '%token%' OR content LIKE '%token%')` loop per token. Leading wildcards bypass `memories_content_idx`, forcing repeated full-table scans while pulling unprojected `embedding_json` text columns into memory on every candidate row.
2. **Lexical-Seed Blind Spot in Local Vector Scoring**: Because `recall()` performs zero network calls on the turn hot path, `#localVectorScores()` computes a query centroid solely from candidate rows where `lexicalScore > 0`. Queries that share zero surface substrings with stored summaries produce an empty seed set (`seeds.length === 0`) and receive zero vector score.
3. **Loss of Document Cohesion and Deterministic Addressing**: Structured multi-section knowledge—such as stage playbooks (`games/arknights/stages/cf-ex-8.md`), co-op partner habits (`coop/arknights-habits.md`), runbooks, or domain glossaries—cannot be addressed deterministically in $O(1)$ by path. Splitting one coherent playbook into isolated `fact` rows causes Top-$K$ recall truncation, loses section hierarchy, and forces full-row `supersede` churn instead of localized section patches.
4. **Monolith Concentration**: Three tightly coupled files remain pinned in `LEGACY_LINE_CEILINGS` (`tools/ops/file-budget.ts`) far above the `domain-module` 700-line hard limit (`memory-service.ts` at 4,241 lines, `context-provider.ts` at 1,953 lines, and `memory-consolidation.ts` at 720 lines).

Why Tsukaima must not expose raw host OS directories (`node:fs`) as chat memory:

- Chat sessions span multi-user IM groups, private DMs, personas, and plugins with strict cross-user isolation invariants (`docs/architecture/memory.md`).
- Memory mutations require `sharedMemoryWriteEnabled` and `memoryReviewRequired` policy enforcement, structured audit records, tombstones, and WebUI review/rollback.
- Production backups (`tools/ops/backup-drill.ts`) rely on atomic SQLite WAL checkpoints of `domain.sqlite`.

## 2. Scoped Memory VFS Architecture

`Scoped Memory VFS` provides file-native hierarchical addressing, Markdown heading slicing, FTS5 `trigram` grep, and audited surgical patching backed entirely by `domain.sqlite`.

### 2.1 Virtual Mount Table and Chroot Isolation

Every turn sees a capability-scoped virtual root namespace. Mount resolution binds the caller's session and verified participant identities before touching SQLite, making cross-tenant `../` traversal impossible by construction:

| Virtual Mount Prefix | Underlying `(scope, owner_id)` | Read Visibility | Write Policy Gate |
| --- | --- | --- | --- |
| `/global/<path>` | `('global', '_')` | Active turns when `sharedMemoryEnabled !== false` | Admin or `sharedMemoryWriteEnabled !== false` (lands `pending` when `memoryReviewRequired`) |
| `/persona/<path>` | `('persona', <boundPersonaId \| '_'>)` | Turns bound to the active persona when `sharedMemoryEnabled !== false` | Same as `/global` |
| `/user/<path>` | `('user', <callerUserId>)` | Private chats or turns with a single canonical speaker `callerUserId` | Canonical speaker `callerUserId` |
| `/users/<userId>/<path>` | `('user', <userId>)` | Verified canonical participant `<userId>` in the active conversation | Verified canonical participant `<userId>` |
| `/chat/<path>` | `('conversation', <chatKey>)` | Sessions sharing canonical `chatObjectId` (or session-isolated when snapshot-isolated) | Active conversation (`memoryEnabled !== false`) |
| `/project/<projectId>/<path>` | `('project', <projectId>)` | Authorized project/plugin contexts | Authorized project/plugin callers |

Path invariants (`vfs/paths.ts`):

- Paths normalize POSIX slashes, strip redundant `/`, require a `.md` extension (appending `.md` on file writes/reads when omitted on leaf document names, except directory listings), and cap relative `vfs_path` at `240` characters and `8` directory segments.
- Any path containing `..`, `.` segments, NUL bytes, control characters (`\u0000`–`\u001f`), backslashes, or unmounted root prefixes is rejected with a structured validation error.
- Optional `#<heading-slug-or-title>` fragments on `mem_read` address a specific Markdown H1–H4 section without loading the entire document.

### 2.2 SQLite Schema and FTS5 `trigram` Indexing

Migration `0028_scoped_memory_vfs.sql` and `packages/db/src/schema/memory-vfs.ts` introduce two durable tables and two external-content FTS5 virtual tables:

1. **`memory_vfs_nodes`**:
   - Primary key `id`, unique composite index `memory_vfs_mount_path_unique` on `(scope, owner_id, vfs_path)` for $O(1)$ B-tree path reads and prefix range scans (`vfs_path >= 'dir/' AND vfs_path < 'dir0'`).
   - `title`, `summary` (1-line TOC description), `markdown_body` (canonical UTF-8 Markdown content, capped at `64 KiB` per node), and `headings_json` (precomputed H1–H4 `{ level, title, slug, startLine, endLine }` outline).
   - Governance metadata aligned with `memories`: `kind`, `status` (`active | pending | rejected | expired | revoked`), `visibility` (`private | shared`), `pinned`, `importance`, `confidence`, `revision`, `legacy_memory_id` (unique nullable link for dual-write projection), `source_conversation_id`, `expires_at`, `revoked_at`, `created_by`, `created_at`, `updated_at`.
2. **`memory_vfs_revisions`**:
   - Append-only audit trail recording `(id, node_id, revision, operation, actor_kind, actor_id, source_conversation_id, summary, diff_preview, previous_body, created_at)` on every create, patch, or delete/revoke operation.
3. **`memory_vfs_fts` & `memories_fts` (`USING fts5(..., tokenize = 'trigram')`)**:
   - External-content FTS5 virtual tables synchronized automatically via `AFTER INSERT`, `AFTER UPDATE`, and `AFTER DELETE` SQLite triggers on `memory_vfs_nodes` and `memories`.
   - SQLite's built-in `trigram` tokenizer indexes every 3-character Unicode sequence (covering 3+ character CJK phrases, stage codes like `CF-EX-8`, identifiers, and case-insensitive ASCII substrings) in sub-millisecond BM25 queries.
   - Queries containing only 1–2 character tokens (for example single-character CJK operator names like `黍` or 2-character terms like `胃疼` / `减肥`) transparently fall back to a scope-indexed B-tree scan on `(scope, owner_id)` so short CJK terms retain 100% recall parity.

### 2.3 File-Native Agent Primitives (`apps/server/src/plugins/memory/`)

The built-in `memory` plugin retains all four existing tools (`memory.recall`, `memory.save`, `memory.update`, `memory.forget`) for full backwards compatibility and registers four eager file-native VFS tools (`surface: "chat"` / non-workspace, gated by `resolveMemoryTool`):

| Canonical ID | Model Short Name | Permission | Behavior |
| --- | --- | --- | --- |
| `memory.tree` | `mem_tree` | `memory.read` | Lists virtual directories and `.md` files under a mount prefix (`/`, `/global`, `/chat`, `/user`) with revision, line count, `[pinned]` badge, and 1-line `summary`. |
| `memory.read` | `mem_read` | `memory.read` | Reads a virtual Markdown file in $O(1)$ by path, supporting `#heading` section extraction and `startLine` / `endLine` windowing with 1-based line numbers. |
| `memory.grep` | `mem_grep` | `memory.read` | Searches permitted VFS mounts via FTS5 `trigram` BM25 + 1–2 char CJK fallback, returning `path:line: snippet` hits grouped by file. |
| `memory.patch` | `mem_patch` | `memory.write` | Mutates a virtual Markdown file via `create`, `overwrite`, `append`, `replace_text` (exact `oldText` → `newText` check), `replace_section` (by `#heading`), or `delete` (tombstone), enforcing `sharedMemoryWriteEnabled` / `memoryReviewRequired` and appending a `memory_vfs_revisions` row. |

`packages/core/src/run-hooks.ts` classifies `mem_*` alongside `memory_*` / `memory.*` as silent background memory operations so mid-turn lookups never trigger redundant conversational preambles.

### 2.4 Prompt Turn-Context Directory Manifest

During prompt assembly (`DrizzleContextProvider`), when active VFS documents exist for the conversation's permitted mounts, turn context renders a compact **Memory VFS directory index** (bounded to `1,200` characters inside the memory budget) listing virtual paths and summaries alongside warm state and top recalled entries. Agents can immediately `mem_read` exact playbooks or `mem_patch` existing files in place instead of creating duplicate flat rows.

## 3. Dual-Write Sync and Legacy Migration Plan

Migration is **non-destructive, idempotent, and dual-compatible**:

1. **Schema & FTS5 Backfill (`0028_scoped_memory_vfs.sql`)**:
   - Creates `memory_vfs_nodes`, `memory_vfs_revisions`, `memory_vfs_fts`, and `memories_fts`.
   - Rebuilds `memories_fts` over all pre-existing `memories` rows inside the migration transaction.
   - Deterministically projects active/pending non-expired `memories` rows into `memory_vfs_nodes` using stable paths (`state/warm-state.md` for `warm:*` summaries; `<kind-dir>/<slug>-<shortId>.md` for durable facts, preferences, glossary, people, and todos) and rebuilds `memory_vfs_fts`.
2. **Runtime Dual-Write Synchronization**:
   - Mutations through `MemoryService` (`create`, `update`, `approve`, `reject`, `revoke`, `pin`, `expireDue`, `expireStalePendingAndTodos`, `#writeWarmState`, `#writeConsolidatedMemories`, and hygiene merges/supersedes) synchronously upsert or tombstone their corresponding `memory_vfs_nodes` projection (`legacy_memory_id = memory.id`).
   - Direct document writes via `mem_patch` persist into `memory_vfs_nodes` (and synchronize a companion `memories` summary row when creating/updating active notes so WebUI Admin → Memories review queues, hygiene sweeps, and embedding jobs see VFS-authored documents seamlessly).

## 4. Monolith Decomposition and File-Budget Ratchet Plan

All new and refactored files must obey `docs/specs/module-decomposition-and-file-budget.md` (`domain-module` soft warning `500`, hard limit `700`; `contract-or-schema` soft warning `350`, hard limit `550`) and remove three legacy monolith entries from `LEGACY_LINE_CEILINGS` in `tools/ops/file-budget.ts`:

1. **`apps/server/src/services/memory-service.ts` (4,241 lines → `< 400` lines)** & **`memory-consolidation.ts` (720 lines → `< 450` lines)**:
   - `services/memory/types.ts`: Domain interfaces, constants, and structural ports.
   - `services/memory/tokenizer-scoring.ts`: CJK/ASCII tokenization, FTS5 trigram query builder, dedupe keys, lexical/vector/recency scoring, expiry inference, and heuristic/LLM candidate parsing.
   - `services/memory/consolidation-prompt.ts`: Prompt assembly and raw LLM JSON parsing extracted from `memory-consolidation.ts`.
   - `services/memory/crud-repository.ts`: Row CRUD, review state transitions, dedupe/contradiction supersede, ownership checks, and audit logging.
   - `services/memory/recall-engine.ts`: FTS5 `trigram`-accelerated hybrid `recall()`, `recordSearch()`, `behavioralDirectives()`, `recallAnsweredQuestions()`, and `warmState()`.
   - `services/memory/hygiene-and-expiry.ts`: Scheduled due/stale sweeps and operator data-hygiene audit/merge/supersede/revoke operations.
   - `services/memory/consolidation-apply.ts`: Identity index anchoring, warm-state persistence/reconciliation, and Mem0 candidate conflict application.
   - `services/memory/consolidation-runner.ts`: Activity debouncing, watermark cursors, failure drop accounting, and `extractForConversation()`.
   - `services/memory/embedding-worker.ts`: Background embedding backfill, status accounting, and exponential retry backoff.
   - `services/memory/vfs/{paths,markdown,store}.ts`: Scoped Memory VFS path chroot resolver, Markdown heading AST/patcher, and SQLite/FTS5 store.
2. **`apps/server/src/services/context-provider.ts` (1,953 lines → `< 480` lines)**:
   - `services/context/types.ts`: Option contracts, constants, and structural helper types.
   - `services/context/admin-and-policy.ts`: Admin capability text, OneBot admin directives, and system policy switch rendering.
   - `services/context/session-and-messages.ts`: Session/participant lookup, recent message loading, observation window rendering, and speaker extraction.
   - `services/context/memory-formatter.ts`: Scope filter construction, tiered warm-state + VFS directory TOC + hybrid memory collection, and budgeted formatting.
   - `services/context/enrichment-and-style.ts`: Cross-session continuity, QA consistency, participation guidance, sticker hints, and anti-repetition checks.
3. **`apps/server/src/plugins/memory.ts` (639 lines → `< 120` lines)**:
   - `plugins/memory/{auth-guard,legacy-tools,vfs-tools}.ts` behind `plugins/memory.ts`.

## 5. Acceptance Criteria

1. `migrateDomainDatabase()` creates `memory_vfs_nodes`, `memory_vfs_revisions`, `memory_vfs_fts`, and `memories_fts`, backfills existing `memories` rows, and passes `PRAGMA integrity_check`.
2. `mem_tree`, `mem_read` (full path, `#heading` slice, and line range), `mem_grep` (3+ char CJK/ASCII FTS5 `trigram` and 1–2 char CJK fallback), and `mem_patch` (`create`, `overwrite`, `append`, `replace_text`, `replace_section`, `delete`) enforce all conversation/group scope and review policies and reject every path-traversal attempt.
3. `MemoryService.recall()` uses `memories_fts` for 3+ character tokens with zero hot-path network calls while preserving 100% pass rate on all existing memory, context-provider, and Batch 5 acceptance suites.
4. `apps/server/src/services/memory-service.ts`, `apps/server/src/services/memory-consolidation.ts`, and `apps/server/src/services/context-provider.ts` are all reduced below 700 lines (with every new module also below 700 lines) and removed from `LEGACY_LINE_CEILINGS` in `tools/ops/file-budget.ts`.
5. `bun run check` (`check:version`, `check:budget`, `lint`, `format:check`, `typecheck`, `test`) and `bun run check:secrets` pass cleanly with zero warnings or errors.
