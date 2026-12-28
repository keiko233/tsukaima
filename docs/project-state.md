# Project state

This file is the cross-session handoff record. Update it whenever implementation phase, schema, contracts, or next actions change.

## Current status

- Project name: `tsukaima`.
- Repository initialized on branch `main`.
- First commit: `5dc80bc Add Tsukaima Chatbot architecture and DSH migration plan`.
- Current phase: implementation-spec Phases 0–9 and the Release Readiness checklist are complete.
  The closed reply loop, oRPC contract layer, ingest boundary, persona/memory injection, admin
  authentication, plugin host, feature plugins (`onebot-napcat`, `openai-compatible`,
  `sticker-meme`, `proactive-scheduler`, `search-fetch`), DSH migration kit,
  Playwright WebUI E2E suite, secret scanning, and backup/restore drills all exist. Remaining
  work is operational: run the real DSH snapshot/import/verify/rollback and cut NapCat over.
- Post-cutover chat agent runtime refactor (`docs/specs/chat-agent-runtime-refactor.md`, Batches 1–6)
  is implemented: frozen static system prompt prefix with ephemeral per-run `<turn-context>` hooks
  and chat-native compaction (`Batch 1`), responsive burst pacing with mid-turn narration, lock-free
  outbound delivery, OpenAI sampling/timeout guards, and poke notices (`Batch 2`), async semantic
  memory consolidation (`0019`), cross-session privacy awareness, and QA consistency recall
  (`Batch 5`), per-conversation social familiarity profiles (`0020`), output humanization guards,
  fail-open pre-model gating, and fast-lane busy interjection (`Batch 6`), curated eager chat tools
  with current-chat addressing, OneBot parity, and inline/single-step stickers (`Batch 3`), and
  governed fail-closed IM-to-Workspace delegation, unified timezone-aware scheduling with
  quiet-hours deferral, and explicit plugin runtime boundaries (`Batch 4`).
- Goal Execution Surface (`docs/specs/goal-execution-surface.md`, ADR `0011`, migration `0030_goal_execution_surface.sql`) is implemented as a peer surface to Chat and Coding Workspace (`chatKind = "goal"`, `tsukaima/goal`): dedicated `goals` and `goal_events` tables, non-blocking `goal_*` tools, independent `GoalRunner` (never holding parent chat locks), domain-agnostic `GoalAdapter` (`WorkflowGoalAdapter`, `DeviceGoalAdapter`), strict surface/privilege isolation, hardened `LocalActionPolicyEngine` (`device_policy` primary with `device_autopilot` compatibility alias; migrated away from misleading "自动驾驶"/"Autopilot" copy), and `/tasks/goals` WebUI management.
- Goal notebook memory (`docs/specs/goal-notebook-memory.md`, ADR `0012`, migration `0032_goal_notebook_key.sql`) is implemented: Goal sessions read parent-chat conversation memory plus the frozen owner's `user` memory for non-group origins, share admin-owned `/projects/goal-<key>/` notebooks through `mem_patch` under a write chroot with quotas, receive a per-step notebook prompt and an ephemeral `goalNotebookNudgeToolCalls` nudge, get an idempotent terminal journal fallback, and are skipped by consolidation and extraction.
- Bun workspace, strict TypeScript config, domain schema/migrations, Pi Durable Bun SQLite adapter, startup lifecycle, Elysia + oRPC API, and React/TanStack WebUI exist.
- Implemented packages:
  - `packages/contracts`: message, conversation policy, activity window, submission, and admin event schemas.
  - `packages/contracts`: additionally owns the oRPC `appContract` (`api.ts`), so every RPC
    input/output schema and every client-facing type has exactly one definition. The WebUI derives
    its client, query keys, and types from it; no hand-written wire types remain.
  - `packages/core`: durable conversation host, activity aggregation, trigger classification,
  lurk-marker handling, output normalization/stripping, per-conversation execution lock,
  steering/follow-up submission, deterministic fake model, OpenAI-compatible provider,
  capability routing, and usage accounting.
  - `plugins/onebot-napcat/src/protocol`: outbound WebSocket channel, NapCat event normalization, private/group send actions, access-token headers, reconnect backoff, and action timeouts. The former `packages/onebot` workspace was folded into the plugin, so the protocol implementation ships only with its only consumer.
  - `packages/coding`: native Pi workspace runner, worktree policy, sandboxed command execution, DB-backed coding task/proposal/approval/deployment stores, and reload controller.
  - `packages/migration`: DSH snapshot inspection, session/persona/memory/sticker/settings normalization, compression hook, dry-run/import/verify/rollback pipeline.
  - `packages/sdk` and `packages/plugin-registry`: plugin manifest validation, permissions, tool/hook/UI bridges, runtime context, channel/settings/requests/audit host surfaces, install/upgrade/downgrade/quarantine lifecycle, plugin-owned migration registry, durable task/storage contracts, tool policy, declarative UI registry, and the mature Bun Worker protocol (handshake, cancellation, streamed logs/progress, host-mediated storage/audit, bounded restart, timeout/backpressure).
  - `plugins/onebot-napcat`: built-in channel plugin that owns the OneBot channel lifecycle, settings, diagnostics, and request resolution.
  - `plugins/openai-compatible`: built-in model-provider plugin. It registers a provider factory with the host; its API key, base URL, discovered multi-model catalog, enablement, and capability metadata live in plugin config and environment fallbacks, not in host runtime settings.
  - `packages/chaos`: transient storage failure injection, restart drill, rate limiting, idempotent ingestion, and abuse guards.
  - `tools/ops`: offline secret scanner (`check:secrets`), and the reusable SQLite + blob backup/restore drill (`ops:backup-drill`). The drill logic itself lives in `packages/migration/src/backup-drill.ts` and is reused by `@tsukaima/server` scheduling.
