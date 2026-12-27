# Tsukaima implementation specs

These specs translate the 2026-11-13 DSH feature audit into concrete, testable work. They are
implementation specifications, not aspirational architecture. Each spec states the current
boundary, required behavior, contract changes, migration concerns, and acceptance criteria.

## How to use these specs

1. Keep one feature spec as the source of truth for its phase.
2. Do not start a dependent phase before its host contract exists.
3. Every spec must retain explicit acceptance criteria and tests.
4. When reality changes a decision, update the spec and, when architectural, add an ADR.
5. Cross-cutting status remains in `docs/project-state.md`; don't duplicate progress here.
6. **`[LITERATURE-FIRST]` Ground new agent/memory/security designs in peer-reviewed research**: Before authoring a new spec or ADR for context compaction, memory retrieval/consolidation, group social gating, long-horizon Goal execution, multimodal/GUI actuation, or indirect prompt-injection defense, consult recent empirical agent-systems literature and record explicit `Literature Basis` citations per [Literature-Grounded Design Guidelines](../architecture/literature-grounded-design.md).

> [!IMPORTANT]
> **Research Reference Requirement**: Do not introduce ad-hoc prompt patches, arbitrary numeric thresholds, or external infrastructure daemons when empirical literature provides verifiable, single-node-compatible mechanisms (see [ADR 0013](../adrs/0013-tiered-episode-vfs-memory.md) and [ADR 0014](../adrs/0014-fullstack-agent-harness-and-security-hardening.md)).

The [Workspace agent execution spec](workspace-agent-execution.md) defines the native Pi
workspace roll-out and its independently reviewable implementation batches.

The [Module decomposition and file budget spec](module-decomposition-and-file-budget.md) defines
archetype line budgets, monotonic CI ratchet enforcement, and the decomposition architecture for
`apps/server/src/lifecycle.ts` and oversized workspace modules.

The [Chat agent runtime refactor spec](chat-agent-runtime-refactor.md) follows the post-cutover
DSH parity audit and defines six independently reviewable implementation batches restoring chat
freedom, prompt-cache efficiency, IM tool ergonomics, semantic memory, and humanlike pacing.

The [Scoped Memory VFS spec](scoped-memory-vfs.md) upgrades flat memory rows to a SQLite-backed
hierarchical Markdown virtual filesystem with FTS5 `trigram` indexing, file-native `mem_*` tools,
and modular decomposition of the memory and turn-context services.

The [Goal Notebook Memory spec](goal-notebook-memory.md) gives Goal sessions read-only memory lineage from their parent chat, a per-notebook `/projects/goal-<key>/` VFS mount that only admin-owned Goals can write, a prompt and server-guarantee note-taking protocol, and closes Goal write access to chat-scoped memory (ADR `0012`, migration `0032_goal_notebook_key.sql`).

The [Goal Execution Surface spec](goal-execution-surface.md) defines the first-class long-running Goal Session / Goal Run surface (`tsukaima/goal`, migration `0030`, ADR `0011`), non-blocking chat orchestration (`goal_start` / `goal_send` / `goal_pause` / `goal_resume` / `goal_stop`), domain-agnostic `GoalAdapter` (`workflow`, `device`), surface & caller isolation, local action-policy loop hardening, and WebUI Goals management.

The [Embodied Device and Game Control spec](embodied-device-control.md) defines the Capability HAL, reverse-WebSocket control-plane plugin (`plugins/device-control`), cross-platform edge daemon (`tools/device-node`), local action-policy loop (compat: autopilot), and Human-First Co-op safety guardrails across desktop OS, Android `scrcpy`/`ADB`, and 2D/3D games.

The [Linux Native Device Agent and Binary Transport spec](linux-native-agent-and-binary-transport.md) extends device control with Protocol v2 capability negotiation, the `TSKB` v1 binary wire format (`VIDEO_CHUNK`, `OBSERVE_BINARY`, `FAST_INPUT`, `PREVIEW_IMAGE`) multiplexed over single-port reverse WebSockets, subscriber-refcounted on-demand video streaming, a WebUI WebCodecs `<canvas>` takeover console with JPEG fallback, and a Rust native Linux agent (`tools/device-agent-linux`) built on PipeWire ScreenCast, `libei`/`uinput`, and persistent `zbus` AT-SPI2 caching.

