# Message Streaming & RunSteps Consistency Spec

- **Status**: Active implementation spec
- **Date**: 2026-12-16
- **Baseline**: `origin/main` (`3a5f2b7a`, post-PR #273 `tsukaima-perf-fix`)

## Problem Statement

Three tightly coupled production defects affect WebUI message streaming and RunSteps display:

1. **RunSteps Triangular Inflation (28 -> 406) & Split Counting**:
   - In `packages/core/src/harness/run-track-state.ts`, `EventType.RUN_STARTED` repopulates `run.tools` from `run.completedTools` (accumulating all prior rounds into the active round snapshot).
   - `SegmentRoundAccumulator.observe()` in `apps/server/src/services/conversation-runs.ts` upserts every item of `snapshot.tools` into the current round, turning $N$ single-tool rounds into $\frac{N(N+1)}{2}$ stored tool calls ($28 \to 406$).
   - Collapsed `LazyProcessDisclosure` renders `roundCount` while expanded `ProcessDisclosure` renders total tool + subagent count (`names.length`), causing step counts to jump when expanded.
   - Historical expanded `LazyProcessDisclosure -> runRoundsToProcessRounds` does not filter `round.intermediateText` against already-delivered transcript bubbles (`deliveredTexts`), duplicating `tool-preamble` narration inside the disclosure card.

2. **Streaming Disconnects, Cold-Session Frame Loss & Compression Buffering**:
   - `maybeCompressJsonResponse` in `apps/server/src/http/response-helpers.ts` buffers `/rpc/*` responses with `await response.arrayBuffer()` whenever the content type matches JSON, blocking chunked/NDJSON/JSONL/EventIterator streaming endpoints until stream closure and omitting `Cache-Control: no-cache, no-transform` and `X-Accel-Buffering: no`.
   - `subscribeEvents` in `packages/core/src/harness/chat-host.ts` asynchronously awaits `openSession(threadId)` before attaching `session.onEvent`, creating a cold-start / LRU-eviction drop window.
   - Resolving `durableConversationId -> sessionId` hits SQLite on every live-run event instead of using a bidirectional in-memory hot index.
   - Connecting to the live event stream does not immediately hydrate active in-memory runs (`Hydrate-on-Connect`), leaving refreshed clients waiting for the next delta.

3. **History Wipe During Streaming Refresh / Refetch**:
   - `streamSubscription` in `apps/web/src/lib/tanstack-ai/tsukaima-connection.ts` stores only the newest page (`fetchMessages` without `cursor`) and emits `EventType.MESSAGES_SNAPSHOT` with only that page, discarding all older loaded pages (`seq < incomingPage.minSeq`).
   - `listMessagePage` in `apps/server/src/services/webui.ts` filters segments by `seq >= minSeq OR finalMessageId IN pageMessageIds` on the homepage (`cursor === undefined`), which can omit an in-flight `status = 'running'` segment whose `seq < minSeq`.

## Architecture & Module Requirements

### Module 1: RunSteps Partitioning, Deduplication & Unified Counting

1. **Contract (`@tsukaima/contracts`)**:
   - Export `computeRunStepCount(rounds, options?)` from `packages/contracts/src/run-steps-count.ts` as the single source of truth for step counts (`sum(round.toolCalls.length) + extraCount`).
   - Add `stepCount?: number` to `runSegmentSummarySchema`, `liveRunStateSchema`, and `liveRunPatchSchema`.
2. **Core (`packages/core/src/harness/run-track-state.ts`)**:
   - Partition per-round state by `generationIndex` using `RunRoundDraft` (`roundIndex`, `thinking`, `intermediateText`, `toolCalls`, `model`, `stopReason`, `durationMs`, `failure`).
   - Track `toolCallRoundIndex: Map<string, number>` so each `callId` belongs exclusively to the round that created it; `RUN_STARTED` starts a fresh `RunRoundDraft` without copying prior rounds' `completedTools` into `run.tools`.
   - Support `freezeBeforeSteer()` to seal prior rounds cleanly when a steer message starts a new segment.
   - Emit structured `rounds`, current-round `tools`, and `stepCount` in `liveRunSnapshot`.
3. **Server (`apps/server/src/services/conversation-runs-helpers.ts`, `conversation-runs.ts`)**:
   - Implement `normalizeAndDedupeRunRounds(rounds)` at the `parseRounds` exit:
     - When `callId` is present: keep only the first round that owns a `callId` (and merge updated output/status if seen again within that same round), stripping re-emitted copies from later rounds.
     - When `callId` is absent (legacy corrupted rows): strip strictly prefix-matched historical tool sequences (`rounds[i].toolCalls` starting with the accumulated prior sequence) without harming legitimate repeated identical calls (e.g., `device_list({})`) across adjacent rounds.
   - Refactor `SegmentRoundAccumulator` to archive rounds idempotently by `roundIndex` / `generationIndex` without copying prior-round `callId`s into the active round.
   - Compute `stepCount` via `computeRunStepCount` on segment headers and summaries.
4. **Web (`apps/web/src/routes/(messaging)/_modules/process-disclosure.tsx`, `ui-message-view.tsx`)**:
   - Render `stepCount` identically in collapsed `LazyProcessDisclosure` and expanded `ProcessDisclosure`.
   - Pass `deliveredTexts` into `LazyProcessDisclosure -> runRoundsToProcessRounds` to suppress already-delivered `tool-preamble` bubbles inside expanded history cards.

### Module 2: Streaming Passthrough, Synchronous Dispatch & Hydrate-on-Connect

1. **HTTP Compression Guard (`apps/server/src/http/response-helpers.ts`)**:
   - Guard `maybeCompressJsonResponse` with triple streaming-exemption checks:
     1. Streaming MIME types (`text/event-stream`, `application/x-ndjson`, `application/jsonl`, `application/stream+json`, `multipart/*`, `application/octet-stream`).
     2. Streaming headers (`Transfer-Encoding: chunked`, `X-Accel-Buffering: no`, request `Accept: text/event-stream`).
     3. Streaming routes/iterators (`/rpc/admin/events/`, `/stream`, or JSON responses lacking a fixed `Content-Length` with a readable body stream).
   - Inject `Cache-Control: no-cache, no-transform` and `X-Accel-Buffering: no` on exempted streaming responses and return the original body stream untouched (never `arrayBuffer()`).
2. **Synchronous Thread Event Dispatcher (`packages/core/src/harness/chat-host.ts`)**:
   - Maintain synchronous `threadEventListeners: Map<string, Set<(event: ChatSessionEvent) => void>>` so `subscribeEvents(threadId, listener)` registers immediately before `openSession(threadId)` resolves, eliminating cold-start and LRU-eviction drop windows.
   - Expose active in-memory run snapshots (`getActiveRunSnapshot` / `listActiveRunSnapshots`).
3. **Bidirectional Hot Index & Hydrate-on-Connect (`apps/server/src/lifecycle/`, `apps/server/src/services/event-stream.ts`)**:
   - Maintain a bidirectional `durableConversationId <-> sessionId` in-memory hot index updated on session registration/resolution and falling back to SQLite only on cache miss.
   - On live event stream connect, immediately push active in-memory run snapshots (`run.state`) in the initial hydration burst.

### Module 3: Monotonic Normalized Message Store & Active Segment Fallback

1. **Server Homepage Active Segment Fallback (`apps/server/src/services/webui.ts`, `conversation-runs.ts`)**:
   - When `listMessagePage` serves the homepage (`cursor === undefined`), always include `status = 'running'` segments for that conversation alongside the `seq >= minSeq OR finalMessageId IN (...)` window.
2. **Web Monotonic Upsert Store (`apps/web/src/lib/tanstack-ai/tsukaima-connection.ts`, `apps/web/src/lib/message-pages.ts`)**:
   - Normalize session transcript state into `messagesById`, `segmentsById`, `oldestLoadedCursor`, and a `(sessionId, epoch)` stale-response guard token.
   - `hydrate(threadId, { before })` and `refreshLatestPage` / `refreshTranscript` monotonically upsert by `id`, never discarding loaded history with `seq < incomingPage.minSeq` and never clobbering `oldestLoadedCursor` on a latest-page refresh.
   - Guarantee atomic `liveRun -> finalMessage` handoff with zero flicker and drop stale async responses after rapid `sessionId` switches.

## Atomic Commit Plan

1. `docs(specs),feat(contracts): add message streaming & run-steps consistency spec and stepCount schema`
2. `fix(core,server): partition RunTrackState by round and dedupe accumulated runSteps`
3. `fix(core,server): prevent stream buffering, close cold-session event gap, and hydrate active run`
4. `fix(web,server): preserve loaded history on stream refresh and align ProcessDisclosure step counts`
5. `test(core,server,web): add regression suites for 28-vs-406 runSteps, live streaming, and history retention`

## Acceptance Tests (T1.1–T3.2)

- **T1.1**: 28 single-tool rounds produce `stepCount === 28` (not 406); collapsed and expanded counts both equal 28.
- **T1.2**: Multi-tool rounds (`R1: 3 tools, R2: 2 tools, R3: text-only`) yield `computeRunStepCount === 5`.
- **T1.3**: Legacy 406-step corrupted `rounds_json` self-heals on read via `normalizeAndDedupeRunRounds` (both with `callId` and without `callId`).
- **T1.4**: Legitimate identical tool calls (`device_list({})`) across adjacent rounds are preserved (`stepCount === 2`).
- **T1.5**: Already-delivered `tool-preamble` bubbles are filtered out of historical expanded `LazyProcessDisclosure` rounds.
- **T1.6**: `freezeBeforeSteer` cleanly splits a steered run (e.g. 4 tools in segment 0 + 6 tools in segment 1) without cross-segment leakage.
- **T2.1**: Cold session / LRU eviction (`maxOpenSessions = 1`) loses zero events when subscribing via `subscribeEvents`.
- **T2.2**: Mid-stream reconnect / subscribe receives active run snapshot via Hydrate-on-Connect within `< 50ms`.
- **T2.3**: `/rpc/*` compression middleware passes open streams straight through even with `Accept-Encoding: br, gzip`, setting `Cache-Control: no-cache, no-transform` and `X-Accel-Buffering: no`, delivering first frame `< 50ms`.
- **T2.4**: Bidirectional `durableConversationId <-> sessionId` hot index routes events cleanly when `durableConversationId !== sessionId`.
- **T3.1**: With 60 loaded history messages across pages, a mid-stream latest-page refresh / SSE reconnect retains all `seq < minSeq` messages and preserves `oldestLoadedCursor`.
- **T3.2**: End-of-stream `liveRun -> finalMessage` handoff renders with zero flicker, and rapid `sessionId` switching rejects stale responses via `(sessionId, epoch)`.
