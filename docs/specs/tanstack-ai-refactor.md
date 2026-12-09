# TanStack AI Refactor Architecture Specification

This document defines the architecture, package boundaries, data model, runtime invariants, and incremental PR plan for replacing `@earendil-works/pi-*` (`pi-durable`, `pi-coding-agent`, `pi-ai`, `chord`) with the TanStack AI stack across Tsukaima.

## 1. Pinned Dependency Matrix

Because `@tanstack/ai-harness` is `0.x`, every TanStack AI package is pinned to an exact version in workspace `package.json` files:

| Package | Exact Version | Workspace Consumers | Role |
| --- | --- | --- | --- |
| `@tanstack/ai` | `1.12.0` | `core`, `coding`, `server`, `web`, `plugins/acp` | Core `chat()`, `toolDefinition()`, AG-UI `StreamChunk`, `BaseTextAdapter`, `fakeText` |
| `@tanstack/ai-harness` | `0.8.0` | `core`, `coding`, `server`, `web` | `defineHarness`, `createHarnessHost`, `createHarnessHandler` (SSE), `createHarnessClient`, `createSessionView` |
| `@tanstack/ai-persistence` | `1.2.0` | `core`, `coding`, `server` | `LogStore`, `SessionIndexStore`, `MetadataStore`, `defineAIPersistence`, conformance testkit |
| `@tanstack/ai-compaction` | `1.1.0` | `core`, `server` | `withCompaction`, `summarizeOldest`, `clearToolResults`, `composeStrategies` |
| `@tanstack/ai-openai` | `1.3.0` | `core` | `OpenAICompatibleChatAdapter`, `OpenAICompatibleResponsesAdapter`, OpenAI adapter |
| `@tanstack/ai-anthropic` | `1.3.1` | `core` | Anthropic text adapter |
| `@tanstack/ai-gemini` | `1.4.1` | `core` | Gemini text adapter |
| `@tanstack/react-store` | `0.11.4` | `web` | React selector bindings for `SessionView.store` (`@tanstack/store`) |

### Bun + TanStack AI PoC Verification Summary

Verified empirically on Bun `1.4.4` before schema/contract freeze:

1. **Multi-client same `threadId`**: Server-side `host.open(harness, { threadId })` (IM / OneBot) and HTTP `createHarnessClient` + `createSessionView` (WebUI) sharing the same `threadId` receive ordered push-based AG-UI events (`RUN_STARTED`, `TEXT_MESSAGE_*`, `TOOL_CALL_START/ARGS/END/RESULT`, `RUN_FINISHED`) with zero polling and zero lost tool calls.
2. **Mid-turn `steer` & `followUp`**: `session.send(msg, { mode: "steer" })` joins an active turn before its next model call; `mode: "followUp"` queues cleanly.
3. **Graceful recoverable restart**: `host.close({ recoverable: true })` aborts in-flight work with `SHUTDOWN_REASON` without writing a terminal settlement, flushes the log, and releases ownership with `wakeAt = now` (`wakeInMs = 0`). The next process calling `host.resumePending({ harnesses })` immediately claims the orphaned log (`reason: "wake"`), closes interrupted `replay: "never"` tool calls safely, and completes the turn.
4. **Operation handle note**: `session.send(...)` returns a thenable `Operation` (not a raw `Promise` with `.catch()`). Callers detaching errors must wrap with `Promise.resolve(op).catch(...)`.
5. **Signed media secret**: `createHarnessHandler` requires an explicit `media: { secret }` (minimum 32 UTF-8 bytes) so signed URLs remain deterministic across restarts and emit no startup warning.

---

## 2. Root-Cause Eradication Map