The [Plugin SDK Single-Port Ingress and Better Auth Machine Tokens spec](plugin-ingress-and-machine-auth.md) defines `context.ingress` single-port HTTP/WebSocket multiplexing on the main Elysia listener, Better Auth `bearer()` integration, and scoped revocable machine tokens (`auth_machine_tokens`).

The [Speech synthesis, inbound STT, and Persona voice binding spec](speech-and-persona-voice.md) defines policy-routed inbound speech-to-text, `MediaService`-backed `VoiceProfile` zero-shot reference clips, the 4-tier Persona voice cascade, multi-backend TTS drivers (OpenAI/SiliconFlow, IndexTTS-2/2.5, GPT-SoVITS `api_v2`, Fish Audio `s3-pro`), deterministic speech script sanitization, and the Phase 2 `context.ingress` real-time voice protocol.

The [WebUI Plugin Sidebar & Information Architecture Redesign spec](webui-plugin-sidebar-and-ia.md) unifies `AdminShell` sidebars across Chats, Memories, Plugins, and Settings, promotes Plugins and Scoped Memory VFS to first-class navigation with pinnable workbenches, and extends `@tsukaima/sdk/ui` with plugin surface tiers, layout modes, sidebar slots, and URL-synced panel navigation.

The [AgentBase, Capability AuthChain, Native Subagents, and Tool Consolidation spec](agent-base-and-capability-chain.md) defines the composable `AgentBase` kernel (`packages/core/src/agent/`), monotonic `AuthChain` and 5-stage `ToolPolicyGate`, native `SubagentBus` (`agent_spawn`/`steer`/`status`/`stop`), unified `ProcessExecutor` and fail-closed `code_run`, and consolidated `admin_host`/`admin_config`/`admin_runtime` tools.

The [Core–Plugin Decoupling, Redundancy Pruning, and V2 Harness Cutover spec](core-plugin-decoupling-and-pruning.md) eliminates inverted server-to-plugin imports, adds `ToolPolicy.silentBackground`, extracts pure-FFmpeg `animated-frame-sheet.ts`, wires the V2 `admin_*` / `code_run` tools live, prunes dead/deprecated code, breaks circular dependencies, and splits `PluginModelBroker` / `PluginRpcRegistry` out of `PluginHost`.

The [Message Streaming & RunSteps Consistency spec](message-streaming-and-run-steps-consistency.md) unifies `computeRunStepCount` across `@tsukaima/contracts`, partitions `RunTrackState` by generation round to eliminate 28->406 triangular tool duplication, adds read-time self-healing (`normalizeAndDedupeRunRounds`), guards `/rpc/*` compression against streaming responses, closes cold-session event gaps with synchronous dispatch and Hydrate-on-Connect, and preserves loaded transcript history across stream refreshes.

The [Agent Workflow Isolation, Principal-Driven Tool Unification, MCP Offloading, and Bidirectional Steering spec](agent-workflow-isolation-and-bidirectional-steer.md) replaces flat tool registration and `admin_*` naming with constructive 4-surface tool isolation (`SurfaceToolAssembler`), principal-bound `ExecutionTargetRouter` (`exec`/`fs_*`/`config`/`runtime_control` routing admin to confined host/worktree and regular users fail-closed to Bubblewrap), heavy MCP offloading to scoped task workspaces (`workspace_dispatch`), and durable lineage-correlated bidirectional steering (`AgentSteerBus`).

