# Agent Workflow Isolation, Principal-Driven Tool Unification, MCP Offloading, and Bidirectional Steering

Status: Reviewed (2 independent cross-review audits resolved — 23 findings addressed) — Ready for PR 1–PR 5 implementation
Baseline: `v0.58.4` (`b35e194`)
Related specs: `agent-base-and-capability-chain.md`, `workspace-agent-execution.md`, `goal-execution-surface.md`, `core-plugin-decoupling-and-pruning.md`, `module-decomposition-and-file-budget.md`
Related ADRs: `0009-chat-workspace-separation.md`, `0010-tanstack-ai-harness.md`, `0011-goal-execution-surface.md`

## 1. Problem Statement & Current Codebase Audit (`v0.58.4`)

Although `packages/core/src/agent/` already provides `AuthChain`, `ToolPolicyGate`, `AgentBase`, and `SubagentBus`, the server wiring in `apps/server/src/` still mixes legacy and V2 abstractions across four structural fault lines:

1. **Flat Tool Registration with Fragile Denylist Patching**:
   - `apps/server/src/lifecycle/tool-extensions.ts` (`buildDynamicHostExtensions`) registers 14 tool extensions onto the same `TanStackConversationHost` instance, relying on a 183-line denylist in `apps/server/src/services/session-tool-policy.ts` (`computeOmittedSessionTools`) to strip tools per session kind.
   - `apps/server/src/lifecycle/goal-coordinator.ts` (L215–228) and `goal-host-turn.ts` run Goal turns on the shared `TanStackConversationHost`, while `packages/core/src/harness/surface-isolation.ts` (`filterToolsForSurface`) collapses `"chat"` and `"goal"` into one branch.
   - `apps/server/src/services/workspace-native-runner.ts` (1,885/1,886 lines) creates a separate `HarnessHost` and hand-wires `additionalTools`, leaving `PluginHost` MCP tools unavailable inside workspaces while dumping them into chat.
2. **Duplicated `admin_*` Tool Naming & Disconnected Auth Chains**:
   - `tool-extensions.ts` simultaneously registers legacy `admin_exec`, `admin_file_*`, `admin-runtime-tools.ts`, and `admin-settings-tools.ts` alongside consolidated `admin_host`, `admin_config`, `admin_runtime`, plus `code_run` and native workspace `bash` / `read` / `write` / `edit`.
   - `plugins/mcp/src/auth.ts:4-11` (`isAdminMcpCaller`) blindly returns `true` for every `chatKind === "workspace"` session, which would allow non-admin task workspaces to invoke admin MCP servers.
   - `apps/server/src/lifecycle/turn-auth-tracker.ts:122-129,316-321` stores `sender: null` on WebUI turns without `senderExternalId`, falsely tainting WebUI `AuthChain`s.
   - `apps/server/src/lifecycle/workspace-coordinator.ts:415-450` reconstructs `WorkspaceCompletionPrincipal` (`forceAdmin: true`) by re-reading OneBot admin config instead of carrying a persisted, immutable `AuthChain` snapshot.
   - `packages/coding/src/executor.ts:166-178,208-213` only probes `bwrap --version` (fail-open under blocked user namespaces) and mounts `inputs/` writable; `workspace-native-runner.ts:1176,1185` enables unconfined `allowHostRead: true` and `bashMode: "host"`.
3. **Synchronous Heavy MCP Execution on the Chat Surface**:
   - `plugins/mcp/src/service.ts` registers discovered MCP tools with `surface: "chat"` or `"both"`, bloating chat prompts with large JSON schemas and blocking chat turns on multi-step external MCP workflows.
   - `scope: "everyone"` + `stdio` MCP servers run unsandboxed on the host, and `McpMediaBridge.stageInputArguments()` does not verify `mediaId` ownership against the caller's conversation.
4. **Unwired `SubagentBus`, Disconnected IDs, and One-Way Completion Callbacks**:
   - `SubagentBus` (`packages/core/src/agent/subagent-bus.ts`) and `subagent-tools.ts` have zero production call sites in `apps/server/src/lifecycle/`.
   - Chat (`conversations.id`), Workspace (`workspace_sessions.id` / `coding_tasks.id`), and Goal (`goals.id`) lack a unified durable correlation chain, and workspaces cannot steer mid-run questions or blockers back to Chat.

