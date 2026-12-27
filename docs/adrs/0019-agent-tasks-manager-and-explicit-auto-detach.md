# ADR 0019: Agent Tasks Manager — Explicit Opt-In Auto-Detach, Durable Action Ledger & Native MCP Tasks

- Status: Accepted (v2 — Carbon Adversarial Review Complete: 21/21 Findings Resolved)
- Date: 2026-12-27
- Literature Basis:
  - **AsyncFC** (_Concurrency without Model Changes: Future-based Asynchronous Function Calling for LLMs_, Feng et al., [arXiv:2605.15077](https://arxiv.org/abs/2605.15077), May 2026): Frontier LLMs natively reason over **symbolic future handles** without retraining, decoupling decoding from slow I/O (`~1.4x` end-to-end speedup) via a pure execution-layer wrapper.
  - **AsyncTool** ([arXiv:2605.27995](https://arxiv.org/abs/2605.27995), EMNLP Findings 2026) & **Async-RBench** ([arXiv:2610.32429](https://arxiv.org/abs/2610.32429), Oct 2026): Delayed tool feedback causes sharp coordination failures when models spin-poll or lose temporal causality; formalizes the **Event Response Contract (ERC)** with push-driven result delivery and monotonic causal recency metadata.
  - **Idempotency Is Not Recovery** ([arXiv:2611.23353](https://arxiv.org/abs/2611.23353), Nov 2026) & **Verified Tool Calls** ([arXiv:2608.02645](https://arxiv.org/abs/2608.02645), Aug 2026): Client-side timeouts and process crashes leave non-atomic external side effects in an ambiguous state; safe recovery requires a pre-execution durable action ledger, deterministic idempotency keys, an explicit `uncertain` state distinct from `failed`, and reconcile-before-retry logic.
  - **MCP Tasks Specification (`SEP-1686`)** (`@modelcontextprotocol/sdk@1.32.2` `client.experimental.tasks`): Standardizes task-augmented `tools/call`, `tasks/get`, `tasks/result` (explicit `CallToolResultSchema`), `tasks/cancel`, `onprogress` routing, and `elicitation/create` (`_meta["io.modelcontextprotocol/related-task"]`).
- Related:
  - [ADR 0009: Chat–Workspace Separation](./0009-chat-workspace-separation.md)
  - [ADR 0010: TanStack AI Harness](./0010-tanstack-ai-harness.md)
  - [ADR 0011: Goal Execution Surface](./0011-goal-execution-surface.md)
  - [Agent Tasks Manager Implementation Specification](../specs/agent-tasks-manager.md)
  - [Agent Workflow Isolation & MCP Offloading Specification](../specs/agent-workflow-isolation-and-bidirectional-steer.md)
  - [Literature-Grounded Design Guidelines](../architecture/literature-grounded-design.md)

## Context

Tsukaima separates long-horizon autonomous agents (`Workspace`, `Goal`) and scheduled triggers (`Schedules`, `PluginTaskService`), yet single blocking operations—slow MCP tool calls, heavy plugin invocations, shell/`code_run` executions, and external media/build jobs—remain strictly synchronous inside the agent turn loop:

1. **Single-Signal Sync Barrier**: `packages/sdk/src/tool-extension-bridge.ts` and `plugins/mcp/src/service.ts` bind a single `AbortController` to both turn waiting and underlying execution (`timeoutMs` up to `600_000ms` for MCP). Slow operations either stall the conversation turn or hard-timeout while the remote side effect continues running, causing blind retries and duplicate mutations.
2. **Unused Protocol Primitives & Signal Drops**: `@modelcontextprotocol/sdk@1.32.2` ships `client.experimental.tasks` (SEP-1686), yet `McpManager` only runs sync `client.callTool` without `elicitation` capability or `onprogress`. Meanwhile `packages/coding/src/executor.ts` drops `request.signal` when calling `runManagedProcess`, preventing process cancellation.
3. **Fragmented Ad-hoc Async Wrappers**: Plugins like `video-generation` hand-roll `plugin_tasks` pollers (deliberately omitting `plugin_tasks.conversation_id` to avoid holding `ConversationExecutionLock`) and custom `*_status` tools.
4. **No Unified Control, Crash Reconciliation, or WebUI View**: Models lack standardized `task_*` handles; `RestartCoordinator` cannot drain/reconcile blocking tools; and WebUI `/tasks` displays only `schedules`.

## Decision

Introduce a first-class **`AgentTaskManager`** subsystem backed by single-file SQLite WAL (`agent_tasks`, `agent_task_events`) with seven binding architectural invariants:

1. **Explicit Opt-In Blocking Policy (`blockingMode` defaults to `"sync_only"`)**:
   - No tool, MCP server, or command detaches implicitly. Tools and MCP server configs must explicitly opt into `blockingMode: "auto_detach"` or `"always_async"` (with `sideEffect: "read_only" | "idempotent_write" | "mutating"`, `inlineGraceMs`, and `maxTaskDurationMs`).
2. **Dual-Signal Auto-Detach & Per-Tool Concurrency Binding**:
   - Separate `turnWaitSignal` (`inlineGraceMs`, surface-bounded) from `taskExecutionSignal` (`maxTaskDurationMs`, explicit cancel, optional parent-interrupt cascade).
   - Per-tool `ToolSemaphore` releases only when the background driver settles (not when the inline grace window yields); compute slots release while suspended in `waiting_input` to prevent server-wide starvation.
3. **Complementary Boundary with `workspace_dispatch`, `Goals`, `Schedules`, and `PluginTaskService`**:
   - `AgentTaskManager` manages **single blocking executable operations** (`plugin_tool`, `mcp_native`, `mcp_detached`, `exec_process`, `async_job`, `wait`) across `chat`, `workspace`, `goal`, and `maintenance` surfaces (`realtime` and `sidechat` are rejected fail-closed). Multi-step autonomous planning stays in `workspace_dispatch` / `Goals`; cron clocks stay in `Schedules`; plugin-internal queues stay in `PluginTaskService`.
4. **Canonical Domain Identity, Pre-Execution Ledger & Non-Atomic Recovery**:
   - Resolve `owner_session_id` and `root_conversation_id` strictly to domain `conversations.id` PKs alongside `owner_durable_conversation_id` and monotonic `origin_message_seq` (`conversations.nextSeq`).
   - Persist `agent_tasks` before execution with a deterministic `idempotencyKey` (requiring a non-empty `originToolCallId` or explicit caller key; otherwise salted with a UUID nonce to prevent cross-turn collisions).
   - Distinguish verified `failed` from `uncertain` on crashes/interrupts of non-reconcilable `mutating` tasks; require explicit `CallToolResultSchema` in SEP-1686 `getTaskResult`; never leave unresumable in-process `waiting_input` closures as zombies across restarts.
5. **Non-Tainting Follow-Up Push Wakeups & Explicit `forceAdmin: false`**:
   - Never hold `ConversationExecutionLock` during task execution/polling.
   - Deliver coalesced wakeups to `chat` / `workspace` exclusively via **`deliveryMode: "follow-up"`** (never `"steer"`, which would trigger `mixedSteerTainted` on an active user/admin turn), with deterministic `messageId` & `requestId` (`"task-wakeup:<batchId>"`), and enforce `overrides: { isAdmin: false, turnBoundSender: null }` in `TurnAuthTracker` even on `webui` and `coding` workspaces.
   - Deliver `goal` wakeups via a dedicated internal `GoalService.deliverTaskWakeup` port (never user-facing `sendToGoal`).
   - Reset `notified_at_ms = NULL` on `waiting_input -> running` and atomically evict from coalescing buffers on `task_wait` so every phase notifies exactly once.
6. **Frozen `AuthChain` Security & Read-Only Wakeup Observer Rules**:
   - Register `"task.manage"` in `KNOWN_CAPABILITIES`, `REALTIME_DENIED_CAPABILITIES`, and surface defaults; split `sidechat` fail-closed in `ToolPolicyGate`.
   - Lock `task_cancel` and `task_input` strictly to matching identified principals or untainted admins (`principal_mismatch_denied`); permit untainted same-session wakeup turns read-only `task_get`/`task_list` observer access (mirroring `isParentSessionObserver`).
   - Confine `result_artifact_path` under `<dataDir>/task-artifacts/` via `assertConfinedTargetPath` and keep `ExecProcessTaskDriver` strictly on top of `ProcessExecutor` (`bwrap` / `direct`).
7. **Ordered Shutdown/Boot & Strict File-Budget Discipline**:
   - Stop `TaskWakeupDispatcher` and close `ConversationHost` BEFORE draining local tasks, and drain local tasks BEFORE `pluginHost.stop()` so `mcp_native` tasks detach cleanly without transport errors.
   - Respect every `LEGACY_LINE_CEILINGS` entry in `tools/ops/file-budget.ts` via clean helper extractions and stale-ceiling cleanup.

## Consequences

- Blocking MCP calls, sandboxed scripts, and external media jobs no longer stall IM/WebUI turns or trigger duplicate non-atomic retries.
- Native SEP-1686 MCP tasks support streaming `onprogress`, `elicitation/create` (`waiting_input`), cancellation, and post-restart result reconciliation.
- Rollout proceeds across five independently verifiable PRs (`PR 1` through `PR 5`), each passing `bun run check`.
