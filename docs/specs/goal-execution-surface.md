# Goal Execution Surface, Non-Blocking Chat & Autonomous Device Operation

Status: Accepted  
Supersedes: Treating local action-policy loops or Coding Workspaces as long-running device/game agents.  
Related ADR: [ADR 0011: Goal Execution Surface](../adrs/0011-goal-execution-surface.md)

## 1. Execution Surface Taxonomy

Tsukaima separates three first-class execution surfaces:

| Surface | Harness Name | Chat Kind | Purpose | Never Allowed |
| --- | --- | --- | --- | --- |
| **Chat** | `tsukaima/chat` | `private`, `group`, `webui` | Conversation, clarification, quick short actions, launching and supervising Goals or Workspaces | Coding repo tools (`bash`, `edit`, `write`, proposals); holding conversation lock across multi-minute loops |
| **Coding Workspace** | `tsukaima/workspace` | `workspace` | Git worktrees, code edits, tests, proposals, isolated scratch sandbox | Device control tools (`device_*`), game/desktop loops |
| **Goal Session** | `tsukaima/goal` | `goal` | Long-running, pausable, steerable, budget-bounded, event-driven execution across devices or non-device workflows | Repo editing, `bash`, proposals, deployment, unrestricted host shell, parent chat lock |

Supporting primitives remain scoped to their roles:
- **Local Action-Policy Loop** (`device_policy`, compat alias `device_autopilot`): short-lived (seconds to <=10 min), high-frequency (0.5–30 Hz) edge VLA/control loop invoked as a tool by a Goal or quick chat action.
- **Watcher** (`device_watch`): zero-token edge event source that wakes a waiting Goal; not a standalone task system.
- **Plugin Task / Scheduler**: durable one-shot or periodic trigger; never holds a parent conversation lock for a multi-minute loop.

## 2. Answering the 14 Core Design Questions

1. **When to create a Goal vs. normal chat / single tool call?**
   - Create a Goal when work spans multiple phases, waits on external state (game rounds, downloads, installs, service readiness, multi-app workflows), requires pause/resume/steer, or exceeds a single short interaction (~15–30 s).
   - Keep in normal chat: Q&A, a single screenshot/click/short command, one-off reminders (Scheduler), code edits (Coding Workspace), or async media generation with its own job system.
2. **Open-ended vs. terminal Goals**:
   - Terminal Goals specify `objective` + verifiable completion criteria.
   - Open-ended Goals (e.g., "play along with me", "explore and grind stages") omit a unique terminal condition and instead bind `objective + constraints + budget + stopPolicy` (`pause_on_budget` or `needs_attention_on_budget`).
3. **Preventing unbounded execution**:
   - Every Goal has hard budget caps: `maxWallTimeMs` (default 30 min), `maxModelTurns` (default 24), `maxActions` (default 60), `maxIdleMs` (default 10 min), `maxCostUsd` (optional), and `maxConsecutiveFailures` (default 3). Exhausting any cap transitions the Goal to `paused` or `needs_attention` per `stopPolicy`—never silent infinite looping.
4. **Relationships**:
   - A `Goal` owns its own `conversations` row (`kind = "goal"`) and `durableConversationId`, references `parentSessionId` / `parentChatObjectId`, binds an `adapterKind` (`device`, `workflow`, or custom), and optionally binds a `targetId` (device target).
5. **Disambiguating user intent ("停一下" / "别打这关" / "先帮我看看" / "继续")**:
   - Pause Goal (`goal_pause`): halts future Goal steps and safely stops any active local action-policy loop without deleting the Goal.
   - Emergency stop (`goal_stop({ emergency: true })` or `device_policy({ action: "emergency_stop" })`): immediately releases all inputs and stops loops/watchers.
   - Steer (`goal_send({ mode: "steer" })`): redirects the Goal's next step/plan ("别打这关，改刷 1-7").
   - Follow-up (`goal_send({ mode: "follow_up" })`): queues context for after the current bounded step.
   - Chat-only reply: handled normally on the parent chat because the parent chat lock is never held by the Goal worker.
