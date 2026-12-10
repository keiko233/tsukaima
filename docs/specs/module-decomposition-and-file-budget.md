# Module Decomposition and File Size Budget Specification

This specification establishes repository-wide file line budgets, structural modularity invariants, a monotonic CI ratchet gate (`tools/ops/file-budget.ts`), and concrete decomposition blueprints for oversized modules across Tsukaima—starting with the server composition root `apps/server/src/lifecycle.ts`.

## 1. Problem Diagnosis

At baseline (`0.47.4`), the repository contains 42 production `.ts`/`.tsx` files over 1,000 lines (57 over 800 lines) and 13 test files over 1,000 lines:

1. **Composition-root bloat (`apps/server/src/lifecycle.ts`, 4,185 lines)**: The `AGENTS.md` guideline *"keep lifecycle wiring in `apps/server/src/lifecycle.ts`"* turned `TsukaimaLifecycle` into a God Object with 70+ fields, a 1,347-line constructor, and a 552-line `start()` method containing inline business closures for turn authorization, model fallback, embedding targets, plugin media bridges, workspace worktrees, parent turn wakeups, and channel ingress.
2. **Service-locator coupling**: HTTP routes, RPC handlers (`apps/server/src/rpc/admin.ts`), and WebUI services (`apps/server/src/services/webui.ts`) accept the full `TsukaimaLifecycle` instance rather than narrow structural ports.
3. **Unsliced schemas and contracts**: `packages/contracts/src/api.ts` (2,531 lines) and `packages/db/src/schema.ts` (1,510 lines) accumulate cross-domain definitions in single files instead of domain-sliced modules behind barrel entrypoints.
4. **Absence of automated budget checks**: Without a line-budget gate in `bun run check`, incremental fixes append helpers and closures to existing monoliths.

## 2. File Line Budgets by Archetype

Every tracked TypeScript/TSX source file is governed by an archetype budget enforced by `bun run check:budget` (`tools/ops/file-budget.ts`):

| Archetype | Path Pattern | Soft Warning | Hard Limit |
| --- | --- | ---: | ---: |
| `composition-root` | `apps/server/src/{main,app,lifecycle}.ts` | 250 | 400 |
| `rpc-handler` | `apps/server/src/rpc/**/*.ts`, `plugins/*/src/rpc.ts` | 250 | 400 |
| `ui-component` | `apps/web/src/**/*.tsx`, `packages/ui/src/**/*.tsx`, `plugins/*/src/**/*.tsx` | 300 | 450 |
| `contract-or-schema` | `packages/contracts/src/**/*.ts`, `packages/db/src/**/*.ts` | 350 | 550 |
| `domain-module` | `apps/server/src/**/*.ts`, `packages/*/src/**/*.ts`, `plugins/*/src/**/*.ts`, `tools/**/*.ts` | 500 | 700 |
| `test` | `**/*.test.ts`, `**/*.spec.ts`, `**/tests/**/*.ts`, `e2e/**/*.ts` | 600 | 900 |

## 3. Structural Modularity Invariants

1. **Thin Composition Root**: `apps/server/src/lifecycle.ts` owns only top-level state transitions (`starting`, `ready`, `maintenance`, `failed`), service graph assembly, and ordered startup/shutdown orchestration. Multi-line adapter closures, SQL queries, authorization tracking, and model fallback pipelines belong in focused coordinators under `apps/server/src/lifecycle/` or domain services under `apps/server/src/services/`.
2. **Narrow Port Injection**: New services, coordinators, and RPC handlers must declare minimal structural dependency ports rather than accepting `TsukaimaLifecycle`.
3. **Barrel Facade Compatibility**: Splitting package entrypoints (`packages/contracts/src/api.ts`, `packages/db/src/schema.ts`, `packages/sdk/src/bridges.ts`) or established domain services must preserve existing public import paths via pure re-export barrels (`export * from "./..."`) or thin delegating facades.
4. **One Primary Abstraction per File**: Each module exports at most one primary stateful class or primary React panel component. Pure algorithms (tokenization, deduplication, cursor codecs, adapter conversions) live in dedicated sibling modules with direct unit tests.
5. **Domain-Named Modules Only**: Avoid catch-all names (`utils.ts`, `helpers.ts`, `common.ts`, `misc.ts`). Name modules after the invariant or domain slice they own (for example, `turn-auth-tracker.ts`, `boot-storage.ts`, `plugin-bindings.ts`).
6. **Monotonic Legacy Ratchet**: Existing files above their archetype hard limit are pinned to their exact current line count in `LEGACY_LINE_CEILINGS` inside `tools/ops/file-budget.ts`. Any line increase fails CI; once a refactored file drops to or below its archetype hard limit, CI requires removing its legacy ceiling entry so it cannot regress.

## 4. `apps/server/src/lifecycle.ts` Decomposition Architecture

`TsukaimaLifecycle` retains its public class signature and `readonly` service properties for backwards compatibility while delegating internal responsibilities to nine single-purpose modules under `apps/server/src/lifecycle/`:

