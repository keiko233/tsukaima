# Architecture

This document set is the durable design record for Tsukaima. Each file is meant to survive across multiple working sessions without needing the original conversation.

> [!IMPORTANT]
> **Literature-Grounded Design Mandate (`[LITERATURE-FIRST]`)**: Future designs across agent harness compaction, L0/L1/L2 memory, multi-party IM social gating, long-horizon Goal execution, full-duplex Co-Pilot/GUI actuation, and information-flow security **must** survey and cite empirical agent-systems literature rather than relying on ad-hoc prompt tweaks or magic heuristics. Start with [Literature-grounded design](literature-grounded-design.md), [ADR 0013](../adrs/0013-tiered-episode-vfs-memory.md), [ADR 0014](../adrs/0014-fullstack-agent-harness-and-security-hardening.md), and [ADR 0015](../adrs/0015-fullstack-build-startup-and-runtime-performance.md).

## Document map

| Document                                                                                  | Purpose                                                                                                                            |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| [Literature-grounded design](literature-grounded-design.md)                               | **`[LITERATURE-FIRST]`** Standing policy for research-backed architecture, adaptation invariants, and paper-to-module traceability |
| [Project state](../project-state.md)                                                      | Current phase, completed work, next actions, and context needed to resume                                                          |
| [Runtime and persistence](runtime.md)                                                     | Process model, TanStack Harness, SQLite persistence, storage boundaries, media, failure behavior                                   |
| [KV cache](kv-cache.md)                                                                   | Keyv-backed TTL cache, live-run streaming, reconnect snapshots, plugin cache                                                       |
| [Startup lifecycle](startup-lifecycle.md)                                                 | Boot stages, database migrations, service readiness, and shutdown                                                                  |
| [Runtime logging](logging.md)                                                             | Structured tracing records, console/SSE transports, retention, and WebUI rendering                                                 |
| [Domain model](domain-model.md)                                                           | Envelopes, activity windows, conversation resolution, users, memory, persona                                                       |
| [Database design](database.md)                                                            | Exact domain tables, durable boundaries, indexes, migrations, and query rules                                                      |
| [API design](api.md)                                                                      | oRPC namespaces, procedures, context, errors, realtime patterns, and WebUI flows                                                   |
| [Conversation flow](conversation-flow.md)                                                 | End-to-end message pipeline, aggregation, policy, model turn, tool execution, and output                                           |
| [Native IM runtime](native-im-runtime.md)                                                 | TanStack-native IM records, ordered ingress, steer metadata, and recovery invariants                                               |
| [Workspace and prompt hooks](workspace-and-hooks.md)                                      | Chat/workspace execution split, shared queueing, durable prompt hooks, and graceful updates                                        |
| [OneBot/NapCat integration](onebot.md)                                                    | Event normalization, action facade, reconnect, permissions, and operational edge cases                                             |
| [Plugins](plugins.md)                                                                     | Manifest, permissions, worker runtime, lifecycle, and built-in plugin requirements                                                 |
| [Plugin SDK](plugin-sdk.md)                                                               | Runtime API, context, RPC boundary, UI bridge, and testing expectations                                                            |
| [Plugin UI, status, and i18n](plugin-ui.md)                                               | Two-pane plugin page, trusted React panels, shared UI kit, status reporting, and plugin translations                               |
| [Plugin framework comparison](plugin-frameworks.md)                                       | Cordis, Pi extensions, Chord, and the chosen Tsukaima plugin design                                                                |
| [Plugin decoupling plan](plugin-decoupling.md)                                            | Host seam, `plugins/*` workspace, and the phase plan for moving core features into plugins                                         |
| [Memory](memory.md)                                                                       | Scopes, schema, retrieval pipeline, extraction policy, and admin review                                                            |
| [Model routing](model-routing.md)                                                         | Capability policies, provider registration, selection order, and usage accounting                                                  |
| [WebUI](web-ui.md)                                                                        | Admin console layout and interaction model                                                                                         |
| [Technology stack](tech-stack.md)                                                         | Full library choices, workspace layout, and dependency policy                                                                      |
| [es-toolkit conventions](es-toolkit.md)                                                   | Object/collection helper choices, patch merge semantics, and adoption scope                                                        |
| [Quality gates](../operations/quality.md)                                                 | Lint, format, commits, tests, scopes, and dependency review                                                                        |
| [Module decomposition and file budgets](../specs/module-decomposition-and-file-budget.md) | File line budgets, monotonic CI ratchet, and `lifecycle.ts` modularization blueprint                                               |
| [Implementation specs](../specs/README.md)                                                | Ordered parity specs for DSH migration and remaining runtime work                                                                  |
| [Implementation review 2026-11-12](../reviews/implementation-review-2026-11-12.md)        | Verified baseline, findings, and the remediation rounds for the first implementation pass                                          |

The system has five planes:

1. **Channel plane**: adapters normalize IM events into `MessageEnvelope`s and send outbound actions.
2. **Conversation plane**: TanStack Harness stores native session logs, inputs, submissions, usage, and compactions.
3. **Agent plane**: chat and workspace agents, model routing, prompt assembly, tools, plugins,
   durable prompt hooks, and policy.
   Ephemeral run state is published through the KV cache instead of being polled from durable.
4. **Domain plane**: users, relationships, memory, personas, stickers, moderation, and IM-specific state.
5. **Interface plane**: WebUI, admin APIs, migration tools, and deployment artifacts.

The bot host is a single Bun process for the first implementation. Plugin workers and coding jobs may run as separate Bun processes, but the conversation store remains the source of truth.

```text
NapCat / OneBot v11
        |
OneBot Channel (outbound WS)
        |
MessageEnvelope -> Activity Aggregator -> Conversation Router
        |
TanStack Harness session log + durable turns
        |
Agent Runner -> Model Router -> Magpie / direct providers
        |
Plugins, Memory, Persona, Stickers, Search, OneBot tools
        |
WebUI / Admin APIs
```

## Primary packages

| Concern                     | Choice                                              | Notes                                                                                        |
| --------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Runtime                     | Bun                                                 | Main process, workers, scripts, and toolchain                                                |
| Durable conversations/tasks | `@tanstack/ai-harness` + `@tanstack/ai-persistence` | Session logs, native turn queueing, and recovery                                             |
| HTTP/API                    | Elysia + oRPC                                       | Zod-validated RPC contracts mounted on Elysia                                                |
| Frontend                    | React + TanStack + beUI                             | Router, Query, Form, and oRPC TanStack Query plugin                                          |
| Domain storage              | SQLite + Drizzle ORM                                | Domain data and Harness persistence share `domain.sqlite`; runtime blobs stay outside SQLite |
| Model abstraction           | `@tanstack/ai`                                      | Adapter-backed provider and tool execution                                                   |
| Coding capability           | `packages/coding`                                   | Governed worktrees and path allowlists; never expose directly to IM                          |
| MCP                         | `plugins/mcp`                                       | Governed external tools and media passthrough                                                |

TanStack Harness imports are isolated behind `packages/core`. Upgrades require the native IM,
restart, queue/interrupt, and policy-denial conformance tests; plugins never touch storage internals.