6. **Human takeover default**:
   - Safe by default: `human.intervened` immediately releases inputs, stops any active local action-policy loop, transitions the Goal to `paused` (with `checkpoint.reason = "human_intervened"`), and notifies the parent chat once. The Goal does **not** auto-resume until an authorized caller explicitly calls `goal_resume`.
7. **Crash / restart / disconnect / timeout recovery matrix**:

| Pre-crash State / Failure | Action In-Flight? | Recovery Outcome |
| --- | --- | --- |
| `pending` | No | Safe to schedule on boot |
| `waiting` (watcher / timer) | No | Survives restart; waits for watcher event or `nextRunAt` |
| `running` (observing / planning) | No mutating action | Safe to resume or pause (`checkpoint.sideEffectPending = false`) |
| `running` (mutating action in-flight) | Yes (`sideEffectPending = true`) | Transitions to `needs_attention` (`unknown_action_outcome`); **never** auto-replays |
| Target disconnect / VLA error | Active loop | Marks loop inactive, transitions Goal to `needs_attention` |
| Model timeout / transient tool error | Bounded retry <= `maxConsecutiveFailures` | Increments failure counter; exceeds cap -> `needs_attention` |
| Graceful server shutdown | Active model turn | Aborts in-flight model call via `AbortController`, preserves Goal intent as `paused` or `waiting` |

8. **Preventing unsafe replay of side-effecting actions**:
   - Before dispatching mutating device actions, the Goal persists a checkpoint with `sideEffectPending: true`, `actionId`, and `idempotencyKey`. If the process restarts before completion is recorded, recovery refuses auto-replay and requires explicit user confirmation (`needs_attention`).
9. **Budgets & per-device concurrency**:
   - Enforced centrally in `GoalService`: at most 1 active (`running`/`waiting`) Goal per `targetId` by default (configurable), plus wall-time, turn, action, idle, and failure ceilings.
10. **Role & permission matrix**:

| Caller | Create Goal | View / List | Steer / Pause / Resume / Stop Own | Control Others' Goal | Global Emergency Stop |
| --- | --- | --- | --- | --- | --- |
| WebUI Admin | Yes | All | Yes | Yes | Yes |
| Verified IM Admin (Private/Group) | Yes | Own + Group | Yes | Admin-gated | Yes |
| Non-Admin Private User | Non-elevated / policy-gated | Own only | Own only | No | No |
| Non-Admin Group Member | Policy-gated (device admin-only if `adminOnlyAct`) | Own non-sensitive only | Own only | **Denied** | **Denied** |
| System / Recovery Callback | N/A | Internal | Cannot escalate privileges | No | No |

11. **Group chat isolation**:
    - Subsequent messages from ordinary group members cannot steer, pause, resume, or stop an admin's Goal. Caller identity is verified on every control call against the Goal's frozen `ownerUserId` / `ownerPlatformId` and `ownerIsAdmin`.
12. **Notification throttling & visibility**:
    - Routine progress updates write to `goal_events` and the Goal's own session only.
    - Parent chat receives notifications only for high-signal transitions (`completed`, `failed`, `needs_attention`, `human_intervened`, `budget_exhausted`), using an idempotent `requestId = "goal-notify:<goalId>:<seq>"` with per-goal cooldown and anti-loop suppression (`origin = "goal-notification"` never triggers autonomous recursive Goal creation).
13. **WebUI visibility**:
    - Goals appear in a dedicated `/goals` view (accessible from the primary navigation rail alongside Tasks, clearly separated from Coding Workspace). Shows status, adapter, stage, budget meters, event timeline, recent MediaStore screenshots, and controls (`Pause`, `Resume`, `Stop`, `Human Takeover`, `Steer`).
14. **Compatibility strategy**:
    - New primary local policy tool: `device_policy` (`device-control.policy`).
    - Legacy alias: `device_autopilot` (`device-control.autopilot`) remains registered and routed to the exact same handler with a deprecation note.
    - Protocol accepts both `action_policy` / `action_policy.status` and legacy `autopilot` / `autopilot.status`, plus `policy` / `autopilot` capabilities.