## 2. Non-Negotiable Invariants

1. **Constructive Surface Isolation (Allowlist Only)**: Every `AgentSurface` (`chat`, `workspace`, `goal`, `maintenance`) is assembled by its own allowlist factory (`SurfaceToolAssembler`), backed by per-surface tool resolution on `TanStackConversationHost` (for `chat` and `goal`) and `WorkspaceNativeRunner` (for `workspace`).
2. **Principal-Driven Execution Routing (Zero `admin_*` Tool Names)**: Tool names describe semantic capability (`exec`, `fs_read`, `fs_write`, `fs_edit`, `fs_list`, `config`, `runtime_control`, `mcp_manage`, `mcp.*`). Runtime execution targets are resolved strictly from `AuthChain.principal.isAdmin && !AuthChain.tainted`.
3. **Fail-Closed Sandbox Isolation for Non-Admin / Tainted Principals**: Any `exec` or `fs_*` invocation where `!chain.principal.isAdmin || chain.tainted` MUST bind unconditionally to `BwrapProcessExecutor` (`--unshare-all` verified probe, `--ro-bind <inputsDir> <inputsDir>`, `readOnlySubpaths: ["inputs"]`, `network: "none"`). If `bwrap` or user namespaces are unavailable, execution fails closed with `SandboxUnavailableError`. `TSUKAIMA_CODE_RUN_ALLOW_HOST`, `allowHostRead`, and `runHostCommand` bypasses are removed.
4. **Monotonic Persisted `AuthChain` Snapshot**: Full serializable `AuthChain` snapshots (`effectiveCapabilities`, `deniedCapabilities`, `deniedTools`, `lineage`, `taintReason`, `expiresAtMs`, `platformConversationId`, `inheritedHookIds`) are frozen at spawn time in SQLite and rehydrated fail-closed (rejecting unrecognized hook IDs) across restarts and hibernation.
5. **Non-Privileged Upstream Callbacks & Principal-Safe Steering**: Upstream `parent_steer` and completion callbacks waking Chat NEVER execute with `forceAdmin: true` (restricted to notification/reply + `agent_steer`). Cross-user steers targeting an admin workspace are rejected fail-closed with `principal_mismatch_denied` (with explicit WebUI operator takeover rules).
6. **Harness-First / No-Hardcoded-Agent-Text**: Upstream steer events are delivered as structured system events so the Chat Agent composes natural persona-consistent replies.
7. **File Budget & TypeScript Strictness**: All changes obey `bun run check:budget` (`tools/ops/file-budget.ts`, extracting helpers rather than growing pinned legacy files and cleaning `LEGACY_LINE_CEILINGS` whenever legacy files drop `<= 700` lines or are removed) and `exactOptionalPropertyTypes: true`.

## 3. Surface-Scoped Tool Isolation (`SurfaceToolAssembler`)

Replace flat registration in `apps/server/src/lifecycle/tool-extensions.ts` with `apps/server/src/lifecycle/surface-tool-assembler.ts`, mounting disjoint allowlist registries per surface (`chat`, `workspace`, `goal`, `maintenance`).

### 3.1 Surface Tool Matrix

| Surface | Host Runtime | Allowed Tool Registry (Allowlist) | Strictly Forbidden Tools |
| --- | --- | --- | --- |
| `chat` | `TanStackConversationHost` (`chat` catalog) | `memory_*`, `chat_self_tune_*`, `schedule_*`, `prompt_*`, `media_gen_*`, `hook_schedule`, `hook_list`, `workspace_dispatch`, `goal_start/list/status/pause/resume/stop`, `agent_steer`, `agent_status`, `agent_stop`, plugins with `executionClass: "inline_fast"` | `exec`, `fs_*`, `config`, `runtime_control`, `mcp_manage`, heavy `mcp.*`, `coding_*`, `workspace_todo`, `parent_steer` |
| `workspace` | `WorkspaceNativeRunner` | `exec`, `fs_read`, `fs_write`, `fs_edit`, `fs_list`, `workspace_todo`, `coding_*` & `workspace_git_identity` (admin coding only), `config` (admin), `runtime_control` (admin), `mcp_manage` (admin), scoped `mcp.*` (mounted per task), `parent_steer` | `chat_self_tune_*`, `goal_start`, `workspace_dispatch` (no nested workspaces), `schedule_*` |
| `goal` | `TanStackConversationHost` (`goal` catalog) | `device_observe`, `device_act`, `device_exec` (admin only), `goal_checkpoint`, `parent_steer` | `exec`, `fs_*`, `config`, `runtime_control`, `mcp.*`, `goal_start`, `workspace_dispatch`, `agent_spawn` |
| `maintenance` | `WorkspaceNativeRunner` (`maintenance` profile) | `data_hygiene_*`, `tool_compression_*` (scoped to assigned run) | `exec`, `fs_*`, `config`, `runtime_control`, `mcp.*`, `parent_steer`, all spawn tools |

