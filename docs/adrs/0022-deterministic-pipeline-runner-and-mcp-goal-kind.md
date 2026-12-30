# ADR 0022: Deterministic Pipeline Goal Runner and MCP-First Goal Kind

- **Status**: Proposed
- **Date**: 2026-12-31
- **Related**:
  - [ADR 0012: Goal Notebook Memory](./0012-goal-notebook-memory.md)
  - [ADR 0016: Literature Wave 2 — MCP Security, Budget, and Persona Hardening](./0016-literature-wave2-mcp-security-budget-and-persona-hardening.md)
  - [ADR 0019: Agent Tasks Manager and Explicit Auto-Detach](./0019-agent-tasks-manager-and-explicit-auto-detach.md)
  - [Literature-Grounded Design Guidelines](../architecture/literature-grounded-design.md)

## Literature Basis

1. **RAC: Recoverable Agentic Compensation** (`arXiv:2605.03409`) — LLM-invented recovery and rollback after mid-flow failures compounds errors; transitions, retries, and error routing belong in deterministic code (`onError` / LIFO compensation stack).
2. **BATS: Budget-Aware Task Scheduling** (`arXiv:2511.17006`, COLM 2026) — Explicit budget telemetry and keeping deterministic steps outside LLM turns cuts redundant tool calls and wall-time waste.
3. **IAL-Scan** (`arXiv:2607.01641`) & **MeterRouter** (`arXiv:2611.34327`) — Monotonic outer transition bounds (`maxNodeTransitions`) and zero-LLM deterministic routing prevent unbounded agent loops.
4. **AsyncFC** (`arXiv:2605.15077`), **AsyncTool** (`arXiv:2605.27995`), & **Idempotency Is Not Recovery** (`arXiv:2611.23353`) — Long-running external tasks must poll via durable wakeup timestamps (`nextRunAt`) with atomic checkpoint persistence rather than blocking shell `sleep` loops.
5. **MCP-Zero: Active Tool Discovery** (`arXiv:2506.01056`) — Chat surfaces should keep `deferred: true` lazy tool discovery to save `~98%` prefix tokens; a scoped MCP-first Goal surface (`adapterKind: "mcp"`) intentionally promotes permitted MCP tools eagerly via `host.discoverTools` because those tasks exist specifically to orchestrate MCP tools without falling back to shell or GUI workarounds.
6. **Progent** (`arXiv:2504.11703`) & **FIDES** (`arXiv:2505.23643`) — Surface narrowing must be enforced deterministically by code, not prompt warnings: `mcp` and `pipeline` Goals default to `allowedCapabilities: []`, omit `device-control.*`/`device_*` unless explicitly opted in, and never expose coding/`admin_host`/`sandbox_*` tools.

## Context

In production media-editing workflows, running a multi-step flow (download -> split -> generate keyframes -> human approval -> submit async video jobs -> poll -> stitch -> send) through the generic `WorkflowGoalAdapter` caused four recurring failures:

1. **LLM burned turns on deterministic plumbing**: discovering paths, mapping container paths to host paths, running `sleep` loops, and retrying failed calls.
2. **No durable polling or approval primitive**: `GOAL_WAIT:` without a timer stalled indefinitely; approval gates relied on ad-hoc chat messages.
3. **Deferred MCP tools stayed hidden behind `tool_search`**, while `device_exec` was eagerly discoverable, nudging the planner toward shell/GUI workarounds (including direct SQLite reads of service databases).
4. **No clean Goal kind for MCP-heavy work** that omits `device_control` by default while presenting all permitted MCP tools directly.

## Decision

Introduce two complementary Goal adapters inside the existing `GoalAdapterRegistry` (reusing single-file `domain.sqlite` WAL persistence, budgets, recovery, notifications, and `goal_events` with **zero Drizzle schema migrations**):

### 1. `adapterKind: "pipeline"` — Deterministic Pipeline Goal Runner

- Declarative DAG/graph specification (`goalPipelineSpecSchema` in `packages/contracts/src/goal-pipeline.ts`) persisted alongside execution state inside `goal.checkpoint.pipeline`.
- Six node kinds:
  - `tool`: invokes a registered plugin/MCP tool deterministically (no LLM turn) with typed `{{...}}` template interpolation, optional prefix-based path mapping (`pathMappings`), bounded retries (`retry`), variable extraction (`assign`), and explicit `next` / `onError` edges.
  - `poll`: polls a deterministic tool using durable Goal waits (`kind: "wait"`, `nextRunAfterMs`, `modelTurnUsed: false`) until `until` matches, `failWhen` triggers, or `maxAttempts` / `timeoutMs` expires. Survives server restarts cleanly.
  - `approval`: parks the Goal in `needs_attention` (`modelTurnUsed: false`) with a templated prompt. Replies delivered via `goal_send` deterministically transition the Goal back to `waiting` and route to `next` (approved), `onReject` (rejected), or re-prompt (unclear).
  - `branch`: zero-LLM conditional routing (`equals`, `notEquals`, `in`, `exists`, `truthy`, `gt`, `lt`).
  - `transform`: zero-LLM `map_path`, `set`, and `pick` operations using exact-prefix replacement (immune to regex/ReDoS).
  - `llm`: the **only** node type that calls `runModelTurn`, reserved for judgment/creative/QC steps, with optional `expectJson` parsing and bounded retries.
- Safety invariants:
  - Monotonic `maxNodeTransitions` guard (default `100`, max `500`).
  - Bounded per-step persisted output (`16 KiB` serialized cap) to protect `domain.sqlite` checkpoint size.
  - Safe dot-path access rejecting `__proto__`, `constructor`, and `prototype`.
  - Tool invocations run through the Goal's narrowed `TurnAuthTracker` caller context (never bypassing plugin/AuthChain policy or exposing forbidden coding/admin tools).

### 2. `adapterKind: "mcp"` — MCP-First Autonomous Goal Kind

- Dedicated adapter (`McpGoalAdapter`) for open-ended multi-step MCP tasks that do not fit a fixed DAG.
- At Goal session setup (`createGoalSessionAuthHandler`):
  - Eagerly promotes permitted MCP tools (`mcp.*` / `mcp_*` allowed on the `goal` surface) into the session via `host.discoverTools`, bypassing per-server `deferred: true` (while leaving Chat's lazy discovery untouched).
  - Removes `device-control.*` / `device_*` tools unless the caller explicitly includes `"device.control"` in `allowedCapabilities`.
  - Continues to enforce `AuthChain` narrowing and omits `admin_host`, `sandbox_*`, coding, and chat-only tools.

## Consequences

- **Pros**:
  - Deterministic flows run retries, polling, path mapping, branching, and approval gates with zero LLM cost between judgment nodes.
  - Restart recovery works out of the box via existing `goals.checkpoint_json` and `next_run_at`.
  - MCP-heavy autonomous Goals immediately see all permitted MCP tools without being nudged toward `device_control`.
  - Zero new external services, daemons, or SQLite migrations.
- **Trade-offs**:
  - Pipeline specs are validated inside `checkpoint_json` rather than dedicated normalized DAG tables; if pipeline analytics/versioning later grow large, a future migration can extract them.
  - `mcp` Goals incur higher prefix tool tokens than deferred Chat turns, so callers should use `mcp` Goals only for multi-step MCP orchestration (and prefer `pipeline` when steps are known upfront).