- Runtime target is Bun.
- Runtime settings are limited to interface/log level concerns. Provider and channel configuration are owned by their plugins; secret values are never returned by the API.
- Repository state is a first-class read model. `packages/coding/src/git.ts` holds the only `git`
  spawn (argv arrays, per-call environment, timeout and output cap), `RepositoryService` turns it
  into branch, upstream, ahead/behind, dirty counts, remotes, worktrees, tags, and HEAD version,
  `admin.repository.status` publishes it, and Settings -> Upgrades renders it above the existing
  upgrade flow. `TSUKAIMA_REPOSITORY_ROOT` now names the checkout instead of relying on
  `process.cwd()` implicitly. GitHub CLI login, PR/issue/CI reads, and governed writes are
  specified in [git-github-integration.md](specs/git-github-integration.md); login and reads are
  built, governed writes are not.
- Built-in plugins are loaded from `apps/server/src/plugins/builtin.ts`; the OneBot channel is now a plugin, not lifecycle code. `TsukaimaLifecycle` no longer holds channel, request, or identity-resolution logic.
- Assistant answers are delivered back to their origin channel by `apps/server/src/services/reply-dispatcher.ts`.
  The durable host observes the settled submission (`onAnswer`), the dispatcher claims the outbound
  row through the `(conversationId, durableEntryId)` unique index before sending, so delivery is
  at-most-once across restarts, and it emits `after.reply`. Local `webui` chats persist the same
  outbound rows without a channel send. Because the observer is in-memory, the dispatcher also
  replays committed answers that have no outbound row (`recoverUndispatchedAnswers`), so a restart
  mid-turn does not lose the reply. A durable `reply_dispatch_expectations` row is written *before*
  the turn is admitted, and recovery resolves that exact submission by request id, so a crash
  between the answer commit and the first dispatch claim is covered without ever inferring a reply
  from transcript history. Old, intermediate, and deliberately suppressed assistant entries are
  therefore never resent. A `reply_dispatch_intents` ledger still records each claimed send and the
  outbound unique index keeps delivery at-most-once. Claimed ledger rows written before the
  expectation table existed carry no submission request id; they are never replayed from history
  and are reported once per process (`message.answer-recovery-unavailable`) so an operator knows
  that a pre-upgrade reply may be missing.