### 3.2 Surface Enum Reconciliation & Defense-in-Depth

- Reconcile `AgentSurface` (`packages/core/src/agent/types.ts`) to support `"workspace"` alongside legacy `"coding"` alias (`SURFACE_TRANSITIONS`: `chat -> {workspace, coding, goal, sidechat, maintenance}`, `workspace/coding -> {sidechat, maintenance}`, `goal/sidechat/maintenance -> empty`).
- Update `packages/core/src/harness/types.ts` with `RESERVED_EXEC_TOOL_NAMES` (`exec`, `fs_read`, `fs_write`, `fs_edit`, `fs_list`, `bash`, `read`, `write`, `edit`, `config`, `runtime_control`, `mcp_manage`) and update `reservedModelToolNames()` + `RESERVED_WORKSPACE_TOOL_NAMES` to prevent plugin/MCP shadowing.
- Expand `ToolPolicyGate` Stage 3 (`packages/core/src/agent/tool-policy-gate.ts`) to enforce the full 4-surface isolation matrix (including `"admin.mcp"` in `ADMIN_ONLY_CAPABILITIES`). Root `chat` chains receive delegatable `workspace.*` capabilities according to `ConversationPolicy` so `deriveChildAuthChain` intersection works cleanly while Stage 3 forbids direct execution of workspace tools on `chat`.

## 4. Principal-Driven Permission Chain & Unified Execution Backend

### 4.1 Removal of `admin_*` Naming

| Deprecated Tools / Modules | Unified Tool Name | Admin Principal (`isAdmin && !tainted`) | Regular / Tainted Principal |
| --- | --- | --- | --- |
| `admin_exec`, `admin_host(exec)`, `code_run`, `bash` | `exec` | Confined `HostWorktreeExecutor` / task data dir + two-phase audit | Unconditional `BwrapProcessExecutor` (`--unshare-all`, `network: "none"`, fail-closed) |
| `admin_file_*`, `admin_host(read/write/list)`, `read/write/edit` | `fs_read`, `fs_write`, `fs_edit`, `fs_list` | Confined to `[worktreePath, <DATA_DIR>/skills, <DATA_DIR>/mcp, ...adminSkillRoots]` (raw `<DATA_DIR>` excluded) | Confined to scratch root (`inputs/` read-only via `--ro-bind` & `readOnlySubpaths`, `output/` read-write) |
| `admin_config`, `admin-settings-tools.ts` | `config` | Reads/updates runtime, model, policy, plugin settings | Hidden and hard-denied (`admin_required`) |
| `admin_runtime`, `admin-runtime-tools.ts`, `runtime_restart*` | `runtime_control` | Schedules safe restart & runtime diagnostics | Hidden and hard-denied (`admin_required`) |
| 9 `mcp_*_server` tools (`plugins/mcp/src/tools.ts`) | `mcp_manage` | Consolidated action-dispatched MCP server & OAuth management | Hidden and hard-denied (`admin_required`) |

### 4.2 `ExecutionTargetRouter` (`apps/server/src/services/execution-target-router.ts`)

`resolveExecutionTarget()` selects `"bwrap_sandbox"` unconditionally whenever `!chain.principal.isAdmin || chain.tainted`. For untainted admins, `"coding"` binds to the assigned Git worktree and `"mcp_task" | "compute"` binds to `<TSUKAIMA_DATA_DIR>/tasks/<sessionId>` with confined `adminAllowedRoots` (excluding raw `<TSUKAIMA_DATA_DIR>`).

### 4.3 `createBwrapProcessExecutor` Hardening (`packages/coding/src/executor.ts`)

