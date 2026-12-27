# Agent Tasks Manager Specification

Status: Reviewed v2 — Carbon Adversarial Review Complete (21/21 Findings Resolved) — Ready for PR 1–PR 5 Implementation
Date: 2026-12-27
Related ADR: [ADR 0019: Agent Tasks Manager — Explicit Opt-In Auto-Detach, Durable Action Ledger & Native MCP Tasks](../adrs/0019-agent-tasks-manager-and-explicit-auto-detach.md)
Related Specs:
- [Agent Workflow Isolation, Principal-Driven Tool Unification, MCP Offloading, and Bidirectional Steering](./agent-workflow-isolation-and-bidirectional-steer.md)
- [Goal Execution Surface](./goal-execution-surface.md)
- [Workspace Agent Execution](./workspace-agent-execution.md)
- [Module Decomposition and File Budget](./module-decomposition-and-file-budget.md)
- [Literature-Grounded Design Guidelines](../architecture/literature-grounded-design.md)

## Literature Basis

- **AsyncFC** (_Concurrency without Model Changes: Future-based Asynchronous Function Calling for LLMs_, Feng et al., [arXiv:2605.15077](https://arxiv.org/abs/2605.15077)): Execution-layer symbolic futures (`taskId` placeholder handles) decouple decoding from slow tool I/O without fine-tuning (`~1.4x` speedup).
- **AsyncTool** ([arXiv:2605.27995](https://arxiv.org/abs/2605.27995), EMNLP Findings 2026) & **Async-RBench** ([arXiv:2610.32429](https://arxiv.org/abs/2610.32429)): Push-based Event Response Contract (ERC) with causal recency metadata eliminates spin-polling degradation and stale out-of-order replanning errors.
- **Idempotency Is Not Recovery** ([arXiv:2611.23353](https://arxiv.org/abs/2611.23353)) & **Verified Tool Calls** ([arXiv:2608.02645](https://arxiv.org/abs/2608.02645)): Pre-execution durable ledger, deterministic idempotency keys, explicit `uncertain` crash state, and reconcile-before-retry guard against duplicate non-atomic side effects.
- **MCP Tasks (`SEP-1686`)** (`@modelcontextprotocol/sdk@1.32.2` `client.experimental.tasks`): Native task-augmented `tools/call`, `tasks/get`, `tasks/result` (explicit `CallToolResultSchema`), `tasks/cancel`, `onprogress`, and `elicitation/create` (`_meta["io.modelcontextprotocol/related-task"]`).

---

## 1. Problem Statement & Scope

Blocking operations—slow MCP tool calls, heavy plugin tools, sandbox/host shell commands (`code_run`, `exec`, workspace `bash`), and external submit-and-poll media/build jobs—currently execute synchronously inside the model turn loop:

- `packages/sdk/src/tool-extension-bridge.ts` races execution against one `AbortController`, stalling the turn or aborting local wait while remote side effects continue.
- `plugins/mcp/src/service.ts` calls `client.callTool` synchronously (up to `MCP_MAX_TIMEOUT_MS = 600_000ms`), ignoring `@modelcontextprotocol/sdk@1.32.2`'s `client.experimental.tasks`, `onprogress`, and `elicitation/create`.
- `packages/coding/src/executor.ts` drops `request.signal` when delegating to `runManagedProcess`, and `apps/server/src/services/code-run-tool.ts` deletes `workDir` unconditionally in `finally`.
- `plugins/video-generation/src/index.ts` hand-rolls a `plugin_tasks` poller (omitting `plugin_tasks.conversation_id` to avoid holding `ConversationExecutionLock`) and custom `video_job_status` tools.
- WebUI `/tasks` (`apps/web/src/routes/(tasks)/_modules/tasks-page.tsx` + `AdminShell` `TasksSidebar`) displays only `schedules`.

### 1.1 Subsystem Boundary Matrix

| Subsystem | Owns | Durable Tables | Relationship with `AgentTaskManager` |
| --- | --- | --- | --- |
| **`Schedules`** | Time/cron-triggered future turns | `schedules`, `schedule_occurrences` | Orthogonal clock trigger; remains in `schedules` tab of `/tasks`. |
| **`PluginTaskService`** | Plugin-internal background queues (e.g., memory extraction) | `plugin_tasks` | Internal plugin infra; never exposed directly to models. |
| **`Workspaces` / `Goals`** | Multi-step autonomous child agents with independent LLM loops (`workspace_dispatch`, `goal_start`) | `workspace_sessions`, `goals`, `agent_links`, `agent_steers` | Complementary heavy delegation; read-only projected into `<active-tasks>` & WebUI `/tasks?tab=live`. |
| **`AgentTaskManager` (New)** | Single blocking/async executable operations (`plugin_tool`, `mcp_native`, `mcp_detached`, `exec_process`, `async_job`, `wait`) across `chat`, `workspace`, `goal`, `maintenance` | `agent_tasks`, `agent_task_events` | Unified execution ledger, explicit opt-in dual-signal auto-detach, coalesced follow-up wakeup, crash reconciliation, and `task_*` tools. |

---

## 2. Non-Negotiable Invariants

1. **Explicit Opt-In Auto-Detach**: `blockingMode` defaults strictly to `"sync_only"` everywhere (plugin tools, MCP server configs, `exec`/`code_run`/workspace `bash`). Detaching or async execution occurs **only** when explicitly declared in tool policy, MCP server config, or an explicit policy-permitted caller parameter.
2. **Surface Admission (`chat | workspace | goal | maintenance` only)**: `AgentTaskManager.executeManaged` rejects `"realtime"` and `"sidechat"` fail-closed (`surface_isolated`). `realtime` sessions are ephemeral (`rt_sess_*`) with no `conversations` row and only admit `RESERVED_REALTIME_ONLY_TOOL_NAMES`.
3. **Canonical Domain Foreign Keys (`conversations.id` != `durableConversationId`)**:
   - `agent_tasks.owner_session_id` and `agent_tasks.root_conversation_id` ALWAYS store domain `conversations.id` PKs—NEVER `durableConversationId` (`AuthChain.rootConversationId` or `ToolInvocationContext.conversationId`).
   - `owner_session_id` is resolved via `resolveSessionIdForDurableConversation(db, durableConversationId)`.
   - `root_conversation_id` is resolved by walking `agent_links.parent_session_id` / `workspace_sessions.parent_session_id` / `goals.parent_session_id` to the root `conversations.id` (falling back to `owner_session_id`).
   - `owner_durable_conversation_id` is persisted alongside `owner_session_id` for O(1) `<active-tasks>` and auto-discovery lookups.
4. **Dual-Signal Separation & Concurrency Binding**:
   - `turnWaitSignal` (bounded by `inlineGraceMs`) releases the current turn without aborting the driver.
   - `taskExecutionSignal` (bounded by `maxTaskDurationMs`, `task_cancel`, or `cancelOnParentInterrupt`) owns the task lifetime.
   - Per-tool `ToolSemaphore` (`policy.maxConcurrent`) releases ONLY in the background driver's `finally` (never on inline detach). Global compute slots release while suspended in `waiting_input` and re-acquire on `waiting_input -> running` so waiting approvals cannot starve the server.
5. **Exactly-Once Inline vs Detached Settlement & Outbox Reset**:
   - Inline completion vs detach uses atomic CAS (`WHERE id = ? AND detached = 0 AND completed_at_ms IS NULL`).
   - Every transition `waiting_input -> running` (and every terminal transition from a previously notified `waiting_input`) atomically resets `notified_at_ms = NULL`.
   - `task_wait` unconditionally stamps `notified_at_ms = now` and evicts the task from `TaskWakeupDispatcher`'s coalescing buffer on BOTH immediate already-settled hits and barrier resolutions.
6. **Collision-Free Pre-Execution Ledger & Non-Atomic Recovery (`uncertain` != `failed`)**:
   - Persist `agent_tasks` before starting execution.
   - `idempotencyKey`: when a non-empty `originToolCallId` (or explicit caller `idempotencyKey`) is present, compute `sha256(ownerSessionId + ":" + (originRunId ?? "") + ":" + originToolCallId + ":" + canonicalName)`. **Never hash an empty `originToolCallId`**; if absent, mix a fresh `randomUUID()` nonce so distinct turns never collide.
   - Crash or transport loss on a non-reconcilable `sideEffect: "mutating"` task transitions it to `uncertain` (`retryable = 0`), never `failed(retryable = 1)`.
   - In-process `waiting_input` closures that cannot re-attach a live input consumer after server restart NEVER remain zombie `waiting_input` rows: they settle to `failed(code: "restarted_waiting_input", retryable: true)` (`read_only`/`idempotent_write`) or `uncertain(code: "restarted_waiting_input", retryable: false)` (`mutating`).
7. **Non-Tainting Non-Privileged Wakeups & Frozen `AuthChain` Security**:
   - Background execution and polling NEVER hold `ConversationExecutionLock`.
   - Wakeups to `chat` / `workspace` ALWAYS use **`deliveryMode: "follow-up"`** (never `"steer"`, which would trigger `mixedSteerTainted` on an active user/admin turn), deterministic **`messageId = requestId = "task-wakeup:<batchId>"`**, and `TurnAuthTracker` explicitly forces `overrides: { isAdmin: false, turnBoundSender: null }` for `TASK_WAKEUP_REQUEST_PREFIX = "task-wakeup:"` (closing the `webui`/`coding` workspace default-admin path in `im-caller-context.ts`).
   - Wakeups to `goal` use a dedicated internal `GoalService.deliverTaskWakeup` port (never user-facing `sendToGoal` / `resumeGoal`).
   - `task_cancel` and `task_input` require an untainted matching identified principal (`principal.id !== null && principal.id === taskPrincipal.id`) or untainted admin; untainted same-session wakeup turns (`principal.id === null`) receive **read-only** `task_get`/`task_list` observer access (mirroring `isParentSessionObserver`, restricted on `group` chats to non-admin-scoped tasks).
8. **Harness-First, Secret Redaction, Path Confinement & Strict File Budgets**:
   - Zero hardcoded assistant reply prose; all wakeups emit structured `<task-events>` payloads.
   - Validate `taskId` with `/^tsk_[0-9a-f]{12,32}$/u`; confine `result_artifact_path` under `<dataDir>/task-artifacts/` via `assertConfinedTargetPath`; scrub secrets from `argsSummaryJson`, `resultSummaryJson`, `errorMessage`, and event payloads before SQLite writes.
   - `ExecProcessTaskDriver` executes strictly through the caller-authorized `ProcessExecutor` (`bwrap` / `direct`), never raw host `spawn`.
   - Zero `tools/ops/file-budget.ts` violations and zero ceiling increases on `LEGACY_LINE_CEILINGS` (remove stale ceilings whenever a legacy file drops `<= 700` lines).

---

## 3. Declarative Execution Policy & Contracts

### 3.1 SDK Tool Policy Extension (`packages/sdk/src/task-policy-types.ts`)

To preserve `packages/sdk/src/types.ts`'s `1,142`-line legacy ceiling (currently `1,139`), extract an existing self-contained slice (e.g., `PluginVideoGenerate*` / `PluginSpeech*` or `PluginMedia*` types, ~70 lines) from `packages/sdk/src/types.ts` into a sibling slice re-exported by `types.ts`, and create `packages/sdk/src/task-policy-types.ts`:

```ts
export type ToolBlockingMode = "sync_only" | "auto_detach" | "always_async";
export type ToolSideEffectClass = "read_only" | "idempotent_write" | "mutating";
export type TaskWakeupPolicy = "auto_wake" | "inject_on_next_turn" | "silent";

export interface ToolTaskPolicy {
	/** Defaults to "sync_only". Auto-detach MUST be explicitly declared. */
	readonly blockingMode?: ToolBlockingMode | undefined;
	/** Max inline wait before detaching when blockingMode === "auto_detach". */
	readonly inlineGraceMs?: number | undefined;
	/** Total background execution TTL once detached (decoupled from inlineGraceMs). */
	readonly maxTaskDurationMs?: number | undefined;
	/** Side-effect classification governing crash recovery and retry safety. Defaults to "mutating". */
	readonly sideEffect?: ToolSideEffectClass | undefined;
	/** How completion notifies the owning session. Defaults to "auto_wake". */
	readonly wakeupPolicy?: TaskWakeupPolicy | undefined;
	/** If true, interrupting the parent turn cancels this task. Defaults to false. */
	readonly cancelOnParentInterrupt?: boolean | undefined;
}

export interface ToolTaskReporter {
	readonly taskId: string;
	heartbeat(): void;
	reportProgress(input: {
		readonly current?: number | undefined;
		readonly total?: number | undefined;
		readonly message?: string | undefined;
	}): void;
	requestInput(input: {
		readonly prompt: string;
		readonly schema?: Record<string, unknown> | undefined;
		readonly kind?: "approval" | "elicitation" | "input" | undefined;
	}): Promise<{ readonly approved?: boolean | undefined; readonly input?: unknown }>;
	bindExternalTask(ref: {
		readonly driver: "mcp_native" | "async_job";
		readonly externalTaskId: string;
	}): Promise<void>;
}
```

- Extend `ToolPolicy` with `readonly task?: ToolTaskPolicy | undefined;`.
- Extend `ToolInvocationContext` with `readonly callId?: string | undefined;` and `readonly task?: ToolTaskReporter | undefined;`.
- Extend `PluginToolExecutionApi` with `readonly callId?: string | undefined;`.
- Forward full `ToolInvocationContext` (`callId`, `task`, `signal`, caller metadata) through `packages/sdk/src/tool-extension-bridge.ts`, `apps/server/src/lifecycle/tool-extensions.ts`, `PluginHost.invokeTool`, and `adaptDurableToolRegistration`.
- Add `"agent_task.updated"` to `PluginHookName` in `packages/sdk/src/ui-and-hooks-types.ts`.

### 3.2 Surface-Bounded `inlineGraceMs` Caps

| Surface | Default `inlineGraceMs` | Hard Cap `inlineGraceMs` | Notes |
| --- | --- | --- | --- |
| `chat` | `5_000ms` | `15_000ms` | Keeps IM/WebUI replies responsive. |
| `workspace` | `15_000ms` | `30_000ms` | Short `tsc`/unit tests finish inline; long builds detach. |
| `goal` | `10_000ms` | `20_000ms` | Avoids goal step watchdog starvation. |
| `maintenance` | `15_000ms` | `30_000ms` | Background hygiene/compaction operations. |
| `realtime` / `sidechat` | *Denied (`surface_isolated`)* | *Denied* | No `conversations` row / no general tool execution. |

When `blockingMode === "always_async"`, effective `inlineGraceMs = 0`.

### 3.3 MCP Server Config & Tool Info Extension (`packages/contracts/src/mcp.ts`)

1. Add `taskSupport: z.enum(["forbidden", "optional", "required"]).optional()` to `mcpToolInfoSchema` so `McpManager.#listTools` preserves `tool.execution?.taskSupport` across paginated `listTools` calls (and calls `client.cacheToolMetadata(allTools)` once pagination completes so `@modelcontextprotocol/sdk`'s per-page cache wipe does not drop earlier pages!).
2. Add explicit opt-in task fields to `mcpServerConfigSchema`, `mcpServerCreateSchema`, `mcpServerUpdateSchema`, and `mcpServerConfigViewSchema`:
   - `taskMode`: `z.enum(["sync_only", "auto_detach", "always_async"]).default("sync_only")`
   - `inlineGraceMs`: `z.number().int().min(200).max(30_000).optional()`
   - `maxTaskDurationMs`: `z.number().int().min(1_000).max(3_600_000).default(600_000)`
   - `defaultSideEffect`: `z.enum(["read_only", "idempotent_write", "mutating"]).default("mutating")`
   - `taskTools`: `z.record(z.string(), z.object({ taskMode, inlineGraceMs?, maxTaskDurationMs?, sideEffect? })).optional()`
3. **SEP-1686 Selection Rule**:
   - Native MCP Tasks (`driver = "mcp_native"`) is used **strictly** when `Boolean(client.getServerCapabilities()?.tasks?.requests?.tools?.call)` AND `tool.taskSupport` is `"optional" | "required"`.
   - When effective `taskMode === "sync_only"`: calls stay synchronous. If a tool declares `taskSupport === "required"`, run `callToolStream` inline within `timeoutMs` without detaching, and **reject any `elicitation/create` fail-closed** (never implicitly detaching into `waiting_input`).
   - When effective `taskMode` is `"auto_detach"` or `"always_async"`: use `"mcp_native"` when eligible, otherwise `"mcp_detached"` (wrapping `client.callTool` in the dual-signal envelope with `onprogress` + `timeout: maxTaskDurationMs`).

### 3.4 Unified Contracts & Admin RPC (`packages/contracts/src/agent-tasks.ts`, `contract-admin-tasks.ts`, `apps/server/src/rpc/tasks.ts`)

- `agentTaskIdSchema`: `z.string().regex(/^tsk_[0-9a-f]{12,32}$/u)`
- `agentTaskStatusSchema`: `enum(["queued", "running", "waiting_input", "completed", "failed", "cancelled", "timed_out", "uncertain"])`
- `agentTaskDriverSchema`: `enum(["plugin_tool", "mcp_native", "mcp_detached", "exec_process", "async_job", "wait"])`
- `agentTaskSurfaceSchema`: `enum(["chat", "workspace", "goal", "maintenance"])`
- `agentTaskSideEffectSchema`: `enum(["read_only", "idempotent_write", "mutating"])`
- `agentTaskWakeupPolicySchema`: `enum(["auto_wake", "inject_on_next_turn", "silent"])`
- `agentTaskSummarySchema`, `agentTaskRecordSchema`, `agentTaskEventSchema`, `agentTaskOutputPageSchema` (never exposes `replayPayloadJson` or raw `authChainSnapshotJson`!)
- Live SSE event in `packages/contracts/src/api/live-events.ts`:
  - `liveAgentTaskUpdatedEventSchema` (`type: "agent_task.updated"`, carrying compact `AgentTaskSummary`).
- Admin RPC mounted as `admin.tasks.*` in `packages/contracts/src/api/contract.ts` and `apps/server/src/rpc/index.ts` (`apps/server/src/rpc/admin.ts` stays untouched!):
  ```ts
  admin.tasks.list({ sessionId?, statuses?, driver?, includeLinkedAgents?, limit? })
  admin.tasks.get({ taskId })
  admin.tasks.events({ taskId, afterSeq?, limit? })
  admin.tasks.output({ taskId, offset?, limit? })
  admin.tasks.cancel({ taskId, reason? })            // meta({ audit: true })
  admin.tasks.supplyInput({ taskId, input?, approved? }) // meta({ audit: true })
  admin.tasks.retry({ taskId })                      // meta({ audit: true })
  ```

---

## 4. Database Schema (`packages/db/src/schema/agent-tasks.ts`)

Generated via `cd packages/db && bun run generate`; exported from `packages/db/src/schema.ts`:

### 4.1 `agent_tasks`

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `text` PK | `tsk_<12hex>` |
| `trace_id` | `text` NOT NULL | Correlation trace id |
| `root_conversation_id` | `text` NOT NULL FK -> `conversations.id` (`onDelete: "cascade"`) | Canonical root domain session id |
| `owner_session_id` | `text` NOT NULL FK -> `conversations.id` (`onDelete: "cascade"`) | Owning domain session id (`conversations.id`) |
| `owner_durable_conversation_id` | `text` NOT NULL | Owning harness thread id (`conversations.durableConversationId`) |
| `owner_surface` | `text` NOT NULL | `chat \| workspace \| goal \| maintenance` |
| `owner_agent_id` | `text` | Optional lineage agent id |
| `origin_run_id` | `text` | Run/operation id resolved from `ConversationRunService` / `ConversationHost` |
| `origin_tool_call_id` | `text` | Non-empty model `toolCallId` when available |
| `origin_message_seq` | `integer` NOT NULL DEFAULT `0` | Monotonic `conversations.nextSeq` captured at creation for causal `turnsSinceOrigin` |
| `parent_task_id` | `text` | Optional parent or retried-from task id |
| `driver` | `text` NOT NULL | `plugin_tool \| mcp_native \| mcp_detached \| exec_process \| async_job \| wait` |
| `tool_name` | `text` NOT NULL | Model-facing tool name |
| `canonical_name` | `text` NOT NULL | Canonical tool id |
| `server_id` | `text` | Nullable MCP server id |
| `external_task_id` | `text` | Nullable remote MCP `taskId` or provider `jobId` |
| `idempotency_key` | `text` NOT NULL | Unique on `(owner_session_id, idempotency_key)` |
| `side_effect` | `text` NOT NULL | `read_only \| idempotent_write \| mutating` |
| `args_summary_json` | `text` NOT NULL DEFAULT `'{}'` | Secret-redacted summary exposed to UI/LLM/audit |
| `replay_payload_json` | `text` | Internal-only payload for `admin.tasks.retry` (omitted from all public schemas; nulled on `completed` or when non-replayable secrets are present) |
| `status` | `text` NOT NULL | `queued \| running \| waiting_input \| completed \| failed \| cancelled \| timed_out \| uncertain` |
| `detached` | `integer` NOT NULL DEFAULT `0` | `0` inline-attaching; atomically `1` once detached |
| `blocking_mode` | `text` NOT NULL | `auto_detach \| always_async` |
| `wakeup_policy` | `text` NOT NULL DEFAULT `'auto_wake'` | `auto_wake \| inject_on_next_turn \| silent` |
| `cancel_on_parent_interrupt` | `integer` NOT NULL DEFAULT `0` | `0` or `1` |
| `inline_grace_ms` | `integer` NOT NULL | Effective grace window |
| `max_duration_ms` | `integer` NOT NULL | Total background TTL |
| `deadline_at_ms` | `integer` NOT NULL | Absolute deadline timestamp |
| `heartbeat_at_ms` | `integer` NOT NULL | Last liveness/progress timestamp |
| `progress_current` | `integer` | Optional numeric progress |
| `progress_total` | `integer` | Optional numeric total |
| `progress_message` | `text` | Bounded progress message (`<= 280` chars) |
| `input_request_json` | `text` | Structured prompt/schema when `status = 'waiting_input'` |
| `result_summary_json` | `text` | Compact secret-scrubbed summary (`<= 4 KiB`) |
| `result_artifact_path` | `text` | Relative path confined under `<dataDir>/task-artifacts/<id>/` |
| `output_media_ids_json` | `text` NOT NULL DEFAULT `'[]'` | Canonical `MediaStore` ids produced by the task |
| `error_code` | `text` | Structured error code |
| `error_message` | `text` | Bounded secret-scrubbed error text |
| `retryable` | `integer` NOT NULL DEFAULT `0` | `1` only for verified transient failures on non-mutating/idempotent tasks |
| `auth_chain_snapshot_json` | `text` NOT NULL | Frozen `AuthChain` snapshot (`serializeAuthChainJson`) |
| `owner_principal_id` | `text` | Principal id from frozen snapshot |
| `created_at_ms` | `integer` NOT NULL | |
| `started_at_ms` | `integer` | |
| `detached_at_ms` | `integer` | |
| `updated_at_ms` | `integer` NOT NULL | |
| `completed_at_ms` | `integer` | Non-null once terminal |
| `notified_at_ms` | `integer` | Durable outbox marker (reset to `NULL` on `waiting_input -> running`!) |

Indexes:
- `uniqueIndex("agent_tasks_session_idempotency_unique").on(ownerSessionId, idempotencyKey)`
- `index("agent_tasks_owner_status_idx").on(ownerSessionId, status, updatedAtMs)`
- `index("agent_tasks_durable_status_idx").on(ownerDurableConversationId, status, updatedAtMs)`
- `index("agent_tasks_status_deadline_idx").on(status, deadlineAtMs)`
- `index("agent_tasks_outbox_idx").on(detached, notifiedAtMs, completedAtMs)`
- `index("agent_tasks_external_idx").on(driver, serverId, externalTaskId)`

### 4.2 `agent_task_events`

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `text` PK | `tev_<12hex>` |
| `task_id` | `text` NOT NULL FK -> `agent_tasks.id` (`onDelete: "cascade"`) | |
| `seq` | `integer` NOT NULL | Monotonic per-task sequence |
| `kind` | `text` NOT NULL | `created \| started \| detached \| progress \| input_required \| input_supplied \| heartbeat \| completed \| failed \| cancelled \| timed_out \| uncertain \| wakeup_sent \| reconciled` |
| `payload_json` | `text` NOT NULL DEFAULT `'{}'` | Compact secret-scrubbed event metadata |
| `created_at_ms` | `integer` NOT NULL | |

Index: `uniqueIndex("agent_task_events_task_seq_unique").on(taskId, seq)`.

---

## 5. Runtime Execution, Outbox & Wakeup Mechanics

### 5.1 State Transitions (`packages/core/src/tasks/task-policy.ts`)

- `queued` -> `running | cancelled | timed_out | failed`
- `running` -> `waiting_input | completed | failed | cancelled | timed_out | uncertain`
- `waiting_input` -> `running | cancelled | timed_out | failed | uncertain`
- `uncertain` -> `completed | failed | cancelled`
- Terminal states (`completed`, `failed`, `cancelled`, `timed_out`) are immutable except for stamping `notified_at_ms` once.

### 5.2 Dual-Signal Auto-Detach & Concurrency Pool (`AgentTaskManager`)

1. **Surface & Identity Resolution**: Reject `"realtime"` / `"sidechat"` fail-closed; resolve `ownerSessionId` (`conversations.id`), `rootConversationId` (`conversations.id`), `originRunId`, and `originMessageSeq` (`conversations.nextSeq`).
2. **Idempotency Lookup**: Compute `idempotencyKey` (only deterministic when `originToolCallId` or explicit caller key is non-empty; otherwise UUID-salted). Look up `(ownerSessionId, idempotencyKey)` and return existing handle or settled result on hit.
3. **Quota & Taint Gate**: Enforce per-session active cap (`4`), global active compute cap (`32`), per-tool `ToolSemaphore` (if provided, its `release()` callback is transferred to the driver's background `finally`!), and reject tainted chains spawning admin/MCP/mutating background tasks. Slot acquisition must be bounded by `inlineGraceMs` so waiting for a full semaphore never silently hangs past the grace window.
4. **Pre-Execution Ledger Commit**: Insert `agent_tasks` (`status = "queued"`, `detached = 0`) + `created` event. Maintain synchronous in-memory `activeSummaries` map for zero-SQLite SSE Hydrate-on-Connect.
5. **Driver Launch & Grace Race**:
   - Transition `queued -> running`, launch driver with `taskExecutionSignal` (independent of `turnWaitSignal`).
   - On `reporter.requestInput(...)`: release global compute worker slot while awaiting input, transition `running -> waiting_input`, persist `input_request_json`.
     - If `detached === 0` (occurred within `inlineGraceMs`): atomically set `detached = 1, detached_at_ms = now, notified_at_ms = now`, return `{ async: true, status: "waiting_input", taskId, inputRequest }` **inline** (preventing duplicate wakeup for the same `waiting_input` epoch!).
     - If `detached === 1` (already detached): leave `notified_at_ms = NULL` and flush immediately via `TaskWakeupDispatcher`.
   - On `supplyInput(...)`: verify a live in-memory input waiter OR driver `resumeWithInput` handler exists (fail closed with `task_not_resumable` otherwise!), re-acquire compute slot, atomically transition `waiting_input -> running` and **reset `notified_at_ms = NULL`**, clear `input_request_json`, and resume execution.
   - If `blockingMode === "always_async"`: immediately CAS `detached = 1, detached_at_ms = now`, trigger `onSessionHasActiveTasks`, return symbolic future handle.
   - If `blockingMode === "auto_detach"`: race driver settlement against `turnWaitTimer(effectiveInlineGraceMs)` (and `turnAbortSignal`):
     - Driver settles first -> CAS `WHERE id = ? AND detached = 0` -> stamp `notified_at_ms = now`, return inline result.
     - Grace timer fires first -> CAS `WHERE id = ? AND completed_at_ms IS NULL` setting `detached = 1, detached_at_ms = now` -> trigger `onSessionHasActiveTasks`, emit `agent_task.updated`, return symbolic future handle.
6. **Operator Retry (`admin.tasks.retry`)**:
   - Allowed only when `status IN ('failed', 'timed_out', 'cancelled', 'uncertain')`.
   - Requires `replay_payload_json IS NOT NULL` (else fail closed `retry_payload_unavailable`).
   - Rehydrates `authChainSnapshotJson` via `rehydrateAuthChain()` (rejecting tainted snapshots).
   - Inserts a **new** child task row (`parent_task_id = original.id`, `idempotency_key = "${original.idempotencyKey}:retry:${randomUUID()}"`) so the original forensic ledger remains immutable.

### 5.3 Coalesced Follow-Up Wakeup & Barrier Coordination (`TaskWakeupDispatcher`)

1. **Outbox Eligibility**: `detached = 1 AND notified_at_ms IS NULL AND (completed_at_ms IS NOT NULL OR status = 'waiting_input')`.
2. **`task_wait` Barrier Precedence**:
   - Whenever `task_wait` returns a settled or `waiting_input` task (BOTH on fast-path already-settled entry AND on slow-path barrier resolution), it atomically stamps `notified_at_ms = now` and calls `wakeupDispatcher.evict(ownerSessionId, taskId)`.
   - Inside `TaskWakeupDispatcher.flush()`, re-query `WHERE id IN (...) AND notified_at_ms IS NULL` right before sending so no evicted task can double-fire.
3. **Coalescing Window**: Per-`ownerSessionId` debounce buffer (`coalesceMs = 750ms`, immediate flush on `waiting_input`).
4. **Non-Tainting Delivery Routing**:
   - **`silent`**: stamp `notified_at_ms = now`, emit `agent_task.updated` SSE only.
   - **`inject_on_next_turn`**: add one-shot `prompt_hooks` (`kind: "context"`, `dedupeKey: "agent-task:<taskId>"`, `targetSessionId: ownerSessionId`) and stamp `notified_at_ms = now`.
   - **`auto_wake` (or `waiting_input`)**:
     - Query causal recency strictly via monotonic sequence: `COUNT(*) FROM messages WHERE conversation_id = ownerSessionId AND direction = 'inbound' AND seq > origin_message_seq` (`turnsSinceOrigin`).
     - Format compact `<task-events>` XML payload (with `taskId`, `toolName`, `status`, `elapsedMs`, `turnsSinceOrigin`, compact `resultSummary` / `error` / `inputRequest`, `outputMediaIds`, `hasArtifactOutput`).
     - **`chat` / `workspace`**: send via `SessionMessagingService.sendAgentMessage({ sessionId: ownerSessionId, direction: "system", source: "task-manager", senderName: "Tsukaima tasks", deliveryMode: "follow-up", messageId: "task-wakeup:<batchId>", requestId: "task-wakeup:<batchId>", text: formattedPayload })`.
       - **NEVER use `deliveryMode: "steer"`** (prevents `TurnAuthTracker` `mixedSteerTainted` on active user/admin turns!).
       - Add `TASK_WAKEUP_REQUEST_PREFIX = "task-wakeup:"` in `TurnAuthTracker` so wakeup turns explicitly pass `overrides: { isAdmin: false, turnBoundSender: null }` even on `webui` and `coding` workspaces.
       - Add `"task-manager"` to `SendAgentMessageInput["source"]` in `apps/server/src/services/session-messaging.ts`.
     - **`goal`**: invoke internal `GoalService.deliverTaskWakeup({ goalSessionId: ownerSessionId, taskIds, message: formattedPayload })` (bypasses user-facing `authorizeGoalControl`, verifies `goal.sessionId === ownerSessionId`, enqueues directly onto `GoalRunner` and wakes `waiting` goals).
     - Stamp `notified_at_ms = now` only after durable admission succeeds.

### 5.4 Ephemeral `<active-tasks>` Injection & Race-Free Auto-Discovery

- In `apps/server/src/services/context/turn-renderer.ts` (and `WorkspaceNativeRunner`), inject compact `<active-tasks>` (`<= 8` entries, `<= 600` chars) into ephemeral `<turn-context>` whenever `ownerDurableConversationId` has non-terminal or unacknowledged `uncertain` tasks (plus projected active `agent_links`), instructing the model NOT to spin-poll `task_get`.
- **Fix `NS_TOOLS` discovery race (`packages/core/src/harness/chat-host.ts`)**: refactor `recordDiscoveredTools` to delegate through `this.mutateToolAccess(...)` (serialized under `withConversationLock`), shrinking `chat-host.ts` and exposing a public `discoverTools(conversationId, names)` method called by `onSessionHasActiveTasks` to eagerly surface the 5 lazy `task_*` tools once a session detaches its first task.

---

## 6. Pluggable Task Drivers

### 6.1 `McpTaskDriver` (`plugins/mcp/src/task-driver.ts`)

1. **Client Capabilities & Elicitation Wiring**:
   - In `McpManager.#connect`, configure `new Client({ name, version }, { capabilities: { elicitation: { form: {} } } })` and register `client.setRequestHandler(ElicitRequestSchema, ...)`.
   - In the `ElicitRequestSchema` handler: read `externalTaskId = request.params._meta?.["io.modelcontextprotocol/related-task"]?.taskId`, look up the active `McpTaskDriver` execution for `(serverId, externalTaskId)`:
     - If `taskMode === "sync_only"` or no managed task matches -> return `{ action: "decline" }` fail-closed.
     - Otherwise await `reporter.requestInput({ kind: "elicitation", prompt: request.params.message, schema: request.params.mode === "form" ? request.params.requestedSchema : undefined })` and map response to `{ action: "accept", content }` / `{ action: "decline" }` / `{ action: "cancel" }`.
2. **Native SEP-1686 Execution (`driver = "mcp_native"`)**:
   - Pass `{ signal, timeout: maxTaskDurationMs, task: { ttl: maxTaskDurationMs }, onprogress: (p) => reporter.reportProgress({ current: p.progress, total: p.total, message: p.message }) }` to `client.experimental.tasks.callToolStream({ name, arguments }, CallToolResultSchema, options)`.
   - On `case "taskCreated"`: `await reporter.bindExternalTask({ driver: "mcp_native", externalTaskId: msg.task.taskId })`.
   - On `case "taskStatus"`: call `reporter.heartbeat()` and `reporter.reportProgress({ message: msg.task.statusMessage })` **without blocking the generator** — when `msg.task.status === "input_required"`, allowing the loop to continue lets `requestStream` immediately invoke `this.getTaskResult`, flushing the server's `elicitation/create` request into `ElicitRequestSchema`!
   - `cancel()`: call `client.experimental.tasks.cancelTask(externalTaskId)` + abort local stream.
   - `reconcile()`: after reconnect, call `client.experimental.tasks.getTask(externalTaskId)`:
     - `completed`: fetch **`await client.experimental.tasks.getTaskResult(externalTaskId, CallToolResultSchema, { signal, timeout: remainingMs })`** (explicit `CallToolResultSchema` mandatory to avoid SDK `undefined._zod` `TypeError`!) and run `McpMediaBridge.ingestToolOutput(...)`.
     - `working`: re-poll/watch until terminal.
     - `input_required`: if stdio transport (old process gone) -> fail/uncertain per Invariant #6; if HTTP transport without live elicitation stream -> settle `uncertain` (`restarted_waiting_input`) unless session re-attaches `getTaskResult`.
3. **Detached Legacy Execution (`driver = "mcp_detached"`)**:
   - Pass `{ signal: taskExecutionSignal, timeout: maxTaskDurationMs, onprogress: (p) => reporter.reportProgress({ current: p.progress, total: p.total, message: p.message }) }` to `client.callTool` (NEVER set string `_meta.progressToken` manually!).
4. **Media Staging TTL Alignment**:
   - Extend `McpMediaBridge.stageInputArguments(args, { ttlMs: maxTaskDurationMs })` -> `stageToTempFile` (`apps/server/src/services/plugin-media.ts`, raising `MAX_STAGE_TTL_MS` to `>= 3_600_000`) and run `staged.cleanup()` only in the driver's `finally`.
5. **Line-Budget Extraction**: Extract stdio/secret/transport helpers out of `plugins/mcp/src/service.ts` (`1,427 / 1,433`) into `plugins/mcp/src/transport-helpers.ts` BEFORE adding config/task hooks.

### 6.2 `PluginToolTaskDriver` (`packages/sdk/src/tool-extension-bridge.ts`)

- Accept optional `taskExecutor?: PluginToolTaskExecutorPort`.
- Only intercept tools where `policy.task?.blockingMode === "auto_detach" || policy.task?.blockingMode === "always_async"`. Tools defaulting to `"sync_only"` execute identically to today.
- Pass per-tool `semaphore.acquire` release callback into `taskExecutor` so `policy.maxConcurrent` stays held until the background driver finishes.

### 6.3 `ExecProcessTaskDriver` (`apps/server/src/services/tasks/exec-process-driver.ts`)

- First fix `packages/coding/src/executor.ts` (`257/700`) and `packages/coding/src/runner.ts` (`255/700`):
  - Forward `request.signal` in BOTH `createDirectProcessExecutor` and `createBwrapProcessExecutor`.
  - Add optional `onOutputChunk?: (stream: "stdout" | "stderr", chunk: Uint8Array) => void` and graceful process-group termination (`SIGTERM` to `-child.pid` -> `3_000ms` grace -> `SIGKILL`).
- `ExecProcessTaskDriver` runs strictly through the caller-authorized `ProcessExecutor` (`bwrap` for non-admin/tainted, `direct` for confined admin), never bypassing Bubblewrap with raw `child_process.spawn`.
- Buffers live tail in a 64 KiB RAM ring and spills full logs under `<dataDir>/task-artifacts/<taskId>/output.log` (capped at 10 MiB, verified via `assertConfinedTargetPath`).
- In `code_run` (`apps/server/src/services/code-run-tool.ts`), opt-in via explicit `asyncMode?: "sync" | "auto_detach" | "background"` (default `"sync"`); when managed, defer `collectSandboxOutputs` + `rm(workDir)` to driver completion `finally`.

### 6.4 `ExternalJobPollDriver` (`apps/server/src/services/tasks/external-job-driver.ts`)

- Single lock-free shared polling tick with adaptive `pollAfterMs` backoff, deadline checks, and `reconcile()`.
- Migrate `plugins/video-generation`: declare `blockingMode: "always_async"`, `sideEffect: "mutating"`.
- **Prevent Double-Delivery Regression**: when `sendToChat === true`, `video-generation` delivers media directly via `context.outbound.sendToConversation` and sets `wakeupPolicy: "inject_on_next_turn"` (or `"silent"`) so no duplicate reply turn fires; when `sendToChat === false`, use `wakeupPolicy: "auto_wake"`.
- Keep `video_job_status` as a thin backwards-compatible facade; remove `"plugins/video-generation/src/index.ts"` from `LEGACY_LINE_CEILINGS` in `tools/ops/file-budget.ts` once it drops `<= 700` lines.

---

## 7. Model Tools, AuthChain Wiring & Lifecycle Ordering

### 7.1 Model Tools (`apps/server/src/services/tasks/task-tools.ts`)

Reserve `RESERVED_TASK_TOOL_NAMES = ["task_list", "task_get", "task_wait", "task_cancel", "task_input"]` in `packages/core/src/harness/types.ts` and `reservedModelToolNames()`.

| Tool | Auth & Observer Rules |
| --- | --- |
| `task_list` | Same `ownerSessionId`; untainted admins see all session tasks; matching identified principals see own tasks; untainted same-session wakeup turns (`principal.id === null`) get read-only observer access (on `group` chats, non-admin-scoped tasks only). |
| `task_get` | Same read-only observer rules as `task_list`; paginated output capped at `8 KiB`/call. |
| `task_wait` | Bounded `timeoutMs <= 30_000`, `1..8` `taskIds`, `mode: "any" \| "all"`; forbidden on `realtime`/`sidechat`; evicts from coalescing buffer & stamps `notified_at_ms` on return. |
| `task_cancel` | Strictly requires untainted matching identified principal (`principal.id !== null && principal.id === taskPrincipal.id`) OR untainted admin (`principal_mismatch_denied` otherwise). Audits `agent_task.cancel`. |
| `task_input` | Strictly requires `status === "waiting_input"`, live resumable waiter, and same principal check as `task_cancel`. Audits `agent_task.input_supplied` (redacted). |

### 7.2 AuthChain & Surface Isolation Wiring

1. Add `"task.manage"` to `AgentCapability` (`packages/core/src/agent/types.ts`), `KNOWN_CAPABILITIES` (`packages/core/src/agent/auth-chain-snapshot.ts`), `REALTIME_DENIED_CAPABILITIES` (`packages/core/src/agent/auth-chain.ts`), and `DEFAULT_CHAT_CAPABILITIES` / `DEFAULT_CODING_CAPABILITIES` / `DEFAULT_GOAL_CAPABILITIES` / `maintenance` in `apps/server/src/services/auth-chain-factory.ts`.
2. Split `case "sidechat":` from `case "chat":` in `ToolPolicyGate` Stage 3 (`packages/core/src/agent/tool-policy-gate.ts`) to deny all tools on `sidechat` fail-closed.
3. Add `...RESERVED_TASK_TOOL_NAMES` to the fail-closed fallback branch of `computeOmittedSessionTools` (`apps/server/src/services/session-tool-policy.ts`).
4. Fix `tool-extensions.ts` to resolve `AuthChain` surface dynamically from `turnAuth.readConversationKind(durableConversationId)` (`"workspace" | "goal" | "chat"`), never hardcoding `"chat"`.

### 7.3 Deterministic Lifecycle Ordering (`apps/server/src/lifecycle/runtime-runner.ts`)

**Startup (`startLifecycleRuntime`)**:
1. Right after `pluginHost.start()` (BEFORE `transition("ready", "ready")`): run `taskRecovery.classifyOrphansOnBoot()` so crashed in-process `queued`/`running`/non-resumable `waiting_input` rows are immediately settled (`failed` or `uncertain`) before any turn observes stale ghosts.
2. Right after `transition("ready", "ready")` and `await graph.goalCoordinator.start()`: start `taskRecovery.reconcileRemoteTasks()` (`mcp_native` / `async_job`) and `taskWakeupDispatcher.start()` (replaying durable outbox `notified_at_ms IS NULL` + arming retention GC).

**Shutdown (`stopLifecycleRuntime`)**:
1. Stop `taskWakeupDispatcher.stop()` (leaving new completions in SQLite outbox) and set `taskManager.beginDrain()` (reject new admissions).
2. Stop `goalCoordinator.stop()`, `workspaceNative.dispose()`, and `conversationHost.close()` so no new turns start.
3. Run `await taskManager.drainAndPersistShutdown({ graceMs: 5_000 })` **WHILE `pluginHost` (MCP transports) and `domainDatabase` ARE STILL OPEN**:
   - Wait up to `5_000ms` for local tasks to settle naturally.
   - Detach local watchers for surviving remote `mcp_native`/`async_job` (`externalTaskId IS NOT NULL`) without cancelling remote jobs.
   - Abort remaining local `plugin_tool`/`mcp_detached`/`exec_process` tasks (`read_only`/`idempotent_write` -> `failed(server_restarted, retryable: true)`; `mutating` -> `uncertain(restarted_inflight)`).
   - Settle non-resumable in-process `waiting_input` closures (`restarted_waiting_input`).
4. Proceed to `pluginHost.stop()`, `cache.close()`, and `domainDatabase.$client.close()`.

---

## 8. WebUI Design & i18n

1. **Conversation Live Task Banner** (`apps/web/src/routes/(messaging)/_modules/active-tasks-banner.tsx`, `<= 300` lines):
   - Renders above composer in Chat & Workspace when active/waiting/`uncertain` tasks exist (`admin.tasks.list` + SSE `agent_task.updated` synced via Hydrate-on-Connect using synchronous `taskManager.listActiveTaskSummaries()`).
   - Live timer, progress bar, expandable paginated output drawer, **Cancel**, inline **Approve / Input** card (`waiting_input`), and **Retry** button (when replayable).
2. **URL-Synced `/tasks?tab=live|schedules` & `TasksSidebar`**:
   - Drive the active tab via URL search param (`?tab=live | schedules`, defaulting sensibly without breaking `/tasks/$scheduleId`) so BOTH `AdminShell`'s `<TasksSidebar />` and the main pane switch coherently between Live Agent Tasks (`agent-tasks-panel.tsx`, `<= 350` lines) and Schedules (`tasks-page.tsx`, kept strictly `<= 919` lines).
3. **Bilingual Copy**: Add all keys to `apps/web/messages/en.json` and `apps/web/messages/zh-cn.json`.

---

## 9. Module Map & File-Budget Plan (`tools/ops/file-budget.ts`)

| File | Archetype & Budget | Ratchet Strategy |
| --- | --- | --- |
| `packages/sdk/src/task-policy-types.ts` (new) + slice extraction from `types.ts` | domain (`<= 500`) | Keeps `packages/sdk/src/types.ts` safely `< 1,142` (currently `1,139`) |
| `packages/contracts/src/agent-tasks.ts` & `api/contract-admin-tasks.ts` (new) | contract (`<= 550`) | Mounted in `contract.ts` & `index.ts` |
| `packages/db/src/schema/agent-tasks.ts` (new) + Drizzle migration | schema (`<= 550`) | Re-exported in `packages/db/src/schema.ts` |
| `packages/core/src/tasks/{types,task-policy}.ts` (new) | domain (`<= 500`) | Pure state machine, grace clamping, idempotency derivation |
| `packages/core/src/harness/chat-host.ts` (edit) | legacy (`<= 1,209`) | Deduplicate `recordDiscoveredTools` via `mutateToolAccess` (net shrink + fixes `NS_TOOLS` lock race!) |
| `packages/coding/src/{executor,runner}.ts` (edit) | domain (`<= 700`) | Forward `request.signal`, `onOutputChunk`, PGID `SIGTERM -> SIGKILL` |
| `apps/server/src/services/tasks/{agent-task-store,agent-task-manager,task-wakeup-dispatcher,task-recovery,task-tools,exec-process-driver,external-job-driver}.ts` (new) | domain (`<= 500` each) | Focused single-responsibility services; zero `TsukaimaLifecycle` imports |
| `apps/server/src/lifecycle/task-coordinator.ts` (new) | domain (`<= 400`) | Grouped as single `taskRuntime` field on `LifecycleDomainGraph` (`domain-wiring.ts < 700`, `lifecycle.ts` untouched at `397/400`) |
| `apps/server/src/rpc/tasks.ts` (new) | rpc-handler (`<= 400`) | Mounted in `rpc/index.ts` (`rpc/admin.ts` untouched) |
| `plugins/mcp/src/{transport-helpers,task-driver}.ts` (new) | domain (`<= 400`) | Extraction keeps `plugins/mcp/src/service.ts` safely under `1,433` |
| `plugins/video-generation/src/index.ts` (edit) | domain (`<= 700`) | Shrinks `<= 700`; remove stale entry from `LEGACY_LINE_CEILINGS` in PR 4 |
| `apps/web/src/routes/(messaging)/_modules/active-tasks-banner.tsx` & `(tasks)/_modules/agent-tasks-panel.tsx` (new) | ui-component (`<= 450`) | Keeps `tasks-page.tsx <= 919` |

---

## 10. Phased Implementation Plan & Acceptance Criteria

Every PR ends with `bun run check:budget`, `bun run typecheck`, `bun run lint`, `bun run format:check`, and targeted `bun test`; PR 5 runs full `bun run check` + `bun run --filter '@tsukaima/web' build`.

| PR | Scope | Mandatory Acceptance Tests |
| --- | --- | --- |
| **PR 1** | Contracts (`agent-tasks.ts`, `contract-admin-tasks.ts`, `mcp.ts` task fields, `live-events.ts`), SDK (`task-policy-types.ts`, `types.ts` slice extraction, `PluginHookName`), DB schema (`agent-tasks.ts` + generated Drizzle migration), Core (`packages/core/src/tasks/*`, `KNOWN_CAPABILITIES` `"task.manage"`, `ToolPolicyGate` `sidechat` split, `chat-host.ts` `discoverTools` lock fix), `AgentTaskStore`, `AgentTaskManager`, `TaskRecovery`. | Domain FK resolution (`conversations.id` vs `durableConversationId`); `realtime`/`sidechat` fail-closed; non-empty vs empty `originToolCallId` idempotency; atomic inline vs detach CAS race; crash recovery (`read_only` -> `failed(retryable)` vs `mutating` -> `uncertain`, non-resumable `waiting_input` -> settled); `admin.tasks.retry` child-row replay; `taskId` regex & artifact confinement; Drizzle migration test. |
| **PR 2** | `tool-extension-bridge.ts` explicit opt-in dual-signal auto-detach (with background `ToolSemaphore` release & full `ToolInvocationContext` forwarding); `TaskWakeupDispatcher` (750ms coalescing, `follow-up` delivery, `messageId`/`requestId` dedup, `TASK_WAKEUP_REQUEST_PREFIX` `isAdmin: false` in `TurnAuthTracker`, `GoalService.deliverTaskWakeup`, `notified_at_ms` reset & `task_wait` eviction); `<active-tasks>` ephemeral renderer; `task_*` tools (strict cancel/input principal guard + read-only wakeup observer) + auto-discovery. | Default `sync_only` never detaches; opt-in `auto_detach` inline-fast vs detach-slow; `maxConcurrent` semaphore stays held while detached & compute slot releases during `waiting_input`; active turn is NOT tainted when wakeup arrives (`follow-up`); `webui`/`coding` wakeup runs with `isAdmin: false`; wakeup turn can read `task_get` but cannot `task_cancel`/`task_input`; 3 completions coalesce into 1 wakeup; `waiting_input -> running -> completed` notifies both phases cleanly; `task_wait` suppresses duplicate wakeup. |
| **PR 3** | `McpTaskDriver` (SEP-1686 `callToolStream` + `ElicitRequestSchema` + `onprogress` + explicit `CallToolResultSchema` in `getTaskResult` + paginated `taskSupport`/`cacheToolMetadata` + `McpMediaBridge` `ttlMs`) & `ExecProcessTaskDriver` (`executor.ts`/`runner.ts` signal + chunk streaming + PGID `SIGTERM -> SIGKILL`, `code_run` explicit `asyncMode` & deferred `workDir` cleanup). | Fake SEP-1686 MCP server (`taskCreated` -> `onprogress` -> `input_required` / `elicitation/create` -> `task_input` -> `completed` & post-restart `getTaskResult` reconciliation); `sync_only` + `taskSupport: "required"` declines elicitation fail-closed; legacy slow MCP auto-detach + cancel; `code_run` background run collects `output/` media before `workDir` cleanup & honors `bwrap` isolation. |
| **PR 4** | `ExternalJobPollDriver`, `video-generation` migration (preserving `sendToChat` no-double-delivery & removing stale ceiling from `file-budget.ts`), lifecycle `task-coordinator.ts` & exact boot/shutdown ordering in `runtime-runner.ts`. | `video-generation` runs lock-free, survives restart reconciliation, and never double-sends when `sendToChat: true`; shutdown stops wakeup -> closes host -> drains 5s while MCP still open -> stops plugins; boot classifies local orphans pre-`ready` and reconciles remote tasks + replays outbox post-`ready`. |
| **PR 5** | `apps/server/src/rpc/tasks.ts`, `event-stream.ts` (`agent_task.updated` + sync Hydrate-on-Connect), WebUI `ActiveTasksBanner` + `AgentTasksPanel` + URL-synced `/tasks?tab=live\|schedules` in `TasksSidebar`, bilingual `en.json` & `zh-cn.json`, traceability updates (`docs/specs/README.md`, `docs/architecture/literature-grounded-design.md`). | RPC auth, validation & audit tests; SSE hydrate-on-connect test; WebUI build (`bun run --filter '@tsukaima/web' build`) & full `bun run check`. |