| Module | Responsibility |
| --- | --- |
| `lifecycle/types.ts` | `LifecycleOptions`, `LifecycleState`, and narrow internal structural port interfaces |
| `lifecycle/boot-storage.ts` | Data directory creation, `DailyFileLogSink` attachment, `domain.sqlite` + Drizzle Harness persistence startup, plugin SQLite migrations, and legacy `plugin_<id>_*` table migration |
| `lifecycle/turn-auth-tracker.ts` | `TurnAuthTracker`: per-turn sender and workspace-completion principal bindings, scheduled/admin caller resolution, session tool policy application, and injected prompt-hook rendering |
| `lifecycle/ops-coordinator.ts` | `LifecycleOpsCoordinator`: restart scheduling/cancellation, post-restart deployment identity verification and settlement reconciliation, dependency installation, and backup drills |
| `lifecycle/plugin-bindings.ts` | Host-governed plugin bindings (MCP OAuth callback host, media routing/usage ports, media-understanding delegate, proactive bubble gate, OneBot audio transcription and video frame extraction), sticker hygiene port, and `DrizzleContextProvider` plugin hint ports |
| `lifecycle/tool-extensions.ts` | Assembly of built-in `DurableExtension` toolsets (schedule, workspace, coding-agent, admin-ops, admin-runtime, admin-settings, chat-self-tune, tool-compression, data-hygiene, prompt) and two-phase pre/post-plugin registration |
| `lifecycle/model-runtime.ts` | `LifecycleModelRuntime`: `ModelRoleResolver`, `NativeDecisionModels`, `ModelUsageLedger`, active `ModelPort` creation and hot-refresh, routing policy resolution, runtime settings sync, memory completion/embedding fallback targets, and workspace/ACP model resolution |
| `lifecycle/workspace-coordinator.ts` | `WorkspaceLifecycleCoordinator`: worktree cache, host and scratch Bubblewrap sandboxes, governed workspace task creation, parent conversation completion notifications, and `WorkspaceNativeRunner` / `WorkspaceService` / `SessionMessagingService` / `UpgradeService` wiring |
| `lifecycle/conversation-host-factory.ts` | `SidechatService` and `ConversationGateService` construction, fast-lane interjection execution, `TanStackConversationHost` observer wiring, and persisted DSH `durable_...` session recovery |
| `lifecycle/channel-ingress.ts` | `ChannelIngressCoordinator`: inbound envelope/notice/request dispatch, inbound media ingestion and SHA lookup, rate-limited inbound failure logging, and live-run / activity-window forwarding |

## 5. Follow-Up Monolith Decomposition Targets

| Target File | Baseline Lines | Decomposition Target |
| --- | ---: | --- |
| `packages/contracts/src/api.ts` | 2,531 | Slice into `packages/contracts/src/api/*.ts` domain schemas + `app-contract.ts`, keeping `api.ts` as a pure barrel |
| `packages/db/src/schema.ts` | 1,510 | Slice into `packages/db/src/schema/*.ts` domain table modules, keeping `schema.ts` as a pure barrel with zero migration diff |
| `apps/server/src/services/memory-service.ts` | 4,241 | Split into `services/memory/{types,tokenizer-scoring,extraction,repository,recall,consolidation-warm,embeddings,hygiene}.ts` |
| `packages/core/src/harness/chat-host.ts` | 3,762 | Split into `harness/chat/{types,envelope-codec,activity-window,busy-arbitration,stream-run-tracker,compaction-inspector,chat-host}.ts` |
| `apps/server/src/services/reply-dispatcher.ts` | 2,732 | Split into `services/reply/{text-splitter,narration-dedup,expectation-coordinator,recovery-reconciler,reply-dispatcher}.ts` |
| `apps/server/src/services/workspace-native-runner.ts` | 2,572 | Consolidate duplicate `ModelPortTextAdapter` onto `@tsukaima/core` and split `services/workspace-runner/{tool-bridge,live-run-state,workspace-native-runner}.ts` |
| `packages/migration/src/normalize.ts` | 2,561 | Split into `normalize/{types,legacy-sessions,v4-sessions,qq-history,domain-mappers,normalize-snapshot}.ts` |
| `packages/sdk/src/bridges.ts` | 2,296 | Split into `bridges/{logger,local-bridges,model-registry,tool-naming,plugin-tools-extension,context-factory}.ts` |
| `plugins/sticker-meme/src/ui.tsx` & `plugins/acp/src/ui.tsx` | 2,240 / 1,802 | Split sub-cards, dialogs, inspectors, and draft helpers into `src/ui/*.tsx` with `src/ui.tsx` as panel entry |

## 6. Acceptance Criteria

1. `bun run check:budget` enforces archetype hard limits on all non-legacy files and blocks any line increase or stale exemption on `LEGACY_LINE_CEILINGS` entries.
2. `apps/server/src/lifecycle.ts` is reduced below the 400-line `composition-root` hard limit and removed from `LEGACY_LINE_CEILINGS`, with every `apps/server/src/lifecycle/*.ts` module within the `domain-module` budget.
3. `packages/contracts/src/api.ts` and `packages/db/src/schema.ts` are sliced by domain behind compatible barrel re-exports, removed from `LEGACY_LINE_CEILINGS`, and produce zero Drizzle migration drift.
4. `bun run check` (`check:version`, `check:budget`, `lint`, `format:check`, `typecheck`, `test`) and `bun run check:secrets` pass cleanly at every commit.