- Background `TSUKAIMA_SCHEDULE_LATER` is a durable obligation, not silence. The originating
  plugin is recorded on the background expectation; before suppression settles, the host writes a
  `plugin_follow_up_intents` row. The plugin materializes its own scheduled task from that outbox
  with a stable dedupe key, and startup plus each tick replay pending rows. A failed handoff leaves
  the reply expectation and outbox pending instead of reporting suppression success, and a retried
  scheduler task reuses its exact durable background answer rather than running the model again.
- Inbound envelopes are validated with `messageEnvelopeSchema` before anything is persisted, and
  identity resolution runs in a single synchronous transaction, so concurrent messages from a new
  user cannot create a duplicate user or a racing canonical identity.
- Inbound channel media is fetched through `apps/server/src/services/media-fetch-guard.ts`: only
  public HTTP(S) destinations, every redirect re-validated, a hard byte cap, and an image-only
  content-type allowlist. Private hosts are denied unless listed in
  `TSUKAIMA_MEDIA_FETCH_ALLOWED_HOSTS` (for a same-host channel sidecar). `/media/:id` serves only
  image/audio/video types, everything else as `application/octet-stream`, with `nosniff` and a
  sandbox CSP.
- Persona and memory are injected into every model request as pi-durable prompt sections
  (`tsukaima-persona`, `tsukaima-memory`) rendered per conversation from the domain database by
  `apps/server/src/services/context-provider.ts`. Retrieval ranks by keyword overlap, then
  importance, then recency; a 4000-character budget caps the injected text, and any provider error
  degrades to no injection rather than failing the turn. Memory content is never logged.
- The admin surface uses Better Auth 1.7. Username/password sign-in, logout, session refresh, cookie
  signing, password hashing, and rate limiting are native Better Auth routes under `/api/auth/*`;
  only `auth.status` remains on oRPC. Every `admin/*` procedure and both SSE endpoints pass the
  request headers to `auth.api.getSession` and reject anonymous access with `UNAUTHENTICATED`.
  Better Auth stores `auth_user`/`auth_account`/`auth_session`/`auth_verification` in the domain
  database. The first administrator is bootstrapped from
  `TSUKAIMA_ADMIN_USERNAME`/`TSUKAIMA_ADMIN_PASSWORD`; with no stored user and no environment
  credential the whole admin surface stays locked. Sessions survive restarts and use
  `tsukaima.session_token`, `HttpOnly`, `SameSite=Lax`.
- Audit entries now accept an optional actor. Better Auth session hooks record sign-in/sign-out as
  `admin:<username>`, the RPC middleware records mutating admin calls with the same actor, and the
  old supplementary audit shim has been removed.
- Plugin tools are offered to the model. `PluginHost.tools()` aggregates every started plugin's
  `context.tools`; `createPluginToolsExtension()` adapts them to pi-durable registrations and the
  host installs one extension alongside the persona/memory sections. Permission denial and plugin
  errors become `isError` tool results instead of throwing, and every invocation writes an audit
  row. The model-facing name is allocated from the canonical `<pluginId>.<tool>` id: the action
  segment is used when unique, and the namespaced provider-safe form is kept when two tools collide
  (`onebot-napcat_send` / `sticker-meme_send`). Routing and audit keep the canonical name, and
  historical provider-safe or hash-suffixed names still resolve for persisted allowlists.