The [Cloud Decision Fast-Path v6 spec](cloud-decision-fast-path.md) defines the `gemini-decision-2` `/v1beta/decisions` visual UI fast loop (`FastPathRunner`), `TSKB_EXT_FENCE_V1` dual-epoch fencing and WebUI `operator_takeover` packet stamping, Wayland Layer 0 toplevel/layer-shell privacy Fail-Closed redaction, clean pre-overlay `dHash` CAS `act.chunk` execution, `< 1ms` `evdev` physical human preemption, event-driven atomic Wayland clipboard slot injection, and Dual-Signal Stage-2 risk gating.

The [Chat Step-Budget Guard, Device-to-Goal Handoff, and Runtime Epoch Awareness spec](chat-step-guard-and-runtime-epoch.md) closes silent max-step termination in Chat via three-layer wrap-up enforcement and deterministic fallback replies, adds Chat-to-Goal handoff guardrails and device-control routing hints for multi-step/game workflows, and introduces durable `<runtime-update>` session epoch deltas with stale tool-cache invalidation.

The [Realtime Co-Pilot Agent and Gemini Live Interactions Integration spec](realtime-copilot-and-live-interactions.md) defines the zero-SDK `LiveSessionPort` (`gemini-live-duplex-1` and `gemini-live-1` over `v1beta` Live Interactions WebRTC/WebSocket), edge-redacted 1 FPS cloud vision with full-frame pre-crop Wayland Layer 0 & self-WebUI masking, constructive `surface: "realtime"` isolation with end-to-end `device.shell` Goal stripping, the 4-Signal Stale Call Gate with Two-Phase Out-of-Band risk approval and `TargetExecutionLeaseManager`, 3-row Rolling Captions, and dual-path duration/token usage accounting.

The [Realtime Co-Pilot Device Target Selection and Binding spec](realtime-copilot-device-target.md) extends Realtime Co-Pilot with field-stripped `device-control.snapshot` target discovery, remote `TSKB_EXT_FENCE_V1` `frame.capture` eligibility alignment, an inline zero-portal `<RealtimeTargetSelector>` state machine inside `RealtimeCopilotPanel`, two-stage TOCTOU-free session target gating with `1.5s` epoch-fenced `refreshLiveFence`, full voice-only session isolation, `FrameFenceRing` clearing on mid-session disconnect, and race-free server/client graceful teardown.

The [Tiered Memory (L0/L1/L2) and Lossless Harness Compaction spec](tiered-memory-and-lossless-harness.md) adds the lossless L2 episode archive (`memory_episodes` + dual `trigram` / `porter unicode61` FTS5, migration `0033`), constructive `chat`+`goal`-only `episode_search`/`episode_read` isolation, L1 bi-temporal transactional Scoped VFS with `Float32` section chunks and `60ms`-bounded `RRF (k = 60)` hybrid recall (migration `0034`), reserved L0 turn-renderer budget floor with `L0ManifestCache`, 3-tier lossless microcompaction with a 3-strike circuit breaker, frozen-`AuthChain` Realtime `<memory-snapshot>` + transcript archival, and chrooted `PostGoalConsolidator` outcome summaries (ADR `0013`).

The [Full-Stack 2026 Literature Hardening spec](fullstack-2026-literature-hardening.md) extends the runtime across six pillars without external services: KV-cache-safe tool supersession with active-error protection and merged post-compaction `<persona-contract-anchor>` (`A-Anchor` + `Action-First`), anti-spoofing shared-prefix OneBot group proactive deference (`τ = 2`, `ρ = 6`, ProACT 8-breakdown repair skills, and lexical human self-repair verification), BATS `<goal-budget-tracker>` regimes with deterministic LIFO saga compensation and overflow-free `τ²-Bench` `pass^k`, backchannel-immune Realtime fast/slow turn-fence coordination with fail-closed CommitJIT `Dim-the-Chrome` verification and high-res decomposed GUI grounding, sub-millisecond FIDES/Progent symbolic privilege narrowing with MemSentry/MINJA memory promotion quarantine, and chrooted ReasoningBank procedural distillation, FadeMem bi-layer decay, SwitchMem modality selection, and LRU-cached in-RAM CSR Personalized PageRank recall (ADR `0014`).

