# Core–Plugin Decoupling, Redundancy Pruning, and V2 Harness Cutover

Status: Reviewed (2 independent cross-review audits resolved) — Ready for PR 16–PR 20 implementation
Target branch: `feat/linux-native-agent-binary-transport` (PR 16–PR 20)
Related specs: `agent-base-and-capability-chain.md`, `plugin-host.md`, `plugin-ingress-and-machine-auth.md`, `module-decomposition-and-file-budget.md`

## 1. Problem Statement & Audit Findings

A full-repository audit of `plugins/` (11 plugins, 92,995 LOC), `apps/server/src/{services,lifecycle,rpc}` (167 files, 65,313 LOC), and `packages/` (274 files, 66,975 LOC) identified five structural defects:

1. **Inverted Server-to-Plugin Coupling**: Server modules outside `apps/server/src/plugins/builtin.ts` import `@tsukaima-plugin/*` directly (`lifecycle/channel-ingress.ts` -> `sticker-meme`, `lifecycle/plugin-bindings.ts` -> `media-understanding`, etc.).
2. **Hardcoded Plugin Knowledge in Core & Server**: `packages/core/src/run-hooks.ts` hardcodes `sticker-meme.*` tool names in `SILENT_TOOL_NAMES`; `apps/server/src/lifecycle/model-runtime.ts` (`L176, L214`) and `context-hints.ts` (`L167`) hardcode `provider.id.startsWith("acp:")` instead of capability detection (`provider.runWorkspaceTurn !== undefined`).
3. **Unwired V2 Harness Parallel Stack**: PR 11–PR 15 introduced tested `AgentBase`, `AuthChain`, `ToolPolicyGate`, `SubagentBus`, `ProcessExecutor`, `code_run`, `agent_*`, and consolidated `admin_host` / `admin_config` / `admin_runtime`, but `lifecycle/tool-extensions.ts` has not yet registered them or reserved their model tool names.
4. **Dead, Buggy & Deprecated Code**:
   - Dead files: `apps/server/src/rpc/events.ts` (0 importers), `apps/server/src/services/run-steps.ts` + `apps/server/src/services/run-steps.test.ts` (superseded `pi.*` mapper).
   - Buggy/dead entries: `context-hints.ts:286` queries `pluginSettings.isEnabled("chat-history")` instead of `"history"` (built-in plugin manifest name is `"history"`), dead `"onebot-napcat.send_message"` in `tool-names.ts`, dead `adminTitles` config across `plugins/onebot-napcat/*`, unused `DeviceGoalPort.startActionPolicy?`, duplicate `MEDIA_UNDERSTANDING_ROUTING_POLICIES_BINDING`, deprecated `device-control.autopilot` alias tool, and deprecated `sticker-meme.choose` legacy send-token picker.
5. **God-Modules & Circular Dependencies**: `plugin-host.ts` (1,501 LOC), `lifecycle.ts` ↔ `chat-snapshot.ts` cycle, and the 3-way `workspace.ts` ↔ `workspace-tools.ts` ↔ `workspace-authorization.ts` value+type cycle.

## 2. Target Three-Layer Architecture

```text
Layer 3: Thin, Self-Contained Plugins (plugins/*)
  Depends ONLY on @tsukaima/sdk, @tsukaima/contracts, @tsukaima/ui
  Declares tool metadata (silentBackground) via ToolPolicy
        │
Layer 2: Bounded Core Server Domains (apps/server/src/)
  Live V2 tools wired alongside reserved model names
  PluginHost decomposed into PluginModelBroker + PluginRpcRegistry
  Strict layering: lifecycle/ -> services/ (never services/ -> lifecycle/)
        │
Layer 1: Pure Kernel & Contracts (packages/*)
  @tsukaima/core (AgentBase, AuthChain, ToolPolicyGate, SubagentBus)
  @tsukaima/coding (ProcessExecutor, bwrap, worktree)
  @tsukaima/sdk (ToolPolicy.silentBackground, PluginRoutingPoliciesPort)
```

## 3. Detailed Specification (PR 16–PR 20)