- Live updates use `GET /events/stream` (SSE) and require the admin session cookie exactly like
  oRPC. It publishes `snapshot`, `heartbeat`, `message.received`, `activity.opened`,
  `activity.closed`, `before.reply`, `after.reply`, and the live agent run frames `run.state` and
  `run.delta`. The WebUI keeps one `EventSource`, validates each frame with `liveEventSchema`, and
  invalidates the affected TanStack Query keys instead of polling. `GET /events/logs` is
  authenticated the same way.
- The live agent view keeps a complete call chain: `LiveRunCache` folds successive `pi.live`
  snapshots into model-call, reasoning, and tool steps spanning every round, while the current
  round streams through `partialThinking`, `draftTools`, and `tools`. The OpenAI-compatible
  provider consumes the provider's SSE stream as it arrives, so text and reasoning no longer wait
  for the full completion. Retries expose the attempt and backoff instead of reverting to a bare
  "waiting for model" label.
- Plugin configuration lives in the domain `meta` table under `plugin-config:<pluginId>` with `manifest.configEnv` fallbacks. `/admin/settings` exposes only host settings (`logLevel`, active `modelProviderId`) plus generic plugin config views; the former `onebot*` and `openAi*` wire aliases are gone.
- `adminBase` authenticates every admin procedure and audits only procedures whose contract metadata says `audit: true`. Mutations are declared in `packages/contracts/src/api.ts`; successful and failed calls both produce an `admin.rpc` row, and adding a new mutation cannot silently bypass audit by forgetting a path list.
- Plugin host surfaces now include `models.registerProvider`, `rpc.register`, and `ui.register` aggregation. The model provider factory can report `isConfigured()`; the lifecycle falls back to the deterministic fake model when the provider is absent, unconfigured, or fails to build.
- `TsukaimaPlugin.prepare(context)` runs before the conversation host is built, so model providers and other host-surface registrations exist before model selection. `setup(context)` still runs later for channel adapters and runtime work.
- OneBot settings apply live through the plugin's `settings.onChange`: changing the WebSocket URL or access token restarts the channel and reconnects without a server restart. Provider settings still require a restart.
- Runtime logging uses structured records rendered in Rust `tracing` style, with a bounded in-memory buffer, SSE delivery, and a Shiki ANSI-rendered diagnostics viewer.
- TanStack file-based routing, Paraglide i18n (`en`, `zh-cn`), TanStack Query data wiring, and beUI components under `apps/web/src` are active.
- WebUI routes are grouped under `(messaging)` and `(system)`. Route-specific code lives in the matching `_modules` directory; shared shell code lives in `routes/_modules`.
- `chat_objects` is separate from `conversations`, which now represents Tsukaima sessions. Each external chat object has one explicit receiving session for new messages.
- Incoming messages are protected by a durable message receipt plus `(chat_object_id, platform_message_id)` uniqueness. Activity windows flush after inactivity and resume after restart.
- The request inbox persists OneBot friend/group request events separately from chat turns. Decisions are capability- and connection-aware; timeouts remain uncertain.
- Conversation policy is a versioned durable document (`tsukaima.conversationPolicy`) owned by the
  domain `policies` table. Global defaults inherit into conversation overrides, every update
  writes a new active revision and keeps previous rows with `isActive = 0` for history. The
  policy owns access (`privateAccess`/`groupAccess`), allowlist/keywords/aliases/peer bots,
  burst/cooldown/rate limits, quiet hours, output pacing, and the tool allowlist.
- Inbound activity is classified as `direct`, `soft`, `ambient`, or `ignored`. Ignored traffic is
  dropped before `messages` and the durable host, with a cumulative counter plus a rate-limited
  `conversation.trigger-ignored` audit row. Ambient messages persist with
  `messages.trigger_classification = 'ambient'` and group context but never enter the activity
  window. Direct/soft turns receive a compact trigger contract and the model may return
  `TSUKAIMA_LURK`; that marker is suppressed before outbound history/channel dispatch and recorded
  as an audited no-send (`message.lurk`).
