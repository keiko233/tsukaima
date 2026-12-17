# Chat Step-Budget Guard, Device-to-Goal Handoff, and Runtime Epoch Awareness

## 1. Problem Statement

Long-lived IM chat sessions in Tsukaima can suffer three compounding harness failures:

1. **Silent termination at the model-loop ceiling**: When a chat turn runs tool calls until the underlying `@tanstack/ai` loop cap (50 iterations) without emitting final assistant text, `observeTurnOperation` and `finalizeRecoveredTurn` observe `rawText.length === 0`, record `status: "unanswered"` (`reason: "answer_has_no_text"`), and leave the user with no reply after dozens of steps.
2. **Missing Chat-vs-Goal routing hints for device control**: `device_act` already warns against multi-phase or game loops in Chat, but `renderDeviceTurnContextHint` (`plugins/device-control/src/rpc.ts`) and `device_observe` (`plugins/device-control/src/tools/observe-tools.ts`) omit that rule. A model can therefore poll `device_observe` in a Chat loop instead of delegating to `goal_start({ adapterKind: "device", targetId, objective })`.
3. **Post-update blindness in existing sessions**: When Tsukaima upgrades its version, tool schemas/descriptions, skills, or harness routing rules, existing conversations retain long transcripts built under the previous runtime and stale `discoveredToolsByThread` / `NS_TOOLS` caches. Because static system-prompt edits sit far behind recent tool-call history (strong recency inertia), the agent keeps following pre-update habits and stale tool schemas.

## 2. Architecture and Invariants

### 2.1 Part A — Device-Control Goal Routing Hints

- **`plugins/device-control/src/rpc.ts` (`renderDeviceTurnContextHint`)**:
  - Keep output within `DEVICE_CONTROL_TURN_CONTEXT_MAX_CHARS`.
  - Include an explicit routing line: use direct `device_*` calls in Chat only for 1–2 quick inspection or atomic actions; for multi-step workflows, games, waiting/polling, or sustained UI interaction, call `goal_start({ adapterKind: "device", targetId, objective })` instead of looping `device_observe` / `device_act` in Chat.
- **`plugins/device-control/src/tools/observe-tools.ts` (`device_observe`)**:
  - Align `description` with `device_act`: explicitly state that `device_observe` in Chat is for single-shot inspection and must not be polled in a multi-step or game loop—use `goal_start({ adapterKind: "device", ... })` for continuous observation/control.

### 2.2 Part B — Chat Step-Budget Wrap-Up & Device-to-Goal Handoff Guard

Implemented in `packages/core/src/harness/chat-host-step-guard.ts` and wired into `ChatHostSessionPlugin`, `ChatHostTurnDispatcher`, and `RunTrackState`.

- **Surface Isolation**: Guards apply **only** when `surface === "chat"` (and `run.kind === "chat"`). `goal` and `workspace` surfaces are exempt because they are designed for long autonomous loops.
- **Configuration**: `DurableConversationHostOptions.maxChatToolSteps` (default `24`, well below the 50-step `@tanstack/ai` hard ceiling).
- **Three-Layer Step-Budget Defense**:
  1. **Layer 1 (`beforeModel` middleware via `evaluateChatStepGuard`)**:
     - Track `toolStepsExecuted` per `operationId` (counted on `onBeforeToolCall` / `RunTrackState.totalToolCalls`).
     - At `toolStepsExecuted >= maxChatToolSteps - 2` (soft threshold): append an ephemeral `<harness-guard kind="step-budget-warning">` prompt instructing the model to wrap up or hand off to `goal_start`.
     - At `toolStepsExecuted >= maxChatToolSteps` or `run.forceWrapUp === true` (hard threshold): strip all tools (`tools: []`) for that model call and inject an ephemeral `<harness-guard kind="step-budget-exhausted">` prompt requiring a concise final summary to the user.
  2. **Layer 2 (`handleBeforeFinish` continuation)**:
     - If a Chat run has exhausted its step budget (or reached the device-loop hard handoff threshold), finishes with empty assistant text, and `run.wrapUpContinuations < 1`:
       - Increment `run.wrapUpContinuations`, set `run.forceWrapUp = true`, and return a wrap-up continuation user message so the model gets one tool-free finalization call.
  3. **Layer 3 (`observeTurnOperation` & `finalizeRecoveredTurn` deterministic fallback)**:
     - If `rawText` is still empty after all layers (`!delegated && kind === "chat"` and the run reached its step budget or device-loop hard threshold), synthesize a deterministic fallback reply (`buildStepGuardFallbackText`) summarizing the number of steps executed, the last tool name, and whether the step budget was hit, then persist `status: "answered"` (`truncated: true`) and deliver via `onAnswer` instead of silently marking `answer_has_no_text`.
     - A normal tool call followed by an empty model response below those thresholds does **not** trigger wrap-up or fallback, preserving direct-send tools and workspace-delegation turns that intentionally wait for external completion.