| Confirmed Root Cause | Legacy Failure Mode | TanStack AI Target Fix |
| --- | --- | --- |
| **1a. Polling mutable `pi.live` snapshots** | `setInterval` polling + 4-layer timeline reconstruction (`LiveRunTimeline`, `LiveRunCache`, `live-run-store.ts`, `conversation-timeline.ts`) dropped fast tools and flickered on settlement. | Server-authoritative append-only `LogStore` + push AG-UI SSE (`createHarnessHandler` with `Last-Event-ID`) + `createHarnessClient` + `createSessionView` (`@tanstack/react-store`). Delete all 4 reconstruction layers in PR 5. |
| **1b. Malformed OpenAI-compatible `tool_calls` fragments** | `packages/core/src/openai.ts` synthesized `id: "tool-call-1", name: ""`, failing `toolName: z.string().min(1)` and silently dropping SSE deltas. | Migrate to `@tanstack/ai-openai/compatible` (`OpenAICompatibleChatAdapter` already skips unstarted/nameless calls and natively extracts `delta.reasoning_content` / `delta.reasoning` / `delta.reasoning_text`) + add strict stream sanitizer dropping any empty/whitespace `toolCallName` or `toolCallId`. |
| **2. Dual runtime & 3-database split** | `pi-durable` (`durable.sqlite`) for chat + `pi-coding-agent` (JSONL) for workspace alongside `domain.sqlite` and `cache.sqlite`. | Consolidate runtime state into 6 Drizzle tables inside `domain.sqlite` (`packages/db`). Run both `tsukaima/chat` and `tsukaima/workspace` on a single `HarnessHost` while strictly enforcing tool-surface isolation. |
| **3. MCP <-> MediaStore boundary split** | Models opened coding sandboxes to convert `mediaId` to local paths; MCP-generated local image files were not ingested into `MediaStore`, causing OneBot `1200` errors and infinite loops. | Extend `PluginMediaApi` with host-governed `stageToTempFile(mediaId)` and `storeFromLocalFile(path, meta)`. Wire MCP plugin tool bridge to auto-stage `mediaId` arguments and auto-ingest MCP image blocks and output file paths into `MediaStore`, returning canonical `mediaId`s directly. |
| **4. Unicode Emoji leakage in IM chat** | Soft system-prompt prohibition was diluted over long tool chains and sticker instructions; outbound path lacked a deterministic filter. | Strengthen prompt distinction (stickers via tool vs. zero Unicode emoji) + enforce deterministic `sanitizeOutboundEmojiText` / `sanitizeOutboundEmojiParts` across final replies, streaming line flushes, mid-turn narration, fast-lane interjections, and direct channel send tools (`OutboundService` / `onebot-napcat.send`), governed by `ConversationPacingPolicy.emojiPolicy` (default `"forbid"`). |

---

## 3. Package Boundaries & Ownership

Preserving `AGENTS.md` workspace boundaries:

- `packages/db`: Single source of truth for Drizzle SQLite schema and generated migrations. Owns the 6 new `harness_*` tables (`harnessLogs`, `harnessLogEntries`, `harnessLogOffers`, `harnessHosts`, `harnessSessionIndex`, `harnessMetadata`). Never edit applied migrations.
- `packages/contracts`: Single source of truth for RPC/policy/domain Zod schemas. Adds `outboundEmojiPolicySchema`, `ConversationPacingPolicy.emojiPolicy` (default `"forbid"`), and `packages/contracts/src/harness.ts` (harness surfaces, endpoints, emoji sanitization result contracts, and MCP media bridge contracts).
- `packages/sdk`: Extends `PluginMediaApi` with optional host-governed `stageToTempFile` and `storeFromLocalFile` methods, keeping filesystem boundaries strictly host-enforced.
- `packages/core`:
  - `src/emoji-guard.ts`: Pure deterministic Unicode Emoji detector and sanitizer for text and `MessagePart[]`.
  - `src/harness/types.ts` & `src/harness/index.ts`: Shared Harness Host, Persistence, Model Adapter, Tool Registration (with surface-isolation guards), MCP Media Bridge, Conversation Host, and Workspace Runner interfaces.
  - (PR 2) `src/persistence/`: Drizzle SQLite `LogStore`, `SessionIndexStore`, `MetadataStore` implementations + `@tanstack/ai-persistence` conformance tests.
  - (PR 2) `src/adapters/`: TanStack AI adapters for OpenAI-compatible (Chat + Responses + malformed tool_call defense), Anthropic, Gemini, and deterministic `fakeText` wrapper.
  - (PR 2) `src/compaction/`: `@tanstack/ai-compaction` wiring using Tsukaima's `chat-compaction` prompt.
  - (PR 4) `src/harness/chat-host.ts`: `TanStackConversationHost` replacing `PiDurableConversationHost` while preserving activity windows, busy arbitration, steer/follow-up/interrupt, reply gate/lurk, prompt hooks, pacing, `tool_search`, and restart recovery.