- Burst settle, max-wait, max-count, cooldown/rate-limit aggregation, and steer-then-follow-up
  all run under a shared per-conversation execution lock. While a run is working, a fast
  sidechat classifier reads the running request, the partial answer, and the pending window;
  `interrupt` aborts only the generation task (queued inputs stay), `steer` places the window at
  the next tool boundary, and `wait` keeps collecting until the run is idle. A missing, slow, or
  low-confidence classifier degrades to `wait`. Interrupts are bounded by run age, a per-minute
  ceiling, and a maximum hold time.
  Outbound delivery strips Markdown, groups ordered text and media into separate message batches
  (newlines and stickers/media each go out individually, preserving source order), applies the
  immediate-message cap, optional typing/delay, send intervals, and per-conversation cancellation
  on new inbound turns.
- Personas are versioned rows with explicit `aliases_json` (shared with trigger aliases) and
  active-version filtering. `persona_bindings` supports global, chat-kind, chat-object, and
  conversation scopes; resolution is conversation/chat-object > chat-kind > global. The compact
  identity and conversation-policy prompt sections render before memory.
- The WebUI conversation view exposes conversation rules (trigger/access, pacing, quiet hours,
  rate limit, output chunking/delay/typing/Markdown, tool allowlist, persona binding, and policy
  history). All mutations use authenticated oRPC admin routes and are audited.
- `messages.activity_id` was dropped from the Drizzle schema and removed from server writes and
  tests (migration `0011_black_dust.sql`). Runtime turn/activity IDs stay inside `@tsukaima/core`
  (`conversation-host.ts`), `memory-service.ts`, and `event-stream.ts`; they are not persisted on
  `messages`.
- `runtimeSettingsSchema`/`runtimeSettingsPatchSchema` have exactly one definition in
  `packages/contracts/src/api.ts`; `apps/server/src/runtime-settings.ts` imports them from
  `@tsukaima/contracts`. `remoteModelsInputSchema` no longer has a server duplicate.
- A Playwright Chromium E2E suite (`e2e/*.spec.ts`, root `playwright.config.ts`,
  `bun run test:e2e`) starts an isolated stack: a temporary data directory, the real
  `@tsukaima/server` with a fake model provider and bootstrap admin credentials from env, and a
  `@tsukaima/web` Vite server on ephemeral ports. It covers sign-in/session persistence, local
  messaging, conversation policy revisions, and every built-in plugin panel.
- `bun run check:secrets` scans `git ls-files` offline for private keys, provider tokens, JWTs,
  credential assignments, password-bearing connection strings, and forbidden sensitive files. It
  supports inline `secret-scan:allow` markers and a documented path allowlist.
- `bun run ops:backup-drill` checkpoints both SQLite databases, snapshots `domain.sqlite`,
  `durable.sqlite`, and the blob directory, verifies manifest hashes, restores into isolated
  staging, runs `PRAGMA integrity_check`, compares blob SHA-256 and file counts, and writes a
  secret-free report. `@tsukaima/server` can schedule it via
  `TSUKAIMA_BACKUP_DRILL_INTERVAL_MS`; it is disabled by default and in tests.
- `docs/operations/runbook.md` documents deployment prerequisites, secrets, NapCat setup,
  `/healthz`/`/readyz`, the offline DSH snapshot → dry-run → import → verify → rollback workflow,
  scheduled drills, and supervised deployment reload recovery.

## Confirmed decisions