- **Chat Continuous Device-Tool Handoff Guardrail**:
  - Track per-run `deviceToolCalls`, `consecutiveObserveCalls`, and `goalStarted` (set when `goal_start` is invoked).
  - `DEVICE_LOOP_TOOLS = ["device_observe", "device_act", "device_a11y", "device_watch", "device_policy", "device_autopilot", "device_exec"]`.
  - **Soft nudge** (`!goalStarted && (deviceToolCalls >= 4 || consecutiveObserveCalls >= 3)`): inject ephemeral `<harness-guard kind="device-goal-nudge">` instructing the model to stop looping in Chat and call `goal_start`.
  - **Hard handoff** (`!goalStarted && (deviceToolCalls >= 6 || consecutiveObserveCalls >= 4)`): filter `DEVICE_LOOP_TOOLS` out of `tools` (preserving `goal_start`, `goal_status`, `goal_send`, `device_list`, and non-device tools) and inject `<harness-guard kind="device-goal-handoff">` requiring immediate delegation or a status reply.

### 2.3 Part C — Runtime Capability Fingerprint & Session Epoch Delta

Implemented in `packages/core/src/harness/chat-host-runtime-epoch.ts`, projected by `packages/core/src/harness/im-records.ts`, and wired into `TanStackConversationHost` and `apps/server/src/lifecycle/conversation-host-factory.ts`.

- **Capability Snapshot (`RuntimeCapabilitySnapshot`)**:
  - Fields: `appVersion`, `harnessRuleVersion` (`"2026-12-17.1"`), `toolDigests` (`Record<string, string>` keyed by tool name with short hash of description + parameters), `skillDigests` (`Record<string, string>`), `capabilityFlags` (`Record<string, boolean>`), and deterministic 16-hex-char SHA-256 `fingerprint`.
  - Provided to `TanStackConversationHost` via optional `DurableConversationHostOptions.runtimeCapabilities` (or `getRuntimeCapabilitySnapshot` callback so dynamic plugin/tool reloads are reflected). Existing callers/tests that omit it remain 100% unaffected.
- **Per-Conversation Epoch State**:
  - Stored in `MetadataStore` under `NS_META`, key `runtime-epoch:${conversationId}`.
- **Transition Detection (on user turn dispatch before `session.send`)**:
  - **First turn / empty session** (`lastSeen === null` and no prior transcript messages): persist `current` snapshot silently without injecting a banner.
  - **Same fingerprint**: no-op (zero overhead, KV prefix cache untouched).
  - **Fingerprint mismatch (`lastSeen.fingerprint !== current.fingerprint`)**:
    1. Compute structured delta via `diffCapabilitySnapshots(lastSeen, current)`.
    2. Prune stale `discoveredToolsByThread` and `NS_TOOLS` entries for `removedTools` and `updatedTools` so the model re-fetches updated schemas via `tool_search`.
    3. Append a one-time durable `imRuntimeUpdateRecord` (`type: "tsukaima.im.runtime_update"`) via `session.appendRecords` with `inputId: runtime-epoch:${conversationId}:${current.fingerprint}` (idempotent deduplication).
    4. `imModelProjection` projects `imRuntimeUpdateRecord` into a compact `user`-role `<runtime-update from="..." to="...">...</runtime-update>` message placed immediately before the triggering user turn—maximizing recency visibility while staying byte-identical across subsequent turns to preserve KV prompt cache.
    5. Save `current` as the new `runtime-epoch:${conversationId}` snapshot.