- `probe()` executes a real `bwrap --unshare-all --ro-bind / / true` namespace test and reports `available: false` (`namespace_denied`) if seccomp/AppArmor blocks user namespaces.
- `exec()` honors `readOnlyMounts` (`--ro-bind`), `writableCwd`, and `network: "none"` (`--unshare-net`).

## 5. Heavy MCP Offloading to Dedicated Task Workspaces

1. **Contract & SDK (`packages/contracts/src/mcp.ts`, `packages/sdk/src/types.ts`)**: Add `executionClass: "inline_fast" | "workspace_task"` (default `"workspace_task"`) to `ToolPolicy` and all four MCP server schemas (`mcpServerConfigSchema`, `mcpServerCreateSchema`, `mcpServerUpdateSchema`, `mcpServerConfigViewSchema`).
2. **Compact MCP Directory (`plugins/mcp/src/directory.ts`)**: Expose `listMcpDirectory(principal)` returning `{ serverId, name, description, scope, connected, toolCount }` without full JSON schemas for Chat context injection. Remove `isAdminMcpCaller()`'s blind `chatKind === "workspace"` privilege shortcut.
3. **Unified `workspace_dispatch` (`apps/server/src/services/workspace-dispatch-tool.ts`)**: Consolidates `workspace_spawn` and `sandbox_spawn` with `{ title, goal, taskKind: "coding" | "mcp_task" | "compute", mcpServers?, inputMediaIds?, references?, modelProvider?, model?, thinking?, baseRef?, mode? }`. Enforces `admin_required` + `workspaceDelegationEnabled` for `"coding"`, and `sandboxWorkspaceEnabled` + `SANDBOX_MAX_ACTIVE_PER_PARENT` for non-admin `"compute"` / `"mcp_task"`.
4. **Scoped Workspace MCP Bridge (`apps/server/src/services/workspace-mcp-bridge.ts`)**: Mounts only requested `mcpServers` into `WorkspaceNativeRunner`, filtered by `AuthChain`:
   - Tainted chains are denied all MCP tools (consistent with `TAINT_SAFE_CAPABILITIES`).
   - Non-admin workspaces mount only `scope: "everyone"` servers, disallowing unsandboxed `stdio` servers unless explicitly operator-opted-in.
   - `mediaId` inputs are ownership-checked against `chain.rootConversationId`.

## 6. Durable ID Lineage & Bidirectional `AgentSteerBus`

### 6.1 Correlation Envelope & SQLite Schema (`packages/db/src/schema/agent-lineage.ts`)

- **`agent_links`**: `agentId` (PK), `traceId` (indexed), `rootConversationId` (FK -> `conversations.id` cascade), `parentAgentId` (nullable, indexed), `surface` (`chat | workspace | goal | maintenance`), `targetSessionId` (nullable FK), `goalId` (nullable FK), `chainId`, `authChainSnapshotJson` (full serializable `AuthChain` + `inheritedHookIds`), `title`, `status` (`running | waiting_for_parent | paused_awaiting_user | completed | failed | cancelled`), `pendingQuestionId` (nullable), `createdAtMs`, `updatedAtMs`.
- **`agent_steers`**: `id` (PK, `str_<12hex>`), `traceId` (indexed), `fromAgentId`, `toAgentId` (indexed), `direction` (`downstream | upstream`), `kind` (`steer | follow_up | progress | question | blocker | approval_request | reply | completed`), `replyToSteerId` (nullable), `awaitReply` (integer 0/1), `senderPrincipalJson`, `payloadJson`, `deliveryStatus` (`queued | delivered | answered | expired | rejected`), `createdAtMs`, `deliveredAtMs` (nullable integer).
- **`workspace_sessions` & `goals` extensions (nullable for backwards compatibility)**: add nullable `traceId`, `chainId`, `agentId`, `authChainSnapshotJson`; extend `workspace_sessions.workspaceKind` to `["coding", "maintenance", "sandbox", "mcp_task", "compute"]` and add `mcpServersJson` (`default("[]")`). Legacy `null` rows fail closed as non-admin.

### 6.2 Bidirectional Steer Protocol (`apps/server/src/lifecycle/agent-steer-coordinator.ts`)