| Topic                     | Decision                                                                                |
| ------------------------- | --------------------------------------------------------------------------------------- |
| Runtime                   | Bun                                                                                     |
| Conversation/task core    | `pi-durable` over SQLite with a local Bun SQLite adapter                                |
| Domain database           | SQLite through Drizzle ORM, separate file from durable storage                          |
| HTTP framework            | Elysia                                                                                  |
| RPC                       | oRPC with Zod schemas                                                                   |
| Frontend framework        | React                                                                                   |
| Router                    | TanStack Router                                                                         |
| Server-state              | TanStack Query                                                                          |
| Forms                     | TanStack Form                                                                           |
| UI                        | beUI design system through its shadcn-compatible registry                               |
| Migration source          | Current DSH only; AstrBot is not migrated                                               |
| Downtime during cutover   | Allowed                                                                                 |
| Self-iteration deployment | Host-built images from approved deployment branches; agent creates proposals |
| WebUI authorization       | One administrator                                                                       |
| Authentication            | Better Auth with SQLite-backed users and sessions                                       |
| OneBot mode               | Tsukaima actively connects to NapCat WebSocket server                                     |
| LLM-assisted migration    | Allowed, especially for conversation compression and memory extraction                  |
| Project name              | `tsukaima`                                                                        |

## Design documents already written

- `README.md`
- `docs/architecture/README.md`
- `docs/architecture/runtime.md`
- `docs/architecture/domain-model.md`
- `docs/architecture/plugins.md`
- `docs/architecture/workspace-and-hooks.md`
- `docs/architecture/web-ui.md`
- `docs/architecture/model-routing.md`
- `docs/architecture/tech-stack.md`
- `docs/architecture/logging.md`
- `docs/migration/dsh.md`
- `docs/migration/migration-kit.md`
- `docs/roadmap.md`
- `docs/operations/quality.md`
- `docs/operations/runbook.md`
- `docs/reviews/implementation-review-2026-11-12.md`
- ADRs 0001–0012

This file may fall behind individual documents during rapid edits, but the documents above should always contain the most detailed truth.

## Plugin framework evaluation

The current plugin design is a small Tsukaima SDK informed by Cordis, Pi coding-agent extensions, and Pi Chord. It is documented in `docs/architecture/plugin-frameworks.md`.

Current position:

- Do not adopt Cordis RC as a core dependency.
- Do not treat DSH plugins as Cordis-compatible packages.
- Use Pi concepts for the coding workspace plane.
- Use Chord only as a design reference for versioned API packages, workers, reload, and UI registries.
- Keep bot plugin APIs in the Tsukaima SDK with explicit permissions and policy.

## What has not been decided yet

These are implementation-level decisions, not blockers for starting scaffolding:

1. Exact Drizzle schema version numbers and migration policy.
2. Exact oRPC procedure shape for every WebUI screen.
3. Exact plugin config validation behavior for `configSchema`.
4. Exact model policy seed values for Magpie and the OpenAI-compatible deployment.
5. Exact WebUI route/procedure surface.
6. Exact DSH session format parser behavior for every field type.
7. Exact deployment approval form and audit record shape.

## Implementation status

- Phase 0: DSH baseline/audit inventory, value classes, and the secret-free audit record are implemented.
- Phase 1: durable storage conformance, conversation host, fake model, activity policy/window, admin contracts, health lifecycle, and OneBot/NapCat operational parity are implemented.
- Phase 2: OneBot outbound WebSocket is connected in lifecycle startup; inbound envelopes are normalized, deduplicated by domain conversation key, and routed to reusable durable conversations. Conversation policy, trigger classification/lurk handling, cooldown/burst queues, humanlike output pacing, persona binding precedence, and admin policy/persona UI/API are implemented.
- Phase 3: model registry/policy routing, OpenAI-compatible provider, provider settings, usage accounting, plugin migrations, durable plugin storage/tasks, layered tool policy, ordered reply transforms, declarative UI components, granular channel/model capabilities, install lifecycle/quarantine, and the mature worker contract are implemented.
- Phase 4: memory extraction/review, scoped recall, compaction, and the memory admin UI are implemented.
- Phase 5: `sticker-meme` Telegram sticker-set import (including TGS/video-to-GIF rendering with padding trim and white flattening, plus animated frame contact sheets for vision), semantic preprocessing (emoji/title heuristics with an optional vision model), panel-managed bot token, review, selection, send tokens, transforms, and panel are implemented. Local directory/ZIP/DSH imports remain for migration.
- Phase 6: `search-fetch` multi-provider routing, SSRF-hardened fetching, cache, redaction, tools, and panel are implemented.
- Phase 7: `proactive-scheduler` durable tasks, gates, decisions, tools, and panel are implemented.
- Phase 8: governed workspace coding tasks/proposals/approvals, supervised reload, deployments, and rollback are implemented. The legacy self-iteration plugin and its model tools were removed; native Pi workspace execution is the only coding surface.
- Phase 9: offline DSH v4 snapshot, parsers, normalize/dry-run/import/verify/rollback pipeline, migration CLI, and backup/restore rollback are implemented. A real read-only snapshot → dry-run → import → verify rehearsal passed against an isolated lab database; the live DSH cutover has not been executed.
- Deployment Readiness: `messages.activity_id` and duplicated RPC schemas are removed, the
  Playwright WebUI E2E suite exists, the GitHub Actions test workflow enforces checks and tests,
  secret scanning and scheduled SQLite + blob backup/restore drills exist, and the production
  runbook is written.