### 3.1 PR 16 — Safe Dead-Code Pruning & Bug Fixes
1. **Delete dead files**:
   - `apps/server/src/rpc/events.ts` (0 prod / 0 test importers).
   - `apps/server/src/services/run-steps.ts` and `apps/server/src/services/run-steps.test.ts` (superseded `pi.*` mapper).
2. **Fix & prune verified dead entries**:
   - Fix `pluginSettings.isEnabled("chat-history")` -> `pluginSettings.isEnabled("history")` in `apps/server/src/lifecycle/context-hints.ts:286` (keeping `"memory"` intact since `apps/server/src/plugins/memory.ts` is live).
   - Keep `memory.*` in `CURATED_EAGER_CHAT_TOOLS` (`packages/sdk/src/policy.ts`) because `apps/server/src/plugins/memory.ts` is live.
   - Remove non-existent `"onebot-napcat.send_message"` from `apps/server/src/services/tool-names.ts` and update `apps/server/tests/tool-names.test.ts`.
   - Remove dead `adminTitles` across `plugins/onebot-napcat/{src/manifest.ts,src/config.ts,src/ui.tsx,tsukaima.plugin.json}` (keeping `packages/migration/src/dsh-baseline.ts` untouched).
   - Remove unused `startActionPolicy?` from `DeviceGoalPort` in `apps/server/src/services/goals/device-goal-adapter.ts`.
   - Remove duplicate `MEDIA_UNDERSTANDING_ROUTING_POLICIES_BINDING` from `apps/server/src/lifecycle/plugin-bindings.ts` and `plugins/media-understanding/src/{manifest,index,service}.ts`, switching `plugins/media-understanding/src/service.ts` to SDK's `MEDIA_ROUTING_POLICIES_BINDING` (`PluginRoutingPoliciesPort.list()`).
   - Remove deprecated `device-control.autopilot` alias tool (`DEVICE_AUTOPILOT_TOOL` / `DEVICE_AUTOPILOT_MODEL_NAME`) while **keeping** `autopilot.status` wire-event compat in `goal-coordinator.ts` / `goal-service.ts` (still emitted by live ADB/SSH/device-node producers), and export `DEVICE_GOAL_OBSERVE_RPC` / `DEVICE_STOP_ACTION_POLICY_RPC` in `plugins/device-control/src/manifest.ts`.

### 3.2 PR 17 — SDK `silentBackground` Bridge, Pure-FFmpeg Frame Sheet & Capability-Based ACP Detection
1. **`ToolPolicy.silentBackground` Predicate Bridge**:
   - Add `readonly silentBackground?: boolean | undefined` to `ToolPolicy` (`packages/sdk/src/types.ts`), propagate through `resolveToolPolicy` (`packages/sdk/src/policy.ts`) and `PluginToolRegistration` (`packages/sdk/src/bridges.ts`).
   - Mark `sticker-meme.list_packs` and `sticker-meme.search` with `silentBackground: true` in `plugins/sticker-meme/src/tools.ts`.
   - Mirror the existing `isDirectSendTool` bridge in `@tsukaima/core`: add optional `isSilentBackgroundTool?: (toolName: string) => boolean` to `DurableConversationHostOptions`, `narrationCandidate`, `RunWatchdog`, and `createRunProgressObserver`, wired in `apps/server/src/lifecycle/conversation-host-factory.ts` from `PluginHost` tool metadata. Remove hardcoded `sticker-meme.*` strings from `SILENT_TOOL_NAMES` in `packages/core/src/run-hooks.ts` and update `packages/core/src/batch-2-scaffold.test.ts`.
2. **Pure-FFmpeg `apps/server/src/services/animated-frame-sheet.ts`**:
   - Implement `isAnimatedImage` and `buildAnimatedFrameSheet` using pure `ffmpeg` (`tile=CxR` filtergraph, zero `canvas` native dependency), and update `apps/server/src/lifecycle/channel-ingress.ts` to import it instead of `@tsukaima-plugin/sticker-meme`.