- `packages/coding`:
  - (PR 3) `src/tanstack-workspace-runner.ts`: Replaces `pi-workspace-runner.ts` using `@tanstack/ai-harness` + 4 governed `toolDefinition`s (`read`, `edit`, `write`, `bash`) built directly on existing `SandboxExecutor` and `assertSafeWorktreePath`.
- `plugins/mcp`:
  - (PR 2) Automatic MCP <-> MediaStore closed-loop bridge for both inbound `mediaId` staging and outbound image/file ingestion.
- `plugins/acp`:
  - (PR 2) Migrate ACP model port to TanStack AI `BaseTextAdapter`.
- `apps/server`:
  - Lifecycle wiring in `apps/server/src/lifecycle.ts`.
  - (PR 2) Wire `stageToTempFile` and `storeFromLocalFile` in `createPluginMediaBridge` (`apps/server/src/services/plugin-media.ts`) with TTL temp-dir cleanup and allowlisted directory validation.
  - (PR 4) Enforce deterministic Emoji Guardrail across `ReplyDispatcher`, `OutboundService`, streaming line flush, narration, and fast-lane interjections.
  - (PR 5) Mount authenticated `createHarnessHandler` routes (`/api/harness/chat/*` and `/api/harness/workspace/*`) behind Better Auth session checks; retire `LiveRunTimeline` and `LiveRunCache`.
- `apps/web`:
  - (PR 5) Switch session timeline and live streaming to `createHarnessClient` + `createSessionView` + `@tanstack/react-store`; remove `live-run-store.ts`; update `en.json` and `zh-cn.json`.

---

## 4. Drizzle SQLite Persistence Model (`packages/db`)

All TanStack AI persistence lives in `domain.sqlite` under six `harness_*` tables:

```text
harness_logs (log_id PK, harness, first_seq, head_seq, epoch, owner_id, expires_at,
              released, wake_at, affinity, deleted, next_offer_order,
              snapshot_seq, snapshot_version, snapshot_state_json, updated_at)
  ├── harness_log_entries (log_id FK, seq, record_json)          PK(log_id, seq)
  └── harness_log_offers  (log_id FK, input_id, offer_order,
                           offered_at, record_json, consumed)    PK(log_id, input_id)

harness_hosts             (host_id PK, expires_at)
harness_session_index     (tenant_id, thread_id, harness, title, parent_thread_id,
                           parent_tool_call_id, members_json, usage_json,
                           metadata_json, pinned, archived, revision,
                           created_at, updated_at)               PK(tenant_id, thread_id)
harness_metadata          (namespace, key, value_json, revision,
                           updated_at)                           PK(namespace, key)
```

### Critical Store Invariants (for PR 2 implementation)

1. **Monotonic epoch across `deleteLog`**: `deleteLog` deletes child `harness_log_entries` and `harness_log_offers` rows and resets `first_seq = 1, head_seq = 0, released = 1, wake_at = null, affinity = null, deleted = 1, snapshot_* = null` while **keeping the `harness_logs` row and its `epoch`**. Every fenced write fails with `OwnershipLostError` and `offerInput` returns `"deleted"` until the next `acquireOwnership` increments `epoch` and sets `deleted = 0`.
2. **Atomic compare-and-append**: `append` runs in a single SQLite `BEGIN IMMEDIATE` transaction checking: (1) ownership fence (`epoch` + `!deleted` + `!released`, or `NO_OWNER_EPOCH` when unowned), (2) `seq === head_seq + 1` (else `LogConflictError`), (3) every ID in `consumes` exists with `consumed = 0` (else `TypeError`), (4) JSON serializability, then inserts entries, advances `head_seq`, and marks offers `consumed = 1`.
3. **Never-repeating revisions**: `harness_session_index.revision` and `harness_metadata.revision` use a monotonic/UUID revision token so a deleted-then-recreated key never reuses a prior revision.
4. **Legacy `durable.sqlite` compatibility**: Existing deployments upgrading from `pi-durable` already have canonical message history in `domain.sqlite`'s `messages` table. On first turn for a legacy conversation with an empty `harness_logs` entry, PR 4 seeds a clean baseline/history summary from `domain.sqlite` (`conversations.baseline_json` + recent `messages`) without writing to `durable.sqlite`. `durable.sqlite` is never mutated after cutover and can be archived or inspected read-only.