Verified baseline (this working tree):

```sh
bun run check:secrets
bun --filter '@tsukaima/web' check:i18n && bun --filter '@tsukaima/web' lint:i18n && bun --filter '@tsukaima/web' build
bun run check
bun run test:e2e
```

Observed results: secret scan passes over the tracked tree; WebUI i18n checks, i18n lint, and the
production build exit `0`; `bun run check` passes version consistency, lint, formatting, all
TypeScript projects, and the full test suite; `bun run test:e2e` passes against the isolated
stack.

Live DSH rehearsal (this working tree):

- A read-only capture was rehearsed against an isolated lab database. Exact file sizes, counts,
  identifiers, and chat content stay in private operations records and are not copied here.
- The rehearsal covered the NapCat history dump, every `recent.jsonl` window (including backups and
  pending rebuilds), `cross-recent.jsonl`, archived history rows, and successful control-session
  send tool calls; assistant reports from non-chat sessions are not treated as chat.
- Every verify check passed (checksums, counts, references, secrets, plugin config, rendering, fake
  model smoke turn). Re-import returned the original completed run id with identical counts.
- The rehearsal exposed and fixed captured-snapshot wrapper ingestion, concatenated-volume tar
  extraction, zstd byte parsing, array-shaped `cordis.patch.yml` mapping, numeric session
  timestamps, content-block image attachments, per-session NapCat identity suffixes, prompt-derived
  QQ history parsing, backup-session exclusion, memory-space ID collisions, and large-import
  statement batching.

## Next implementation steps

The implementation phases are done. Remaining work is operational:

1. **Phase 9 cutover**: freeze DSH, take the final snapshot, repeat dry-run → import → verify on the
   production copy, and keep the rollback run id until the cutover is accepted.
2. **NapCat cutover**: connect the production bot account, validate channel diagnostics, and tune
   conversation policies per group.
3. **Scheduled operations**: enable `TSUKAIMA_BACKUP_DRILL_INTERVAL_MS` in production and alert on
   failed drill reports; run `bun run check:secrets` before every deploy.
4. **Ongoing review**: use the deployment approval flow for every runtime change.

The full built-in plugin inventory and migration order are tracked in
`docs/architecture/builtin-plugin-migration.md`.

## Current known limitations

- QQ history is merged from several incomplete sources: OneBot history dumps, per-chat
  `recent.jsonl` windows, backup/pending copies, `cross-recent.jsonl`, session prompt context, and
  successful send tool calls. Anything older than all of those (or posted while every recorder was
  down) can still be missing. Prompt-derived inbound timestamps have minute precision and infer the
  UTC date from the prompt event; OneBot/recent rows keep exact timestamps.
