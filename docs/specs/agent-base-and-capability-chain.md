# AgentBase, Capability AuthChain, Native Subagents, and Tool Consolidation

Status: Reviewed (2 independent cross-review audits resolved) — Ready for PR 11–PR 15 implementation
Target branch: `feat/linux-native-agent-binary-transport` (PR 11–PR 15)
Related specs: `chat-agent-runtime-refactor.md`, `workspace-agent-execution.md`, `goal-execution-surface.md`, `module-decomposition-and-file-budget.md`

## 1. Problem Statement & Current Codebase Audit

Tsukaima has evolved five parallel LLM/agent execution stacks, four overlapping async spawn toolsets, an over-engineered sandbox layer, and fragmented administrative tools with duplicated authorization logic.

### 1.1 Fragmented Agent Runtimes

| Runtime Stack | Key Files | Lines | Overlap & Pain Points |
| --- | --- | --- | --- |
| Chat + Goal host | `packages/core/src/harness/chat-host.ts` | 3,211 | Handles interactive chat, background proactive turns, and Goal turns inside one monolithic host. |
| Workspace runners | `apps/server/src/services/workspace-native-runner.ts`, `packages/coding/src/tanstack-workspace-runner.ts`, `plugins/acp/src/workspace-executor.ts` | 4,513 | Three separate runners; `workspace_sessions.workspaceKind` mixes `"coding"`, `"maintenance"`, and `"sandbox"`; `workspace-native-runner.ts` duplicates `runtime_restart*`. |
| Goal runner | `apps/server/src/services/goals/goal-runner.ts`, `goal-service.ts`, `device-goal-adapter.ts` | 1,593 | Independent state machine, watchdog, heartbeat, and `goal_*` spawn/steer tools overlapping workspace/subagent orchestration. |
| Sidechat & Gate | `apps/server/src/services/sidechat.ts`, `conversation-gate.ts` | 750 | Bespoke single-shot classifiers outside the unified profile/budget registry. |
| Maintenance & Compression | `apps/server/src/services/tool-compression.ts`, `tool-compression-tools.ts`, `data-hygiene.ts`, `data-hygiene-tools.ts` | 2,901 | Bespoke background runners with separate `hygiene_spawn` / `tool_compression_spawn` tools and custom `authorize*` checks. |

### 1.2 Over-Engineered Sandbox & Overlapping Spawn Tools

- `packages/coding/src/sandbox.ts` (1,157 lines) + `apps/server/src/services/sandbox-files.ts` (438 lines) couple Bubblewrap namespace orchestration, scratch directories, host fallback, and git working-tree export (`exportCommittedTree` / `copyWorkingTree`) into a single heavyweight module.
- Four separate spawn/control toolsets exist on the chat surface:
  - `workspace_spawn` / `workspace_status` / `workspace_send`
  - `sandbox_spawn` / `sandbox_status` / `sandbox_send`
  - `goal_start` / `goal_status` / `goal_send` / `goal_pause` / `goal_resume` / `goal_stop`
  - `hygiene_spawn` / `tool_compression_spawn`

### 1.3 Fragmented `admin_*` Tools & Duplicated Authorization

- Five tool modules (`admin-ops-tools.ts`, `admin-runtime-tools.ts`, `admin-settings-tools.ts`, `data-hygiene-tools.ts`, `tool-compression-tools.ts`) register 30+ narrow tools, inflating system prompt tool schemas and scattering audit logging.
- Multiple independent `authorize*` helpers exist across `admin-ops-tools.ts`, `admin-runtime-tools.ts`, `admin-settings-tools.ts`, `data-hygiene-tools.ts`, `tool-compression-tools.ts`, `workspace-authorization.ts`, `goal-authorization.ts`, and `plugins/device-control/src/policy-fence.ts` (`evaluateCallerAuthorization`).
- `TurnAuthTracker` (`apps/server/src/lifecycle/turn-auth-tracker.ts`) maintains separate maps (`turnSenders`, `workspaceCompletionPrincipals`, `goalPrincipals`) with ad-hoc fail-closed `mixedSteer` handling rather than a single composable capability chain.

## 2. Design Principles & External Benchmarks

This architecture synthesizes proven patterns from four production agent systems while avoiding their known pitfalls:

1. **Pi (`pi-agent-core` / `pi-coding-agent`)**: Thin core turn loop + declarative profile/extension composition (`beforeModel`, `beforeToolCall`, `afterToolCall`, `beforeCompaction`).
2. **Claude Agent SDK**: Deterministic multi-stage tool permission pipeline (`Deny -> PreToolUse Hooks -> Policy/Capability -> Ask -> Allow`). We explicitly avoid the Claude Code subagent hook-bypass pitfall (GitHub #27661 / #21460) by making parent `deny` rules and `PreToolUse` hooks **strictly inherited, non-removable, and fail-closed on error/timeout** in child `AuthChain`s.
3. **OpenCode**: Strict separation between primary interactive agents and scoped subagents, where subagents run with explicit tool/capability allowlists and static surface-transition rules.
4. **OpenAI Codex CLI & Agents SDK**: Bounded native multi-agent delegation (`maxDepth = 1` default, `maxConcurrentChildren = 6`), structured lifecycle tools (`agent_spawn` / `agent_steer` / `agent_status` / `agent_stop`), cascading cancellation via `AbortController`, and shared budget accounting.

### Non-Negotiable Invariants

- **Monotonic Capability & Privilege Attenuation**: A child agent can NEVER gain a capability, surface, or `isAdmin` privilege that its parent `AuthChain` does not hold. Downstream services MUST NOT re-synthesize `isAdmin` via `resolveImCallerContext` once an `AuthChain` is bound.
- **Fail-Closed Mixed Steer (Allowlist Tainting)**: When an active run receives a steer from a different speaker or unauthenticated source, `taintAuthChain()` narrows `effectiveCapabilities` to `chain.effectiveCapabilities ∩ {"chat.reply", "memory.read"}`, sets `principal.isAdmin = false` and `principal.id = null`, without poisoning queued independent scheduled or workspace-completion turns.
- **Crash-Safe Goal Preservation**: `GoalRunner` remains the outer durable SQLite state machine, scheduler, `stepTimeoutMs` (180s) watchdog, `touchHeartbeat`, and `sideEffectPending` owner; `observeTimeoutMs` (30s) and `hasTargetTimeoutMs` (10s) remain in `createPluginDeviceGoalPort`.
- **Fail-Closed `code_run` Isolation**: `code_run` on non-admin / IM surfaces unconditionally requires `ProcessExecutor.isolated === true` (`BwrapExecutor`) and fails closed with `SandboxUnavailableError` if `bwrap` is unavailable, completely decoupled from `TSUKAIMA_CODING_SANDBOX`.
- **File Budget & TypeScript Strictness**: Every new or modified file must obey `tools/ops/file-budget.ts` (`composition-root <= 400`, `rpc-handler <= 400`, `ui-component <= 450`, `contract-or-schema <= 550`, `domain-module <= 700`, `test <= 900`), clean up `LEGACY_LINE_CEILINGS` whenever a legacy file drops `<= 700` lines or is removed (`stale-legacy-ceiling` / `missing-legacy-file`), and satisfy `exactOptionalPropertyTypes: true` (`| undefined` on optional properties).

## 3. Architecture Overview

```text
Layer 3: Composed Profiles & Consolidated Tools (apps/server/src/services/)
  Profiles: chat | coding | goal | sidechat | compaction | hygiene | tool-compression
  Tools: admin_host | admin_config | admin_runtime | agent_{spawn,steer,status,stop} | code_run
        │
Layer 2: Execution & Isolation Primitives (packages/coding/src/)
  ProcessExecutor (BwrapExecutor | DirectExecutor) + sandbox-files.ts MediaStore staging
        │
Layer 1: AgentBase Kernel (packages/core/src/agent/)
  AgentProfile + AgentBase/AgentLoop + AuthChain + ToolPolicyGate + SubagentBus
```

## 4. Layer 1: `AgentBase` Kernel (`packages/core/src/agent/`)

All files in `packages/core/src/agent/` are pure TypeScript domain modules with zero server/HTTP/DB dependencies (persistence and model drivers are injected via ports). All optional fields explicitly include `| undefined` for `exactOptionalPropertyTypes: true`.

### 4.1 `AuthChain` (`packages/core/src/agent/auth-chain.ts`)

`AuthChain` is an immutable capability token passed through every agent turn, tool invocation, plugin call, and subagent spawn.

```ts
export type AgentSurface = "chat" | "coding" | "goal" | "maintenance" | "sidechat";

export type AuthChatKind = "private" | "group" | "webui" | "workspace" | "goal" | "internal";

export type AgentCapability =
	| "chat.reply"
	| "memory.read"
	| "memory.write"
	| "code.run"
	| "code.run.network"
	| "workspace.read"
	| "workspace.write"
	| "workspace.exec"
	| "goal.create"
	| "goal.control"
	| "device.observe"
	| "device.act"
	| "device.shell"
	| "admin.host"
	| "admin.config"
	| "admin.runtime"
	| "subagent.spawn"
	| "plugin.invoke";

export interface AuthPrincipal {
	readonly kind: "im" | "web" | "scheduled" | "workspace_completion" | "goal_owner" | "system";
	readonly id: string | null;
	readonly isAdmin: boolean;
	readonly channelId?: string | undefined;
	readonly chatKind?: AuthChatKind | undefined;
	readonly platformConversationId?: string | undefined;
	readonly sessionId?: string | undefined;
}

export interface AuthLineageEntry {
	readonly agentId: string;
	readonly profileId: string;
	readonly surface: AgentSurface;
	readonly depth: number;
	readonly spawnedAtMs: number;
}

export interface AuthPreToolHook {
	readonly id: string;
	readonly timeoutMs?: number | undefined;
	readonly evaluate: (
		input: ToolGateRequest,
	) => Promise<ToolHookDecision | void> | ToolHookDecision | void;
}

export interface AuthChain {
	readonly chainId: string;
	readonly rootConversationId: string;
	readonly principal: AuthPrincipal;
	readonly surface: AgentSurface;
	readonly effectiveCapabilities: ReadonlySet<AgentCapability>;
	readonly deniedCapabilities: ReadonlySet<AgentCapability>;
	readonly deniedTools: ReadonlySet<string>;
	readonly inheritedHooks: readonly AuthPreToolHook[];
	readonly lineage: readonly AuthLineageEntry[];
	readonly tainted: boolean;
	readonly taintReason?: string | undefined;
	readonly expiresAtMs?: number | undefined;
}
```

#### Core Operations & Invariants

1. **Static Surface Transition Table**:
   - `chat` -> `{"coding", "goal", "sidechat", "maintenance"}`
   - `coding` -> `{"sidechat", "maintenance"}` (coding workspaces cannot spawn nested coding workspaces or goals)
   - `goal` -> `∅` (goals cannot spawn subagents or recursive goals)
   - `sidechat` -> `∅`
   - `maintenance` -> `∅`
   Any transition outside this table throws `AuthChainViolationError`.
2. **`createRootAuthChain(input)`**:
   - Maps DB `chatKind` (`"private" | "group" | "webui" | "workspace" | "goal"`) explicitly (unknown values fail closed to `"internal"` with `isAdmin: false`).
   - Background/proactive turns without a bound sender MUST pass `turnBoundSender: null` so ambient SQLite message fallback never synthesizes admin status.
   - Admin capabilities (`admin.*`, `device.shell`, `code.run.network`, `workspace.exec`) are included ONLY when `principal.isAdmin === true && !tainted`.
   - Intersects capabilities with `ConversationPolicy` flags: omits `"code.run"` when `sandboxWorkspaceEnabled !== true`, and omits coding subagent delegation in IM when `workspaceDelegationEnabled !== true`.
3. **`deriveChildAuthChain(parent, spec)`**:
   - Enforces the static surface transition table.
   - `child.principal.isAdmin = parent.principal.isAdmin && !parent.tainted && (spec.retainAdmin === true)` (defaults to `false`).
   - `deniedCapabilities = parent.deniedCapabilities ∪ (spec.denyCapabilities ?? ∅)`
   - `deniedTools = parent.deniedTools ∪ (spec.denyTools ?? ∅)`
   - `effectiveCapabilities = (parent.effectiveCapabilities ∩ spec.requestedCapabilities) \ deniedCapabilities`
   - `inheritedHooks = [...parent.inheritedHooks, ...(spec.hooks ?? [])]` (parent hooks always execute first and cannot be removed).
   - `tainted = parent.tainted` (a tainted parent can never spawn an untainted child).
   - `lineage = [...parent.lineage, { agentId, profileId, surface, depth: parent.lineage.length, spawnedAtMs }]`
   - `expiresAtMs = minDefined(parent.expiresAtMs, spec.expiresAtMs)`
4. **`taintAuthChain(chain, reason)` (Strict Allowlist)**:
   - Triggered on `mixedSteer` whenever `incoming.id === null || active.principal.id === null || incoming.id !== active.principal.id || incoming.kind !== active.principal.kind`, scoped strictly to the active merged run (never poisoning queued independent `scheduled` or `workspace_completion` turns).
   - Returns a new immutable `AuthChain` with `tainted: true`, `taintReason: reason`, `principal: { ...chain.principal, isAdmin: false, id: null }`, and `effectiveCapabilities = chain.effectiveCapabilities ∩ {"chat.reply", "memory.read"}`.

### 4.2 `ToolPolicyGate` (`packages/core/src/agent/tool-policy-gate.ts`)

Replaces all duplicated `authorize*` caller-auth helpers with one deterministic 5-stage pipeline and two-phase audit logging:

1. **Expiry & Hard Deny**:
   - If `chain.expiresAtMs !== undefined && nowMs > chain.expiresAtMs`, deny with `code: "chain_expired"`.
   - Check `chain.deniedTools` against both canonical tool name (`toolName`) and action-qualified pattern (`${toolName}:${action}`, e.g., `admin_host:exec`, `admin_config:plugin:update`). Also deny if any `requiredCapability` is in `chain.deniedCapabilities`.
2. **Inherited `PreToolUse` Hooks (Fail-Closed)**:
   - Execute `chain.inheritedHooks` in root-to-leaf order with per-hook timeout (default `5_000ms`).
   - Any thrown error or timeout fails closed (`{ decision: "deny", code: "hook_error" }`).
   - First `"deny"` short-circuits immediately; `"ask"` records an escalation requirement that subsequent hooks cannot downgrade to `"allow"`.
   - Domain-specific fences (such as `plugins/device-control/src/policy-fence.ts` sensitive-app blocklists, app allowlists, and `humanYieldUntilMs` fences) register as non-bypassable `PreToolUse` hooks (or post-gate plugin guards) so they continue to apply even to admins.
3. **Surface & Capability Check**:
   - Enforce surface isolation (`RESERVED_CODING_TOOL_NAMES` are never permitted on `"chat"` or `"sidechat"`; `admin.*` tools require `chain.principal.isAdmin && !chain.tainted`; `goal.create` is hard-denied on `"goal"` and `"coding"` surfaces).
   - Verify every capability in `requiredCapabilities` is in `chain.effectiveCapabilities`.
4. **Approval / Escalation**:
   - If a hook or policy requires approval and no interactive approval handler is bound, fail closed (`code: "approval_required_unavailable"`).
5. **Two-Phase Unified Audit**:
   - Every tool definition may supply `sanitizeArgsForAudit(args)` (mandatory for `admin_host` and `admin_config` so raw file `content`, plugin `config` secrets, and unredacted commands are NEVER logged).
   - Phase 1 logs the gate decision (`denied` or `allowed`) with `chainId`, `rootConversationId`, `toolName`, `surface`, `principal`, `actorKind`, `originSessionId`, `lineage`, `code`, and sanitized args.
   - Phase 2 (after handler completion) emits `ok` or `failed` with duration and tool-specific outcome metadata (`exitCode`, `timedOut`, `bytesWritten`, `changedKeys`, `configKeys`, `restartId`).

### 4.3 `AgentProfile` & `AgentBase` (`packages/core/src/agent/agent-base.ts`)

```ts
export type AgentSessionMode = "ephemeral" | "durable" | "checkpointed";

export interface AgentBudget {
	readonly maxSteps: number;
	readonly maxDurationMs: number;
	readonly stepTimeoutMs: number;
	readonly heartbeatIntervalMs?: number | undefined;
	readonly maxTokens?: number | undefined;
}

export interface SubagentPolicy {
	readonly maxDepth: number;
	readonly maxConcurrentChildren: number;
	readonly allowedProfiles: readonly string[];
	readonly defaultContextMode: "standalone" | "lineage-only" | "fork";
	readonly notificationMode: "interactive" | "autonomous";
	readonly allowReentry?: boolean | undefined;
}

export interface AgentMiddleware {
	readonly name: string;
	readonly beforeModel?: ((ctx: AgentStepContext) => Promise<void> | void) | undefined;
	readonly beforeToolCall?: ((ctx: AgentToolCallContext) => Promise<void> | void) | undefined;
	readonly afterToolCall?: ((ctx: AgentToolResultContext) => Promise<void> | void) | undefined;
	readonly beforeCompaction?: ((ctx: AgentCompactionContext) => Promise<void> | void) | undefined;
	readonly onStepError?:
		| ((ctx: AgentStepErrorContext) => Promise<"retry" | "abort" | "continue" | void>)
		| undefined;
}

export interface AgentProfile {
	readonly id: string;
	readonly surface: AgentSurface;
	readonly sessionMode: AgentSessionMode;
	readonly modelRole: "chat" | "coding" | "fast" | "vision" | "compaction";
	readonly declaredCapabilities: readonly AgentCapability[];
	readonly allowedTools?: readonly string[] | undefined;
	readonly disallowedTools?: readonly string[] | undefined;
	readonly middleware: readonly AgentMiddleware[];
	readonly budget: AgentBudget;
	readonly subagentPolicy: SubagentPolicy;
}
```

#### Execution Order & Integration Seams
- **Locked Tool Call Pipeline**: `beforeToolCall` -> `Object.freeze(normalizedArgs)` -> `ToolPolicyGate.evaluate()` -> handler -> `afterToolCall` -> Phase 2 audit. Child middleware cannot mutate arguments after `ToolPolicyGate` evaluates them.
- **`ephemeral` Mode**: Executed directly by `AgentBase.runLoop()` (used by `SubagentBus` children, `compaction`, `hygiene`, `tool-compression`). `sidechat` uses a dedicated zero-tool single-shot classifier path preserving `NativeDecisionModels.choose()` / `decideChoice()` and bounded-excerpt input.
- **`durable` Mode (`chat` & `coding`)**: During PR 11–PR 15, `TanStackConversationHost` remains the durable chat turn engine and integrates via `AuthChain` + `ToolPolicyGate` at tool-execution boundaries (`tool-extensions.ts`, `PluginHost`, `workspace-authorization.ts`). Full replacement of `chat-host.ts`'s internal loop is deferred to a dedicated follow-up phase.
- **`checkpointed` Mode (`goal`)**: `GoalRunner` remains the **outer** durable SQLite state machine, per-goal mutex (`withGoalLock`), optimistic-locking transition owner, `stepTimeoutMs` (180s) watchdog, `touchHeartbeat`, and `sideEffectPending` recovery coordinator; `observeTimeoutMs` (30s) and `hasTargetTimeoutMs` (10s) remain in `createPluginDeviceGoalPort`. `AgentBase` (`checkpointed` mode) / `AuthChain` binds to each inner Goal step turn behind `GoalModelTurnPort`, with `verifyGoalCapabilities` re-checked before each mutating step.

### 4.4 Native `SubagentBus` (`packages/core/src/agent/subagent-bus.ts`)

`SubagentBus` provides first-class subagent orchestration with bounded resources and strict lifecycle cleanup:

- **Tools**:
  - `agent_spawn({ profileId, task, contextMode?, title?, budgetOverride?, capabilities? })`
  - `agent_status({ runId?, includeCompleted? })`
  - `agent_steer({ runId, message, mode?: "steer" | "follow_up" })`
  - `agent_stop({ runId, reason? })`
- **Guards & Budgets**:
  - Depth check (`currentDepth < parentProfile.subagentPolicy.maxDepth`), concurrency cap (`maxConcurrentChildren`, default `6`), profile allowlist (`allowedProfiles`), and **cycle guard** (rejects if `profileId` is already in `parent.lineage` unless `allowReentry === true`).
  - **Shared Per-Root `BudgetLedger`**: Atomically reserves `maxSteps` / `maxTokens` on spawn and refunds unused quota on settlement, preventing `N ×` concurrent overspend.
  - **Lineage-Restricted `agent_steer` / `agent_stop`**: Caller `agentId` must be an ancestor in `target.authChain.lineage` (or root owner / verified admin). If the caller's chain is tainted or principal differs, `taintAuthChain` propagates recursively to the target and all its descendants.
- **Resource & Lifecycle Hygiene**:
  - **Bounded Terminal Retention**: Ring buffer / LRU capped at `200` terminal runs (or `15 min` TTL); `fork` message snapshots are stripped immediately upon settlement.
  - **Deterministic Cleanup**: `finally` detaches `parentSignal.removeEventListener("abort", ...)`, clears and `.unref?.()`s all watchdog/heartbeat timers, and removes the run from active parent children.
  - **Graceful Shutdown**: `SubagentBus.shutdown(reason)` aborts all active root controllers and awaits settlement (wired into server shutdown / `RestartCoordinator`).
  - **Parent-Disposed Notifications**: `interactive` completion events are safely dropped/logged if the parent conversation is disposed before child settlement.

## 5. Layer 2: Unified `ProcessExecutor` & Lightweight `code_run` (`packages/coding/src/`)

### 5.1 Unified `ProcessExecutor` (`packages/coding/src/executor.ts`)

`packages/coding/src/executor.ts` provides a clean, focused process execution primitive (~250 lines) used by `code_run` and new callers, while `packages/coding/src/sandbox.ts` remains intact for coding worktree/snapshot/analysis orchestration (`exportCommittedTree`, `copyWorkingTree`, `TaskSnapshotManifest`, `SandboxUnavailableError`).

```ts
export interface ProcessExecRequest {
	readonly command: string;
	readonly args?: readonly string[] | undefined;
	readonly cwd: string;
	readonly confineRoot?: string | undefined;
	readonly writableCwd?: boolean | undefined;
	readonly env?: Readonly<Record<string, string>> | undefined;
	readonly network?: "none" | "outbound" | undefined;
	readonly timeoutMs?: number | undefined;
	readonly maxOutputBytes?: number | undefined;
	readonly signal?: AbortSignal | undefined;
	readonly readOnlyMounts?:
		| readonly { readonly hostPath: string; readonly mountPath: string }[]
		| undefined;
}

export interface ProcessExecResult {
	readonly exitCode: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly truncated: boolean;
	readonly timedOut: boolean;
	readonly durationMs: number;
	readonly backend: "bwrap" | "direct";
}

export interface ProcessExecutor {
	readonly backend: "bwrap" | "direct";
	readonly isolated: boolean;
	exec(request: ProcessExecRequest): Promise<ProcessExecResult>;
	probe(): Promise<{ readonly available: boolean; readonly reason?: string | undefined }>;
}
```

#### Hardening Requirements
- **`BwrapExecutor`**:
  - Enforces full namespace isolation: `--unshare-all`, `--new-session`, `--die-with-parent`, `--clearenv`, `--proc /proc`, `--dev /dev`, `--tmpfs /tmp`, `--dir /tmp/home`, minimal read-only `/etc` allowlist (hiding `/etc/passwd`, `/etc/hosts`, `/etc/resolv.conf` when `network === "none"`), `--share-net` only when `network === "outbound"`.
  - Cached fail-closed `probe()`; rejects null bytes and path separators in command names; validates `cwd` via `fs.realpath` + `isDirectory` + `confineRoot` containment; `readOnlyMounts` are host-computed allowlisted paths only (never raw model paths).
- **`DirectExecutor`**:
  - Used only in explicit trusted/admin/test contexts; validates `cwd` + `confineRoot`, scrubs env (`LANG`, `PATH`, `TZ`, `HOME`), enforces `timeoutMs`, `maxOutputBytes`, and `killpg` cleanup.
  - Rejects any request that sets `requireIsolated` or attempts unisolated execution from untrusted surfaces.

### 5.2 Lightweight `code_run` Tool (`apps/server/src/services/code-run-tool.ts`)

- Single-turn tool `code_run({ runtime: "python" | "bun" | "bash", code: string, timeoutMs?: number, inputFiles?: string[], network?: "none" | "outbound" })`.
- **Isolation Guarantee**: Completely decoupled from `TSUKAIMA_CODING_SANDBOX`. On non-admin / IM `chat` surfaces, `code_run` **unconditionally requires `executor.isolated === true` (`BwrapExecutor`)** and fails closed with `SandboxUnavailableError` if `bwrap` is unavailable. `DirectExecutor` is permitted ONLY if `TSUKAIMA_CODE_RUN_ALLOW_HOST=1` AND `chain.principal.isAdmin && !chain.tainted`.
- **Network Guarantee**: `network: "outbound"` requires capability `"code.run.network"` (admin-only); non-admin callers are forced to `network: "none"`.
- **File Staging & Collection**: Reuses `sandbox-files.ts` security invariants — session-scoped `mediaId` ownership verification, `safeFileName` sanitization, `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` staging into `inputs/`, and `lstat` + `O_NOFOLLOW` + capped (`20` files, `50 MiB`) collection from `output/` only, with temp dir cleanup in `finally`.

### 5.3 Two-Phase `sandbox` Deprecation (Backward Compatibility)

- Retain `"sandbox"` in `packages/db/src/schema/workspaces-and-coding.ts` (`workspace_sessions.workspace_kind`), `@tsukaima/contracts` (`workspaceKindSchema`), `admin.workspace.*` RPCs, and WebUI inspector views so historical sessions never break.
- Retain `ConversationPolicy.sandboxWorkspaceEnabled` as the policy toggle gating `code_run` (and legacy `sandbox_*` where still enabled).
- Update `packages/core/src/run-watchdog.ts`, `apps/server/src/services/context/admin-and-policy.ts`, and `apps/server/src/services/session-tool-policy.ts` to recognize `code_run` cleanly.

## 6. Layer 3: Composed Profiles & Consolidated Admin Tools

### 6.1 Profile Matrix

| Profile ID | Surface | Session Mode | Model Role | `maxDepth` | `maxConcurrentChildren` | Notification | Declared Capabilities |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `chat` | `chat` | `durable` | `chat` | `1` | `6` | `interactive` | `chat.reply`, `memory.*`, `code.run`, `goal.create`, `goal.control`, `subagent.spawn`, `plugin.invoke`, (admin: `admin.*`, `device.*`, `code.run.network`) |
| `coding` | `coding` | `durable` | `coding` | `1` | `3` | `interactive` | `workspace.*`, `code.run`, `memory.read`, `subagent.spawn` (allowedProfiles: `["sidechat", "compaction", "tool-compression"]` only) |
| `goal` | `goal` | `checkpointed` | `vision`/`chat` | `0` | `0` | `interactive` | `device.observe`, `device.act`, (admin: `device.shell`) — NO `goal.create`, NO `code.run`, NO `subagent.spawn` |
| `sidechat` | `sidechat` | `ephemeral` (single-shot) | `fast` | `0` | `0` | `autonomous` | `[]` (strictly zero tools, bounded excerpt, fail-closed `"wait"`) |
| `compaction` | `maintenance` | `ephemeral` | `compaction` | `0` | `0` | `autonomous` | `memory.read` |
| `hygiene` | `maintenance` | `ephemeral` | `fast` | `0` | `0` | `autonomous` | `memory.read`, `memory.write` |
| `tool-compression` | `maintenance` | `ephemeral` | `fast` | `0` | `0` | `autonomous` | `memory.read` |

### 6.2 Consolidated High-Cohesion Admin Tools

Split across four budget-compliant modules (`<= 500` lines each):
- `apps/server/src/services/admin-host-tool.ts` — **`admin_host`** (`requiredCapabilities: ["admin.host"]`):
  - `action: "exec" | "read" | "write" | "list"` (replaced `admin_exec`, `admin_file_read`, `admin_file_write`, and `admin_file_list`, which are removed). Relative paths and commands start in `<data>/mcp`; the tool is deferred, so models load it through `tool_search`.
  - Fixes ancestor symlink traversal by walking up to the deepest existing ancestor via `fs.realpath` before `mkdir`, opens target files with `O_NOFOLLOW` (including `mode: "append"`), preserves `buildAdminCommandEnv()` scrubbing, `redactAuditText`, `maxFileBytes = 1 MiB`, `maxOutputBytes = 64 KiB`, `maxListEntries = 1_000`, `maxCommandTimeoutMs = 300_000`, and `sanitizeArgsForAudit` (never logging `content`).
  - `read` opens media through `apps/server/src/services/local-media-file.ts`: PNG/JPEG/GIF/WebP up to 5 MiB are attached to the tool result, HEIC and AVIF are first converted to JPEG (`heif-image.ts`; HEIC decodes in a child process with `libheif-js`, AVIF with FFmpeg), and image/audio/video/PDF files up to 25 MiB are stored under the calling conversation and return a `mediaId`. The stored copy expires seven days after the last read (`apps/server/src/services/media-retention.ts`). Text reads return 64 KiB by default and at most 1 MiB per call, from a byte `offset`, and give `nextOffset` while more follows (`text-file-page.ts`). PDF reads return the text of consecutive pages from `page` on, up to 64 KiB, and a page without text is attached as an image (`pdf-pages.ts`, which needs Poppler). Unsupported binaries return a description, never decoded bytes. Readable roots are `<data>/skills`, `<data>/mcp`, `<data>/files`, configured skill paths, and the repository root; the data directory itself stays closed because it holds databases and OAuth tokens.
- `apps/server/src/services/admin-config-tool.ts` — **`admin_config`** (`requiredCapabilities: ["admin.config"]`):
  - `domain: "settings" | "policy" | "plugin" | "persona"`, `action: "get" | "update" | "list" | "configure" | "manage"`.
  - Preserves `RUNTIME_PATCH_KEYS` allowlist, strict `gitIdentity` key validation, `publicRuntimeSettings()` and secret-free `configViews()` output projections, and `sanitizeArgsForAudit` logging only `configKeys` (never secret values).
- `apps/server/src/services/admin-runtime-tool.ts` — **`admin_runtime`** (`requiredCapabilities: ["admin.runtime"]`):
  - `action: "restart" | "status" | "cancel"` (replaces `runtime_restart*` and removes the duplicate in `workspace-native-runner.ts`).
  - Preserves `RUNTIME_RESTART_MAX_DELAY_SECONDS = 86_400`, `RUNTIME_RESTART_MAX_REASON_LENGTH = 500`, and `requestedBy` mapping.
- `apps/server/src/services/admin-tools.ts` — thin composition facade registering all three tools through `ToolPolicyGate` with two-phase audit records (`actorKind`, `originSessionId`, outcome metadata).

### 6.3 `TurnAuthTracker` & `PluginHost` Integration

- `TurnAuthTracker` exposes `buildAuthChain(durableConversationId, surface, options?)` as the canonical root `AuthChain` factory, preserving `turnSenders` `mixedSteer` tainting (without poisoning queued `scheduled` / `workspace_completion` turns) and replacing persistent `goalPrincipals` lookup with per-run `AuthChain` binding.
- `PluginHost` requires an `AuthChain` on model/agent tool invocations, evaluates `ToolPolicyGate` before dispatching `pluginContext.tools.invoke`, and removes caller-supplied `context.isAdmin` override precedence. `device-control/src/policy-fence.ts` keeps `evaluateTargetAppFence`, `evaluateStepIntentFence`, and `evaluateHumanYieldFence` as non-bypassable plugin `PreToolUse` guards.

## 7. Phased Implementation Plan (PR 11–PR 15)

| PR | Scope | Primary Files | Acceptance Criteria |
| --- | --- | --- | --- |
| **PR 11** | Spec + `AgentBase` Kernel (`packages/core/src/agent/`) | `docs/specs/agent-base-and-capability-chain.md`, `docs/specs/README.md`, `packages/core/src/agent/{types,auth-chain,tool-policy-gate,agent-base,subagent-bus,index}.ts`, `packages/core/src/index.ts`, unit tests | Monotonic attenuation, static surface transitions, allowlist `taintAuthChain`, fail-closed `PreToolUse` hooks, action-qualified `deniedTools`, frozen args before gate, `AgentBase` watchdog/abort/middleware, `SubagentBus` depth/concurrency/cycle/budget/GC/shutdown verified by unit tests. |
| **PR 12** | `AuthChain` + `ToolPolicyGate` server wiring & consolidated `admin_host` / `admin_config` / `admin_runtime` | `apps/server/src/services/auth-chain-factory.ts`, `apps/server/src/lifecycle/turn-auth-tracker.ts`, `apps/server/src/services/admin-{host,config,runtime}-tool.ts`, `apps/server/src/services/admin-tools.ts`, `apps/server/src/services/plugin-host.ts`, tests | `TurnAuthTracker.buildAuthChain` fail-closed for IM/Web/Scheduled/Completion/Goal; `admin_host`/`admin_config`/`admin_runtime` pass symlink/secret-redaction/bounds/two-phase-audit tests; `PluginHost` enforces `AuthChain`; `file-budget.ts` passes. |
| **PR 13** | Unified `ProcessExecutor` (`packages/coding/src/executor.ts`) + lightweight `code_run` tool | `packages/coding/src/executor.ts`, `packages/coding/src/index.ts`, `apps/server/src/services/code-run-tool.ts`, tests | `DirectExecutor` + `BwrapExecutor` tested (hardening flags, timeout, `killpg`, truncation, env scrub, `confineRoot`); `code_run` enforces `isolated === true` on non-admin surfaces, `code.run.network` gating, and `sandbox-files.ts` `mediaId`/symlink/cap invariants. |
| **PR 14** | Composed `AgentProfile` registry (`chat`, `coding`, `goal`, `sidechat`, `compaction`, `hygiene`, `tool-compression`) + native `agent_{spawn,steer,status,stop}` tools + `Sidechat`/`Goal` wiring | `apps/server/src/services/agent-profiles.ts`, `apps/server/src/services/subagent-tools.ts`, `apps/server/src/services/sidechat.ts`, `apps/server/src/services/goals/goal-authorization.ts`, tests | Profiles compose declaratively with strict surface caps; `agent_spawn`/`steer`/`status`/`stop` enforce lineage/depth/budget/taint; `sidechat` preserves zero-tool single-shot classifier; `goals-runtime.test.ts`, `goals-security-and-device.test.ts`, `goal-host-turn.test.ts`, `goal-turn-auth.test.ts` all pass. |
| **PR 15** | Coding Workspace profile unification, duplicate `runtime_restart*` cleanup, `code_run` watchdog/policy registration, full regression & `git am` verification | `apps/server/src/services/workspace-authorization.ts`, `apps/server/src/services/workspace-native-runner.ts`, `apps/server/src/services/session-tool-policy.ts`, `packages/core/src/run-watchdog.ts`, `tools/ops/file-budget.ts`, tests | Duplicate `runtime_restart*` removed; workspace auth routes through `ToolPolicyGate`; `sandbox` DB/RPC/WebUI compatibility preserved; `LEGACY_LINE_CEILINGS` updated cleanly; full test suite, `file-budget.ts`, `oxlint`, `oxfmt --check`, and clean `git am` pass. |

## 8. Verification & Quality Gates

Every PR in this series must pass:
1. `bun test` on all new and affected test suites (`packages/core`, `packages/coding`, `apps/server`).
2. `bun ./tools/ops/file-budget.ts` (zero budget violations and clean `LEGACY_LINE_CEILINGS` ratchets).
3. `bunx oxlint` and `bunx oxfmt --check` on all touched files.
4. Clean `git am` verification on a detached worktree at `origin/main` (`e618b3b`) for the full patch series.