## 3. Contract & Module Boundaries

| File | Responsibility |
| --- | --- |
| `plugins/device-control/src/rpc.ts` | Add Chat-vs-Goal routing rule to `renderDeviceTurnContextHint` |
| `plugins/device-control/src/tools/observe-tools.ts` | Align `device_observe` description with `device_act` Goal routing rule |
| `packages/core/src/harness/chat-host-step-guard.ts` | Step-budget evaluation, device-to-goal handoff filter, deterministic fallback text |
| `packages/core/src/harness/chat-host-runtime-epoch.ts` | Snapshot hashing, diffing, `<runtime-update>` rendering, epoch reconciliation |
| `packages/core/src/harness/im-records.ts` | `IM_RUNTIME_UPDATE_RECORD_TYPE` durable record + `imModelProjection` support |
| `packages/core/src/harness/run-track-state.ts` | Per-run counters (`totalToolCalls`, `lastToolName`, `deviceToolCalls`, `consecutiveObserveCalls`, `goalStarted`, `forceWrapUp`, `wrapUpContinuations`, `stepBudgetReached`) |
| `packages/core/src/harness/chat-host-session-plugin.ts` | Hook step-guard into `beforeModel`, `onBeforeToolCall`, `handleBeforeFinish`, `finalizeRecoveredTurn` |
| `packages/core/src/harness/chat-host-turn-dispatch.ts` | Trigger runtime-epoch reconciliation before `session.send` and fallback reply in `observeTurnOperation` |
| `apps/server/src/lifecycle/conversation-host-factory.ts` | Wire `getRuntimeCapabilitySnapshot` using `runtimeVersion()`, registered tools, and plugin capabilities |

## 4. Acceptance Criteria & Test Plan

1. **Device-control hints**:
   - `renderDeviceTurnContextHint` mentions `goal_start` for multi-step/game control and stays within `DEVICE_CONTROL_TURN_CONTEXT_MAX_CHARS`.
   - `device_observe` description explicitly directs multi-step/game loops to `goal_start`.
2. **Chat step-budget & device handoff (`chat-host-step-guard.test.ts`)**:
   - Soft warning injected at `maxChatToolSteps - 2`; `tools` stripped to `[]` at `maxChatToolSteps`.
   - `goal` and `workspace` surfaces are completely exempt from Chat step and device guards.
   - `device_observe` x3 triggers soft nudge; `device_observe` x4 (or 6 device calls) strips `DEVICE_LOOP_TOOLS` while keeping `goal_start` and `device_list`; calling `goal_start` disarms the device handoff guard.
   - `handleBeforeFinish` triggers a single wrap-up continuation (`tools: []`) when a Chat run ends with empty text after tool calls.
   - If the model still returns empty text, `observeTurnOperation` / `finalizeRecoveredTurn` delivers a deterministic fallback answer instead of silent `answer_has_no_text`.
   - A single tool call with an intentional empty final response (for example a direct-send tool or a workspace spawn awaiting completion) is not rewritten or given a synthetic reply.
3. **Runtime epoch awareness (`chat-host-runtime-epoch.test.ts`)**:
   - Identical snapshots produce identical fingerprints regardless of key order.
   - First turn in a brand-new conversation records baseline silently with no `<runtime-update>` message.
   - Version/tool/skill/rule change in an existing session appends exactly one `<runtime-update>` record, invalidates updated/removed tools from `discoveredTools`, and does not re-emit on the following turn.
4. **Quality Gates**:
   - `bun run check:budget`, `bun run lint`, `bun run format:check`, `tsc --noEmit`, and `bun test` pass with zero regressions.