- WebUI/work transcripts import assistant visible text plus tool calls/results verbatim. This
  preserves agent history but can make work conversations very large; tool outputs can repeat
  file contents and diagnostic logs.
- One inbound burst is answered when its activity window settles (`pacing.burstSettleMs`, 8 s by
  default), unless a long message or max-wait forces an earlier submission. While a run is
  working, pending messages stay in the window and a configurable fast sidechat model decides
  whether to interrupt, steer, or wait. Without a configured sidechat model the classifier uses
  the active model; a slow or unavailable classifier always falls back to waiting.
- Reply delivery is at-most-once, and committed answers are recoverable: startup and the periodic
  sweep replay only turns with a pending `reply_dispatch_expectations` row, resolving each durable
  submission's terminal answer by request id. Recovery never scans history, so suppressed or
  intermediate entries cannot be re-sent; every pending expectation is visited regardless of
  conversation age or count, so a backlog cannot starve. The outbound claim still prevents a double
  send; a crash between claiming the row and the send stays `pending` and is left for
  `reconcilePendingDeliveries`. External answers are skipped while their channel is disconnected
  so a later sweep can still deliver them.
- Deferred proactive follow-ups survive every boundary: the plugin owns the task, the host owns the
  durable handoff, and neither a crash after the answer nor one after the task insert can duplicate
  the follow-up. The only acknowledged limitation is an upgrade from a background expectation
  written before `source_plugin_id` existed: a recovered `schedule-later` marker with no plugin
  origin is abandoned with `marker_schedule-later_missing_plugin_origin` and audited, because the
  host cannot safely infer which plugin should own it.
- Answers with no text blocks (tool-only) produce no reply. Output is newline- and
  media-aware: each text unit and each sticker/image is delivered as its own message batch in
  source order, with platform-length splitting inside a batch.
- Better Auth sign-in throttling is per client IP. Direct connections use Bun's socket peer
  address; reverse proxies must be listed in `TSUKAIMA_TRUSTED_PROXIES` before their forwarded chain
  is trusted. There is no password-rotation UI or multi-admin model yet. Migration `0005` drops the legacy
  `admin_credentials` table; an existing deployment must have the bootstrap env values available
  for the first run after upgrade or use a dedicated credential-import tool.
- Hook payloads are asymmetric: `activity.opened`/`activity.closed` carry durable ids while
  `before.reply`/`after.reply` carry domain ids. `task.created`/`task.completed` now emit from the
  host task service.
- SSE has no `Last-Event-ID` replay; a reconnect relies on the fresh `snapshot` followed by
  re-query, and a logout does not tear down an already-open stream (it is authorised at connect
  time).
- The tool name the model sees is still a hashed provider-safe alias; plugin routing and audit use
  the original `<pluginId>.<action>` name.
- Declarative UI components are host-rendered data cards; runtime-installed third-party React
  panels still require the future iframe sandbox rather than the trusted build-time tier.
- Unread state, chat-object pin/archive controls beyond session archive, and group management
  actions are not implemented.
- The Playwright suite runs against the deterministic fake model and a fresh temporary database;
  it does not exercise a live NapCat connection or the real provider.

## How to resume in a new session

1. Read this file first.
2. Read `docs/architecture/README.md`.
3. Read `docs/architecture/tech-stack.md` and `docs/architecture/database.md` for scaffolding.
4. Read `docs/architecture/conversation-flow.md`, `docs/architecture/api.md`, and `docs/architecture/plugin-sdk.md` for runtime behavior.
5. Read `docs/migration/dsh.md` when touching migration.
6. Check `git status` and `git log` for uncommitted work.
7. Do not invent new high-level decisions without checking whether an ADR already exists.

## Conventions for updating project state

- Mark an item complete only after code/tests/docs exist.
- If a decision changes, update the relevant ADR and this file.
- Keep the "Next implementation steps" list concrete and ordered.
- Do not store secrets, tokens, QQ content, or DSH session content here.