---

## 5. Security & Surface Isolation

### Chat vs. Workspace Execution Surfaces

- **Chat harness (`tsukaima/chat`)**: Receives only tools with `surface === "chat" || surface === "both"`. `assertNoCodingToolsOnChatSurface` throws synchronously if any tool with `surface === "coding"` or a reserved coding tool name (`read`, `edit`, `write`, `bash`) is registered on the chat surface.
- **Workspace harness (`tsukaima/workspace`)**: Runs strictly inside a governed task worktree. The 4 native coding tools (`read`, `edit`, `write`, `bash`) are implemented as TanStack AI `toolDefinition`s wrapping `assertSafeWorktreePath` (rejecting traversal/symlink escapes and enforcing `pathAllowlist`) and `SandboxExecutor` (enforcing OS isolation and command allowlists in governed mode).
- Chat sessions may still delegate to workspace sessions via explicit workspace coordination tools, keeping both surfaces observable and distinct.

---

## 6. Deterministic Outbound Unicode Emoji Guardrail

### Defense-in-Depth Layers

1. **System Prompt Layer (PR 4)**:
   - Clarify in `DEFAULT_PROMPTS["chat-system"]` and sticker tool instructions: *"Never output Unicode emoji characters (such as smiley faces, pictographs, hand gestures, or flag emoji) in chat text. Use the sticker/meme tool only when sending an image sticker, never Unicode emoji."*
   - Keep this rule pinned in the harness `systemPrompts` (never inside user/assistant history that `@tanstack/ai-compaction` can summarize away).
2. **Deterministic Sanitizer Layer (`packages/core/src/emoji-guard.ts` — landed in PR 1)**:
   - Strips all Unicode emoji sequences: `Emoji_Presentation`, `Extended_Pictographic` (including variation selector `\uFE0F` and skin-tone modifiers), ZWJ sequences (`👨‍👩‍👧‍👦`, `👩‍💻`), keycap sequences (`1️⃣`, `#️⃣`), regional indicator flags (`🇨🇳`), and tag sequences, plus orphan variation selectors (`\uFE0F`, `\u20E3`).
   - Preserves CJK/Latin/kana/hangul text, normal punctuation (`•`, `—`, `…`, `「」`), ASCII digits/kaomoji (`^_^`, `QAQ`), and bare legal symbols (`©`, `®`, `™` without `\uFE0F`).
   - Cleans leftover duplicate inline spaces without collapsing line breaks; reports `{ text, hadEmoji, removed, removedCount, becameEmpty }`.
   - Policy-driven via `ConversationPacingPolicy.emojiPolicy: "forbid" | "allow"`, defaulting to `"forbid"` for all IM conversations (`"private"`, `"group"`).
3. **Mandatory Choke-Point Enforcement (PR 4)**:
   - Final assistant replies in `ReplyDispatcher`
   - Incremental streamed lines in `stream-lines.ts` / `flushStreamLines`
   - Mid-turn narration in `run-hooks.ts` / `ReplyDispatcher`
   - Fast-lane busy interjections in `interject.ts`
   - Direct channel/plugin sends in `OutboundService` (covering `onebot-napcat.send` and proactive sends)

---

## 7. MCP <-> MediaStore Closed-Loop Architecture

```text
Chat User Image (mediaId)
   │
   ▼  [MCP tool expects local file path]
McpMediaBridge.resolveInputArgs(args)
   │  Recognizes `mediaId` / `tsukaima://media/<id>` placeholders
   │  Calls `PluginMediaApi.stageToTempFile(mediaId)` -> temp file under `<dataDir>/tmp/mcp-media/<token>.<ext>`
   ▼
MCP Server executes tool (e.g. image edit / generation)
   │  Returns MCP `image` content block (base64) OR local file path in text/JSON
   ▼
McpMediaBridge.ingestToolResult(result)
   │  - Base64 `image` block -> `PluginMediaApi.store({ bytes, kind: "image", mimeType, source: "generated" })`
   │  - Validated local media path -> `PluginMediaApi.storeFromLocalFile(path, { kind, source: "generated" })`
   │  - Cleans up temporary staged input files in `finally`
   ▼
Model receives canonical `{ mediaId, kind, mimeType, width, height }` directly
   │  Can immediately pass `mediaId` to `onebot-napcat.send` / `onebot-napcat.viewImage`
