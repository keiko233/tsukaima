# Architecture Wave 2: Cycle Elimination, Plugin-Boundary Inversion, Shim Pruning & Monolith Decomposition

- **Target Repository**: `keiko233/tsukaima`
- **Base Branch**: `feat/linux-native-agent-binary-transport` (on top of PR 16–PR 20, `HEAD: 51e70d5`)
- **Scope**: PR 21 – PR 25 (5 atomic, independently testable commits)
- **Status**: Cross-reviewed by Architecture Boundary Reviewer & Safety Decomposition Reviewer; revised to incorporate all findings.

## Motivation

PR 16–PR 20 removed dead server files, decoupled `channel-ingress.ts` and `run-hooks.ts` from `sticker-meme`, wired V2 consolidated admin tools (`admin_host`, `admin_config`, `admin_runtime`, `code_run`), pruned legacy `sticker-meme.choose`, broke `lifecycle ↔ chat-snapshot` and `workspace` import cycles, and split `plugin-host.ts`.

A full-repository static scan (1,106 TS/TSX files) identified four remaining structural debt clusters:

1. **14 remaining import cycles** across `apps/server`, `packages/core`, `packages/sdk`, `packages/coding`, `packages/plugin-registry`, `packages/cache`, `packages/migration`, `tools/device-node`, and `apps/web`.
2. **10 reverse imports from `apps/server/src/*` into `@tsukaima-plugin/*`** outside the composition root (`apps/server/src/plugins/builtin.ts`), plus hardcoded `"device-control.*"` RPC strings in `goal-coordinator.ts` and `"mcp"` prefix checks in `tool-compression.ts`.
3. **Transition shims and `@deprecated` APIs** left over from earlier batches: Pi-shaped model/tool shims in `workspace-native-runner.ts` and 4 `@deprecated` items in `memory-service.ts`, `context/types.ts`, and `memory/types.ts`.
4. **Oversized core/SDK monoliths** dominating `LEGACY_LINE_CEILINGS`: `packages/core/src/harness/chat-host.ts` (3,214 LOC) and `packages/sdk/src/bridges.ts` (2,254 LOC).

---

## PR 21: Eliminate All 14 Remaining Import Cycles + Add Cycle-Check Guard

### Goal
Bring static import cycles across all non-test `.ts`/`.tsx` files in the monorepo to **0**, without breaking any public exports or `tools/ops/file-budget.ts` ceilings, and add a fast regression guard in `tools/ops/check-cycles.ts`.

### Exact Cycle Fixes

1. **`apps/server/src/lifecycle/{conversation-wiring,domain-wiring,platform-wiring}.ts`**
   - Extract `LifecycleHostCallbacks` into `apps/server/src/lifecycle/wiring-types.ts`; re-export from `domain-wiring.ts`.
2. **`apps/server/src/services/{webui,webui-send}.ts`**
   - Extract `requireDatabase`, `toMessageKind`, `toMessageSummary`, and their helper dependencies (`parseParts`, `readReplyDecision`, `readReplyQuote`, `buildReplyPreview`, `MessageRow`, `MessageSummary`) into `apps/server/src/services/webui-helpers.ts`; import from `webui-helpers.ts` in both `webui.ts` and `webui-send.ts`.
3. **`packages/core/src/harness/chat-host-types.ts <-> packages/core/src/run-watchdog.ts`**
   - Extract `RunProgress` (and shared watchdog progress types) into `packages/core/src/run-watchdog-types.ts`; re-export from `run-watchdog.ts`.
4. **`packages/core/src/harness/{chat-host,index,tool-bridge}.ts <-> packages/core/src/index.ts`**
   - Create `packages/core/src/activity-window.ts` (`shouldCloseActivityWindow`, `activityWindowPacing`, `ActivityWindowLikePolicy`) and `packages/core/src/harness/surface-isolation.ts` (`TSUKAIMA_CHAT_HARNESS_NAME`, `TSUKAIMA_WORKSPACE_HARNESS_NAME`, `RESERVED_CODING_TOOL_NAMES`, `SurfaceIsolationError`, `assertNoCodingToolsOnChatSurface`, `filterToolsForSurface`), re-export from barrels, and update `chat-host.ts` / `tool-bridge.ts` imports 1-for-1 (keeping `chat-host.ts` ≤ 3,220 LOC).
5. **`packages/sdk/src/{bridges,policy}.ts`**
   - Extract provider-safe tool naming (`legacyProviderSafeToolName`, `providerSafeToolName`, `ModelToolNameEntry`, `providerToolNameAliases`, `allocateModelToolNames`, `resolveToolName`) into `packages/sdk/src/tool-names.ts`; import from `./tool-names.ts` in `policy.ts` and re-export from `bridges.ts`.