The [Agent Tasks Manager and Explicit Opt-In Auto-Detach spec](agent-tasks-manager.md) introduces durable single-operation background task execution (`agent_tasks` + `agent_task_events`, migration `0035`, ADR `0019`) with explicit opt-in `blockingMode` (`sync_only` default, `auto_detach`, `always_async`), separated `turnWaitSignal` vs `taskExecutionSignal`, SEP-1686 MCP native Tasks & detached fallback, sandboxed `code_run` async mode (`SIGTERM -> SIGKILL` PGID cancellation), `ExternalJobPollDriver` for video generation, push-driven coalesced `follow-up` wakeups with non-privileged observer isolation, deferred `task_*` control tools, crash/shutdown reconciliation, and WebUI live task banner + unified `/tasks?tab=live|schedules` management.

## Priority order

| Phase | Spec                                                               | Why first                                                                                             |
| ----- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| 0     | [DSH baseline and audit](dsh-baseline.md)                          | Locks the compared deployment and feature inventory.                                                  |
| 1     | [NapCat operational parity](napcat-operations.md)                  | Makes cutover safe for real QQ traffic.                                                               |
| 2     | [Conversation policy and humanlike pacing](conversation-policy.md) | Restores group behavior without hard-coded DSH logic.                                                 |
| 3     | [Plugin host maturity](plugin-host.md)                             | Delivers migrations, task surfaces, tool policy, UI slots, and outbound hooks before feature plugins. |
| 4     | [Memory and context](memory-context.md)                            | Preserves DSH persona/group continuity and enables review.                                            |
| 5     | [Sticker and meme](sticker-meme.md)                                | Restores learned expression behavior.                                                                 |
| 6     | [Search and fetch](search-fetch.md)                                | Adds factual grounding and third-party tools.                                                         |
| 7     | [Proactive and scheduled messages](proactive-scheduler.md)         | Restores nudges, reminders, and supervised proactive turns.                                           |
| 9     | [Migration compatibility](migration-compatibility.md)              | Required before importing the actual DSH deployment.                                                  |

## Global contracts and conventions

- **Tool namespacing**: Plugin tools are registered under `<pluginId>.<action>` (matching `LocalToolBridge`). The model sees an allocated short, provider-safe name; namespacing is added only when two tools really collide. Routing, policy, discovery, and audit keep the canonical id.
- **Shared conversation serialization**: Inbound activity runs, steering/follow-ups, outbound pacing, and background proactive turns on the same conversation must acquire the same per-conversation execution lock.
- **Policy ownership**: Channel plugins own transport and platform actions only; access gating (`open`/`allowlist`/`disabled`), aliases, peer bots, and reply pacing live in the core conversation policy engine.

## Global rules

- External QQ content is transient evidence, not a source of truth for implementation details.
- Secrets never enter Git, logs, prompts, reports, or exported migration bundles.
- Destructive QQ actions and filesystem actions require explicit policy and audit.
- Plugin-owned features must use the SDK surfaces rather than direct server imports.
- SQLite remains the durable store unless an ADR explicitly changes it.
- Each phase ends with `bun run check` plus the module's specified integration checks.

## Release readiness (post-Phase 9)

The cross-cutting operational items are complete; current status stays in `docs/project-state.md`:

- Legacy schema/contract drift is removed: `messages.activity_id` is dropped (migration
  `0011_black_dust.sql`) and every RPC input schema, including `runtimeSettingsSchema` /
  `runtimeSettingsPatchSchema`, has a single definition in `packages/contracts`.
- `bun run test:e2e` runs a Playwright Chromium suite (`e2e/*.spec.ts`) against an isolated server +
  WebUI stack, covering sign-in/session persistence, local messaging, conversation policy revisions,
  and every built-in plugin panel.
- `bun run check:secrets` scans tracked files offline, `bun run ops:backup-drill` runs SQLite + blob
  backup/restore drills (schedulable through `@tsukaima/server`), and `docs/operations/runbook.md`
  documents production operation.