```

Security invariants:
- `stageToTempFile` creates files inside a dedicated host-managed temp root with random unguessable names and automatic cleanup (`dispose()` + TTL sweep), never inside the repository checkout.
- `storeFromLocalFile` enforces `realpath` resolution against host-configured allowed roots (such as `<TSUKAIMA_DATA_DIR>/mcp/` and the OS temp directory), rejects symlinks escaping allowed roots, enforces max file size, and validates MIME type from magic bytes/extension before storing.

---

## 8. Multi-Worktree / Multi-PR Delivery Plan

| PR | Branch / Worktree | Owner | Scope & Acceptance Gate |
| --- | --- | --- | --- |
| **PR 1** | `refactor/tanstack-ai-1-arch-foundation` | Architecture Leader | Pinned dependencies, Bun PoC verification, Architecture Spec + ADR 0010, Drizzle `harness_*` schema + generated migration `0027`, `packages/contracts` harness & emoji policy contracts, `packages/sdk` `PluginMediaApi` bridge contract, `packages/core` `emoji-guard` + `harness` shared interfaces & tests. `bun run check` + web build + `check:secrets` green. |
| **PR 2** | `refactor/tanstack-ai-2-persistence-adapters-mcp` | GLM-5.4 (core) + DeepSeek Flash (tests/fixtures) | Drizzle `LogStore`/`SessionIndexStore`/`MetadataStore` + conformance tests; `@tanstack/ai-openai` (+ empty tool_call guard) / Anthropic / Gemini / ACP `BaseTextAdapter` / `fakeText` adapters; `@tanstack/ai-compaction` integration; `createPluginMediaBridge` + MCP <-> MediaStore closed-loop bridge. |
| **PR 3** | `refactor/tanstack-ai-3-workspace-harness` | GLM-5.4 (runner) + DeepSeek Flash (tests/cleanup) | Replace `pi-workspace-runner.ts` and `workspace-native-runner.ts` with TanStack AI Harness + 4 governed `toolDefinition`s (`read`/`edit`/`write`/`bash`) reusing `SandboxExecutor` and `assertSafeWorktreePath`. |
| **PR 4** | `refactor/tanstack-ai-4-chat-harness-emoji` | GLM-5.4 (chat host) + DeepSeek Flash (tests/prompt/types) | Replace `PiDurableConversationHost` with `TanStackConversationHost` (`tsukaima/chat`), preserving IM domain orchestration (activity windows, busy arbiter, steer/follow-up/interrupt, reply gate/lurk, prompt hooks, pacing, restart recovery, `tool_search`) + full-pipeline deterministic Unicode Emoji guardrail + prompt hardening. |
| **PR 5** | `refactor/tanstack-ai-5-sse-webui` | GLM-5.4 (SSE + SessionView) + DeepSeek Flash (i18n/cleanup) | Mount authenticated `createHarnessHandler` routes; migrate WebUI to `createHarnessClient` + `createSessionView` + `@tanstack/react-store`; delete `LiveRunTimeline`, `LiveRunCache`, `live-run-store.ts`; sync `en.json` & `zh-cn.json`; verify multi-client streaming, tool persistence, and `Last-Event-ID` reconnect. |
| **PR 6** | `refactor/tanstack-ai-6-builtin-ai-providers` | Architecture Leader (contracts) + AGY Hydrogen (registry/UI/migration) | Remove `plugins/openai-compatible`; elevate AI Providers (`openai`, `openai-compatible`, `anthropic`, `gemini`) into a first-class built-in Settings domain (`packages/contracts/src/ai-providers.ts`, `apps/server/src/services/ai-provider-registry.ts`, `Settings -> Models` UI) modeled directly on TanStack AI adapters, with automatic one-time migration from legacy `plugin-config:openai-compatible`. |
| **PR 7** | `refactor/tanstack-ai-7-cleanup-chaos` | AGY Hydrogen (chaos/recovery) + DeepSeek Flash (dead code/deps) | Remove all `@earendil-works/*` dependencies, `packages/durable`, `packages/core/src/openai.ts`, `packages/coding/src/pi-workspace-runner.ts`, legacy `PiDurableConversationHost`, and legacy ACP `model-port.ts`; migrate `packages/chaos` restart drills; full verification (`bun run check`, web build, `bun run check:secrets`). |