6. **`packages/sdk/src/{speech,types}.ts`**
   - Extract `PluginSpeechReferenceAudio`, `PluginSpeechSynthesizeRequest`, `PluginSpeechSynthesizeResult`, and `PluginSpeechSynthesizePort` into `packages/sdk/src/speech-types.ts` (do **not** move into `types.ts`, which has only 15 LOC headroom); import from `./speech-types.ts` in both `types.ts` and `speech.ts` and re-export from `speech.ts` and `index.ts`.
7. **`packages/coding/src/{runner,sandbox,snapshot}.ts`**
   - Extract `SandboxExecutor` and `SandboxMount` into `packages/coding/src/sandbox-types.ts` (net negative LOC in `sandbox.ts`); re-export from `sandbox.ts`.
8. **`packages/plugin-registry/src/{config,registry}.ts`**
   - Extract `PluginRegistryError` into `packages/plugin-registry/src/errors.ts`; re-export from `registry.ts`.
9. **`packages/cache/src/{keyv-cache,stream}.ts`**
   - Extract minimal `CacheStreamStore` / `KeyvCacheLike` interface into `packages/cache/src/types.ts` so `stream.ts` does not import `keyv-cache.ts`.
10. **`packages/migration/src/{config-map,normalize}.ts`**
    - Move `NormalizedSetting` out of `normalize.ts` (0 LOC headroom) into `config-map.ts` (re-exporting single-line from `normalize.ts`).
11. **`tools/device-node/src/drivers/{linux-a11y-bridge,linux-capture}.ts`**
    - Move `ScopedLinuxExec` type to `linux-a11y-bridge.ts` (or `linux-exec-types.ts`) and re-export from `linux-capture.ts`.
12. **`apps/web/src/routes/(system)/_modules/settings-layout.tsx <-> apps/web/src/routes/_modules/shell/admin-shell.tsx`**
    - Extract `ShellNavigation`, `ShellNavigationContext`, `useShellNavigation` into `apps/web/src/routes/_modules/shell/shell-navigation.tsx` (extensionless imports); re-export from `admin-shell.tsx`.
13. **`apps/web/src/routes/(messaging)/_modules/{process-disclosure,ui-message-view}.tsx`**
    - Move **both** `ProcessTool` and `ProcessRound` to `process-disclosure.tsx` (extensionless imports) and re-export both from `ui-message-view.tsx`.
14. **`apps/web/src/routes/(messaging)/_modules/{session-inspector-sidebar,workspace-inspector}.tsx`**
    - Move `InspectorTab` to `workspace-inspector.tsx` (net negative LOC in `session-inspector-sidebar.tsx`, extensionless imports) and re-export from `session-inspector-sidebar.tsx`.