3. **Capability-Based Workspace Provider Detection**:
   - Replace `!provider.id.startsWith("acp:") && provider.runWorkspaceTurn === undefined` with `provider.runWorkspaceTurn === undefined` at the 3 server sites: `apps/server/src/lifecycle/model-runtime.ts:176,214` and `apps/server/src/lifecycle/context-hints.ts:167`.

### 3.3 PR 18 — Additive V2 Tool Wiring & `admin_runtime` Mode Reconciliation
1. **Additive V2 Tool Wiring in `apps/server/src/lifecycle/tool-extensions.ts`**:
   - Reserve `CONSOLIDATED_ADMIN_TOOL_NAMES`, `CODE_RUN_TOOL_NAME`, and `SUBAGENT_TOOL_NAMES` in `reservedModelToolNames()` so plugin shorthands cannot shadow them.
   - Wire `createConsolidatedAdminToolsExtension` (`admin_host`, `admin_config`, `admin_runtime`) and `createCodeRunToolRegistration` (`code_run` backed by `createBwrapProcessExecutor`) additively into `buildDynamicHostExtensions` using `TurnAuthTracker.buildAuthChain` + `ToolPolicyGate`, keeping V1 admin extensions active for full backward compatibility with `batch-4-acceptance.test.ts` and `context-provider.test.ts`.
2. **Reconcile `admin_runtime` `RestartMode`**:
   - Align `admin-runtime-tool.ts` with `@tsukaima/contracts` `RestartMode` (`"restart" | "update"`), ensuring zero schema mismatch with `RestartCoordinator` and `AdminRuntimeRestartPort`.

### 3.4 PR 19 — Prune Deprecated `sticker-meme.choose` Token Path
- Remove deprecated `sticker-meme.choose` tool (`plugins/sticker-meme/src/tools.ts`), `hygiene.purgeTokens` RPC, `DataHygieneStickerPort.purgeExpiredSendTokens`, `sendTokenTtlSeconds` config key, `piece.type === "directive"`, and `consumeTokenForItemName` from `plugins/sticker-meme/src/output.ts`.
- **Preserve**: active `reply.transform` hook and `resolveInlineFallback` for `[表情:...]` / `[sticker:...]` inline markers, SQLite migration files `0005`/`0006` (never delete applied migrations), and `stickerExpiredSendTokensDeleted: 0` in `apps/server/src/services/data-hygiene.ts` (preserving `@tsukaima/contracts` & WebUI schema compatibility).

### 3.5 PR 20 — God-Module & Circular Dependency Decomposition
1. **Break `lifecycle.ts` ↔ `chat-snapshot.ts` Cycle**:
   - Define `ChatSnapshotHostPort` (5 members: `domainDatabase`, `conversationHost`, `executionLock`, `writeAudit`, `memory`) directly inside `apps/server/src/services/chat-snapshot.ts`, removing its `import type { TsukaimaLifecycle } from "../lifecycle.ts"`.
2. **Break 3-Way `workspace.ts` ↔ `workspace-tools.ts` ↔ `workspace-authorization.ts` Cycle**:
   - Extract `apps/server/src/services/workspace-types.ts` containing `WorkspaceToolServicePort`, `WorkspaceCallerAuthorization`, `SANDBOX_MAX_ACTIVE_PER_PARENT`, `IM_WORKSPACE_DELEGATION_TOOL_NAMES`, and `SANDBOX_WORKSPACE_TOOL_NAMES`.
3. **Decompose `apps/server/src/services/plugin-host.ts` (1,501 LOC)**:
   - Extract `apps/server/src/services/plugin-model-broker.ts` (`PluginModelBroker`: `#modelProviders`, `#modelProviderOwners`, host dispatch, capability/embed/transcribe helpers, `forPlugin(pluginId)`) and `apps/server/src/services/plugin-rpc-registry.ts` (`PluginRpcRegistry`: `#rpcHandlers`, `#rpcOwners`, `invokeRpc`, `rpcMethods`, `forPlugin(pluginId)`), leaving `ui()` and `configViews()` on `PluginHost`.
   - Tighten `LEGACY_LINE_CEILINGS` in `tools/ops/file-budget.ts` cleanly.
