# ADR 0010: Replace `@earendil-works/pi-*` with TanStack AI Harness over Drizzle SQLite

## Status

Accepted (supersedes [ADR 0002](./0002-pi-durable-storage.md))

## Context

Tsukaima previously split its agent runtime across two `@earendil-works/pi-*` runtimes and three storage layers:

1. **Chat runtime**: `@earendil-works/pi-durable` persisted mutable current-turn snapshots (`pi.live`) in `durable.sqlite`. Because `pi.live` cleared on turn completion and was poll-observed via `setInterval`, Tsukaima accumulated four fragile reconstruction layers (`LiveRunTimeline`, `LiveRunCache`, `live-run-store.ts`, `conversation-timeline.ts`). Fast tool calls missed polling ticks, dropped incremental patches erased visible tool calls, and turn settlement caused timeline flicker.
2. **Protocol parsing**: Custom OpenAI-compatible streaming code (`packages/core/src/openai.ts`, 2,141 lines) synthesized ghost tool calls with empty names (`id: "tool-call-1", name: ""`) on non-standard gateway fragments, colliding with `toolName: z.string().min(1)` and causing `event-stream.ts` to drop live events.
3. **Workspace runtime**: `@earendil-works/pi-coding-agent` ran a separate agent loop with JSONL session files outside SQLite, duplicating model routing, tool wiring, and session inspection.
4. **Media & outbound guardrails**: MCP tools could not directly read staged `mediaId` paths or auto-ingest generated images into `MediaStore`, and outbound chat replies lacked a deterministic Unicode emoji filter across final text, streaming lines, narration, and direct channel sends.

## Decision

Adopt the TanStack AI runtime stack (pinned exact versions) as Tsukaima's single conversation and workspace execution engine, backed by Drizzle SQLite tables inside `packages/db`:

- `@tanstack/ai` (`1.12.0`)
- `@tanstack/ai-harness` (`0.8.0`)
- `@tanstack/ai-persistence` (`1.2.0`)
- `@tanstack/ai-compaction` (`1.1.0`)
- `@tanstack/ai-openai` (`1.3.0`), `@tanstack/ai-anthropic` (`1.3.1`), `@tanstack/ai-gemini` (`1.4.1`)
- `@tanstack/react-store` (`0.11.4`)

Key architectural choices:

1. **Single durable SQLite store**: Persist all Harness logs, ownership leases, snapshots, input offers, session index entries, and versioned metadata in six Drizzle tables (`harness_logs`, `harness_log_entries`, `harness_log_offers`, `harness_hosts`, `harness_session_index`, `harness_metadata`) inside `domain.sqlite`.
2. **Unified Harness Host with strict surface isolation**: Define two distinct harnesses (`tsukaima/chat` and `tsukaima/workspace`) on a shared `HarnessHost`. Ordinary IM chat sessions NEVER receive coding execution tools (`read`, `edit`, `write`, `bash`); workspace sessions receive only governed `toolDefinition` wrappers around `SandboxExecutor` and `assertSafeWorktreePath`.
3. **Native push-based AG-UI event streams**: Serve authoritative state via `@tanstack/ai-harness/server` (`createHarnessHandler` with SSE `Last-Event-ID` resumption) and consume via `createHarnessClient` + `createSessionView` + `@tanstack/react-store`, removing `LiveRunTimeline`, `LiveRunCache`, and `live-run-store.ts`.
4. **Deterministic outbound Unicode emoji guardrail**: Enforce `emojiPolicy: "forbid"` by default for IM chats at every outbound choke point (final replies, streamed lines, narration, fast-lane interjections, and direct channel tools).
5. **Closed-loop MCP <-> MediaStore bridge**: Automatically ingest MCP image blocks and validated local output files into `MediaStore` (returning `mediaId`), and provide controlled temporary file staging for `mediaId` inputs without spawning a coding sandbox.

## Consequences

- `@earendil-works/pi-*` and `packages/durable` are removed incrementally across PRs 1–6.
- Because `@tanstack/ai-harness` is `0.x`, exact versions are pinned across all workspace packages and verified with automated conformance and restart-recovery tests.
- Existing `durable.sqlite` files remain readable via a read-only legacy bridge during rollout; new runs persist exclusively to Drizzle `harness_*` tables.