- **Downstream (`Chat -> Workspace / Goal`)**: Chat's `beforeModel` injects a compact **Active Linked Agents** index (`agentId`, `surface`, `status`, `title`, `pendingQuestionId`). Chat invokes `agent_steer(targetAgentId, message, mode, replyTo?)`:
  - Verifies ancestor lineage in `agent_links`.
  - If target `authChainSnapshot.principal.isAdmin === true` and caller is a different/non-admin speaker (excluding explicit WebUI operator takeover), **rejects** with `principal_mismatch_denied`.
  - If target is non-admin and steered by a different speaker, taints target to `TAINT_SAFE_CAPABILITIES` (reply-only).
  - For Goal targets in `paused` / `needs_attention`, maps `waiting_for_parent -> waiting` / `paused_awaiting_user -> needs_attention` and calls `GoalService.resumeGoal` alongside `sendToGoal`.
- **Upstream (`Workspace / Goal -> Chat`)**: Workspaces and Goals invoke `parent_steer(kind, message, awaitReply?, outputMediaIds?)`:
  - `awaitReply: false`: rate-limited (5s cooldown for `progress`) structured event waking Chat under a non-privileged notification principal (`chat.reply` + `agent_steer` only, never `forceAdmin: true`).
  - `awaitReply: true`: persists `pendingQuestionId`, transitions link to `waiting_for_parent`, releases execution lock / pauses watchdogs, and wakes Chat to ask the user naturally.
  - **Hibernation Sweep**: `waiting_for_parent` links idle > 30m transition to `paused_awaiting_user` (releasing in-memory session handles); a later `agent_steer(replyTo)` hot-rehydrates the persisted `authChainSnapshotJson` and `mcpServersJson`.

## 7. Phased Implementation Batches & Acceptance Criteria

Every PR ends with `bun run check:budget`, `tsc`, `oxlint`, `oxfmt --check`, and targeted `bun test` suites:

| PR | Scope & Key Modules | Acceptance Criteria |
| --- | --- | --- |
| **PR 1** | Durable Lineage & Persisted `AuthChain` (`packages/contracts/src/agent-lineage.ts`, `packages/db/src/schema/agent-lineage.ts` + migration, `packages/core/src/agent/auth-chain-snapshot.ts`, `apps/server/src/services/agent-lineage-store.ts`, WebUI `noteTurnSender` taint fix). | Snapshot round-trip + fail-closed unknown hook test; Drizzle migration applies cleanly on existing DBs; WebUI turns are never falsely tainted. |
| **PR 2** | Constructive Surface Tool Isolation (`packages/core/src/harness/surface-isolation.ts`, `types.ts`, `ToolPolicyGate` Stage 3, `SubagentBus.steer` principal-mismatch guard, `apps/server/src/lifecycle/surface-tool-assembler.ts`). | Zero cross-surface tool leakage across `chat`, `workspace`, `goal`, `maintenance`; Stage 3 blocks all reserved exec/admin/mcp tools on forbidden surfaces. |
| **PR 3** | Unified Execution Router & De-`admin_*` Tools (`packages/coding/src/executor.ts` bwrap probe + `--ro-bind`, `worktree.ts` `readOnlySubpaths`, `execution-target-router.ts`, `unified-exec-tools.ts`, `unified-admin-tools.ts`, prompt & reserved-name updates). | Non-admin `exec` always runs in `bwrap_sandbox` (fail-closed if unavailable); `fs_write` into `inputs/` rejected; admin `exec`/`fs_*` confined to worktree + `skills/`/`mcp/`; non-admin `config`/`runtime_control` returns `admin_required`. |
| **PR 4** | Heavy MCP Offloading (`packages/contracts/src/mcp.ts`, `plugins/mcp/src/directory.ts`, `workspace-mcp-bridge.ts`, `workspace-dispatch-tool.ts`). | Heavy MCP tools default to `workspace_task`; Chat receives compact directory; `workspace_dispatch` enforces `ConversationPolicy` & concurrency caps; non-admin workspaces mount only `scope: "everyone"` non-stdio MCP tools; tainted chains denied all MCP tools. |
| **PR 5** | Bidirectional `AgentSteerBus` (`apps/server/src/lifecycle/agent-steer-coordinator.ts`, `apps/server/src/services/agent-steer-tools.ts`). | End-to-end tests verify downstream follow-up steer, upstream `parent_steer(awaitReply: true)` pause & reply resume, 30m hibernation hot-rehydration, non-privileged upstream notification principal, and group-chat cross-user rejection. |