### Regression Guard
- Add `tools/ops/check-cycles.ts` (Tarjan SCC across all non-test `.ts`/`.tsx` files, resolving explicit extensions, extensionless `.ts`/`.tsx`/`/index.ts`/`/index.tsx`, **and** `apps/web`'s `@/*` → `apps/web/src/*` alias) returning exit code `0` iff cycle count is `0`.

---

## PR 22: Invert Server Reverse Imports of `@tsukaima-plugin/*` & Remove Hardcoded Plugin IDs

### Goal
Ensure `apps/server/src/plugins/builtin.ts` is the **only** file in `apps/server/src/` importing `@tsukaima-plugin/*`, while preserving strict `@tsukaima/sdk` neutrality.

### Changes
1. **Generic Host ↔ Plugin Capabilities in `@tsukaima/sdk`**:
   - Export `MEDIA_VIDEO_FRAMES_BINDING` (re-exported as `MEDIA_UNDERSTANDING_VIDEO_FRAMES_BINDING` by `@tsukaima-plugin/media-understanding`).
   - Export channel-agnostic capability bindings: `CHANNEL_AUDIO_TRANSCRIBE_BINDING`, `CHANNEL_VIDEO_FRAME_EXTRACTOR_BINDING`, `CHANNEL_MENTION_NAME_BINDING` (updated in `plugins/onebot-napcat` with backward-compatible fallback to legacy `"onebot.*"` binding keys). Remove `ONEBOT_CHANNEL_KIND` usage in `plugin-bindings.ts` by matching any channel adapter with `fetchMedia !== undefined`.
   - Add optional `replyAsQuoteMode?: () => ReplyAsQuoteMode` on `ChannelAdapter` in `@tsukaima/sdk`; `OneBotChannelAdapter` implements it from its own parsed config, removing `normalizeReplyAsQuote` and `ONEBOT_PLUGIN_ID` imports from `lifecycle/conversation-wiring.ts`.
   - Add optional declarative tool source metadata on `PluginTool` / `ToolPolicy`: `readonly source?: { readonly kind: "builtin" | "plugin" | "mcp"; readonly id?: string; readonly label?: string }`. `plugins/mcp` populates `{ kind: "mcp", id: server.id, label: server.name }` on registration; `tool-compression.ts` reads `source` directly instead of hardcoding `entry.pluginId === "mcp" && tool.name.startsWith("mcp.")`.
2. **Domain Protocol Contracts in `@tsukaima/contracts`** (keeping `@tsukaima/sdk` neutral):
   - Export MCP OAuth callback contract (`MCP_OAUTH_CALLBACK_PATH`, `MCP_OAUTH_HOST_BINDING`, `McpOAuthCallbackParams`, `McpOAuthCallbackOutcome`, `McpOAuthHost`) in `@tsukaima/contracts` (next to `McpHttpAuthOAuth` / `McpOAuthStatus`), re-exported by `@tsukaima-plugin/mcp`; update `app.ts`, `http/response-helpers.ts`, `lifecycle.ts`, and `lifecycle/plugin-bindings.ts` to import from `@tsukaima/contracts`.
   - Export `DEVICE_EMERGENCY_STOP_RPC`, `DEVICE_SNAPSHOT_RPC`, `DEVICE_GOAL_OBSERVE_RPC`, and `DEVICE_STOP_ACTION_POLICY_RPC` in `@tsukaima/contracts` (next to `DeviceObservationResult` / `DeviceActionPolicyState`), re-exported by `plugins/device-control/src/manifest.ts`; update `lifecycle/goal-coordinator.ts` to use these constants.
3. **Plugin-Owned Logic Inversion (Zero SDK Pollution)**:
   - **`image-generation` & `video-generation` `turnContext` RPCs**: Register `image-generation.turnContext` and `video-generation.turnContext` RPCs inside each plugin (matching `speech-generation.turnContext`), removing `parseImageGenerationConfig`, `parseVideoGenerationConfig`, and `providerMatchesMode` imports from `lifecycle/context-hints.ts`.
   - **`tool-extensions.ts` skills path parsing**: Replace `parseSkillsConfig` import with a 6-line local path-splitting helper (`path.delimiter` / newline split + `resolve`), removing `@tsukaima-plugin/skills` from `lifecycle/tool-extensions.ts`.

---

## PR 23: Prune Legacy Transition Shims & `@deprecated` APIs

### Goal
Remove dead transitional compatibility code while preserving live database/ACP compatibility rules and keeping all tests 100% green.

### Changes
1. **`workspace-native-runner.ts` Pi Transition Shims**:
   - Delete dead Pi-shaped types and shims (`LegacyWorkspaceModelResolution`, `WorkspaceModelResolution`, `createLegacyModelPortShim`, `resolveModel` option, `LegacyWorkspaceToolDefinition`, `WorkspaceAdditionalTool`, `isTanStackTool`, `toTanStackTool`).
   - Tighten `additionalTools?: readonly AnyTool[]` while **preserving** the `RESERVED_WORKSPACE_TOOL_NAMES` shadowing check (`assertNoReservedWorkspaceToolShadowing`).
   - **Keep** `LEGACY_DEFAULT_PATH_ALLOWLIST` (live SQLite backward-compat guard for pre-worktree coding tasks, explicitly tested by `workspace-native-runner.test.ts:1415–1497`).
   - Rename `legacyToolResultText` → `extractToolResultText` (actively used on ACP `providerSession` events wrapped by `workspace-provider-session.ts:553, 560`).
   - Lower `workspace-native-runner.ts` ceiling in `tools/ops/file-budget.ts`.
2. **`@deprecated` Memory & Context APIs**:
   - Delete `MemoryService.scheduleCompaction` and `MEMORY_COMPACTION_PROMPT_VERSION` (0 callers).
   - Migrate `apps/server/tests/memory-service.test.ts:260` to `noteConversationActivity` and delete `MemoryService.scheduleExtraction`.
   - Simplify `apps/server/src/services/context-provider.ts:83` (`memoryBudget: turnBudget`), migrate the 8 test sites across `batch-5-acceptance.test.ts`, `context-provider.test.ts`, and `memory-context.test.ts` to `turnBudgetChars`, and delete `DrizzleContextProviderOptions.budgetChars`.
3. **Documented Deferred Cutover Items** (non-breaking in Wave 2):
   - V1 admin tools (`admin-ops-tools`, `admin-runtime-tools`, `admin-settings-tools`) vs V2 consolidated admin tools (`admin_host`, `admin_config`, `admin_runtime`), `proactive-scheduler` vs `schedule-service`, and `memory/legacy-tools` vs `vfs-tools` remain coexistent pending explicit WebUI/prompt cutover.

---

## PR 24: Decompose `packages/sdk/src/bridges.ts` (2,254 LOC)

### Goal
Split `packages/sdk/src/bridges.ts` into focused, single-responsibility modules all under the 700-line `domain-module` budget, removing `bridges.ts` from `LEGACY_LINE_CEILINGS` while preserving 100% backward compatibility via re-exports.

### Target Layout (Strict 0-Cycle DAG, all files ≤ 650 LOC)
- `packages/sdk/src/tool-names.ts` (~265 LOC, created in PR 21): provider-safe tool naming, alias resolution, `allocateModelToolNames`, `resolveToolName`.
- `packages/sdk/src/media-model-bridge.ts` (~295 LOC): `generateImagePluginModel`, `submitVideoJobPluginModel`, `pollVideoJobPluginModel`, `cancelVideoJobPluginModel`, and media target resolvers.
- `packages/sdk/src/model-bridge.ts` (~640 LOC): `LocalModelRegistry`, `completePluginModel`, `completeThroughProviderPort`, `decideChoicePluginModel`, `collectPluginModels`.
- `packages/sdk/src/tool-extension-bridge.ts` (~500 LOC): `PLUGIN_TOOLS_EXTENSION_NAME`, `PluginToolsExtensionOptions`, `createPluginToolsExtension`, and its private semaphore/logging helpers.
- `packages/sdk/src/bridges.ts` (~520 LOC): logger helpers, `LocalPluginEventBridge`, `LocalToolBridge`, `LocalUiBridge`, `LocalRpcBridge`, `LocalStorageBridge`, `createPluginContext`, plus full re-exports of all split modules.
- **Remove** `packages/sdk/src/bridges.ts` from `LEGACY_LINE_CEILINGS` in `tools/ops/file-budget.ts`.

---

## PR 25: Decompose `packages/core/src/harness/chat-host.ts` (3,214 LOC)

### Goal
Split `packages/core/src/harness/chat-host.ts` into 4 state-owning collaborator modules (all ≤ 600 LOC, zero `as any` hacks, zero cycles), reducing `chat-host.ts` from 3,214 LOC to ≤ 1,450 LOC (~55% reduction) with zero public API changes to `TanStackConversationHost`.

### Target Layout
1. **`packages/core/src/harness/chat-host-context.ts` (~440–480 LOC)**:
   - Compaction (`executeCompactionInSession`), conversation baseline seeding/reading, context inspection (`inspectConversationContext` / `inspectContext`), and turn context snapshot resolution/injection. Owns `turnContextSnapshots`.
2. **`packages/core/src/harness/chat-host-session-plugin.ts` (~520–560 LOC)**:
   - `createChatSessionPlugin`, `handleBeforeFinish`, `finalizeRecoveredTurn`, active-run tracking/streaming/tool-execution/live-snapshot emission, stream-line flushing, and tool preamble narration. Owns `activeRuns`, `runsByOperation`, `runTurnMetadata`, `recoveredTurns`, `nativeJoinContexts`.
3. **`packages/core/src/harness/chat-host-activity.ts` (~460–500 LOC)**:
   - Ambient/locked append, native join handling, activity window scheduling/flushing/resumption, busy arbitration/holds, interrupt gating, and activity event emission. Owns `activityTimers`, `activityFlushes`, `pendingFlushes`, `busyHolds`, `interruptTimes`.
4. **`packages/core/src/harness/chat-host-turn-dispatch.ts` (~380–420 LOC)**:
   - Turn submission dispatch, operation observation, background turn submission, turn controls, and answer/submission waiter tracking. Owns `activeSubmissions`, `answerWaiters`, `operationToThread`, `primaryRequestByOperation`, `latestRequestByOperation`, `submissionWaiters`.
- Lower `packages/core/src/harness/chat-host.ts` ceiling in `tools/ops/file-budget.ts` from `3220` to actual post-split LOC.

---

## Verification Plan (Every PR)
- `bun ./tools/ops/check-cycles.ts` → `0` cycles (from PR 21 onward)
- `bunx oxfmt --check` → clean
- `bunx oxlint` → 0 warnings, 0 errors
- `bun ./tools/ops/file-budget.ts` → pass
- Targeted `bun test` suites covering every modified package/service
- Final `git format-patch` + clean detached-worktree `git am 0001..0025` replay check with zero diff