## 3. State Machine & Lock Topology

```text
pending ──▶ running ──▶ waiting ──▶ running
               │           │
               ├──▶ paused ◀──┤
               │       │
               ├──▶ needs_attention ──▶ running (on resume/steer)
               │
               ├──▶ cancelling ──▶ cancelled
               ├──▶ completed
               └──▶ failed
```

Lock isolation invariant:
- Parent Chat Lock (`conversationLock[parentSessionId]`) is **never** acquired by Goal workers, Goal recovery ticks, or watcher callbacks.
- Each Goal owns its own serial execution mutex (`goalLock[goalId]`) and its own durable conversation (`goal.sessionId`).
- Parent chat notifications enqueue asynchronously via `SessionMessagingService` with idempotent request IDs.

## 4. Surface / Kind / API Consumers

All consumers synchronized for `kind = "goal"` and `surface = "goal"`:
- `packages/contracts/src/harness.ts`, `packages/contracts/src/api/internal.ts`, `packages/contracts/src/goals.ts`, `packages/contracts/src/api/goals.ts`, `packages/contracts/src/api/live-events.ts`
- `packages/core/src/harness/types.ts`, `packages/core/src/harness/tool-bridge.ts`, `packages/core/src/harness/index.ts`
- `packages/sdk/src/types.ts`, `packages/sdk/src/policy.ts`
- `packages/db/src/schema/conversations.ts`, `packages/db/src/schema/goals.ts`, `packages/db/drizzle/0030_*.sql`
- `apps/server/src/services/session-tool-policy.ts`, `apps/server/src/services/goals/*`, `apps/server/src/lifecycle/goal-coordinator.ts`, `apps/server/src/lifecycle/tool-extensions.ts`, `apps/server/src/rpc/goals.ts`, `apps/server/src/rpc/admin.ts`
- `plugins/device-control/src/policy-fence.ts`, `plugins/device-control/src/tools/*`, `plugins/device-control/src/ws-gateway*.ts`, `plugins/device-control/messages/*.json`
- `tools/device-node/src/autopilot-loop.ts`, `tools/device-node/src/drivers/ssh-runner.ts`
- `apps/web/src/routes/*`, `apps/web/messages/*.json`

## 5. Notebook memory

- `goal_start` and the `goals.create` RPC (`admin.goals.create`) accept an admin-only `notebook` slug (1–48 lowercase ASCII letters, digits, inner `-`). `notebookKey` is persisted on the Goal (`goals.notebook_key`, migration `0032_goal_notebook_key.sql`) and echoed by `goal_status`/`goal_start` results; otherwise `resolveGoalNotebookKey` derives it from adapter, target and origin chat.
- A Goal reads its parent chat's `conversation` memories and the frozen canonical owner's `user` memories for non-group origins; group-origin Goals read no `user` memories. Goal and parent `memoryEnabled`/`sharedMemoryEnabled` are intersected.
- The shared notebook is mounted at `/projects/goal-<key>/` (`project` scope, owner `goal-<key>`). Only admin-owned Goals get read/write access; non-admin Goals get no mount, and verified admins in private/WebUI chats get read-only mounts.
- Goal writes are chrooted to the Goal's own notebook through `mem_patch`; `memory.save`, `memory.update` and `memory.forget` are denied in Goal sessions. Notebook text is wrapped as `<untrusted-notebook-notes>`, and the per-step prompt tells the model to maintain `index.md`, `ui/`, `strategy/`, `pitfalls.md` and `log/<goalId>.md`.
- `goalNotebookNudgeToolCalls` is a runtime setting (default `30`, `0` disables, range `0..500`) that arms one ephemeral `<harness-guard kind="goal-notebook-nudge">` after that many completed non-memory tool calls without a confirmed notebook write. `GoalNotebookWriter` also appends an idempotent fallback entry to `log/<goalId>.md` on `completed`, `failed`, `cancelled` and `needs_attention`; Goal conversations are excluded from consolidation and extraction.
