# ADR 0011: Goal Execution Surface & Autonomous Operation Layering

- Status: Accepted
- Date: 2026-12-15
- Related: [ADR 0009](0009-chat-workspace-separation.md), [ADR 0010](0010-tanstack-ai-harness.md), [Goal Execution Surface Spec](../specs/goal-execution-surface.md)

## Context

Long-running real-world operations (playing tactical/real-time games, waiting for remote installations or builds, coordinating multi-app desktop workflows) exposed four structural defects in Tsukaima:

1. Synchronous device tools (`device_act`, `device_exec`, `device_observe`) hold the parent chat's conversation lock, blocking ordinary chat while long operations run.
2. Routing game or desktop tasks into Coding Workspace (`workspaceKind`) causes role mismatch (worktrees, proposals, repo tools) and violates `policy-fence.ts` isolation.
3. `PluginTaskService` tasks bound to a `conversationId` still acquire `withConversationLock`, and `device_exec({ background: true })` only returns a raw PID while discarding output.
4. Naming the local high-frequency VLA loop "Autopilot" / "自动驾驶" conflates a short-lived edge control loop with a full autonomous agent and produces misleading Chinese UI copy.

## Decision

1. **Introduce `Goal` as a third peer execution surface (`tsukaima/goal`, `chatKind = "goal"`)** alongside `Chat` (`tsukaima/chat`) and `Coding Workspace` (`tsukaima/workspace`), backed by dedicated `goals` and `goal_events` tables rather than `coding_tasks` or `workspace_sessions`.
2. **Enforce strict lock and tool isolation**:
   - `goal_start` validates caller authorization, persists the Goal and its dedicated session, schedules the independent Goal worker, and returns immediately (`{ goalId, sessionId, status }`).
   - Goal workers never acquire the parent chat lock. Parent chat notifications use idempotent request IDs and fire only for high-signal state transitions.
   - `computeOmittedSessionTools` excludes all coding, repo, proposal, deployment, and admin-ops tools from `goal` sessions, while preserving coding-workspace exclusion of `device_*` tools.
   - Caller identity and admin status are frozen at Goal creation; system callbacks and non-admin group members cannot escalate privileges or steer another user's Goal.
3. **Keep Goal domain-agnostic via `GoalAdapter`**:
   - The `device` adapter is the first concrete adapter, integrating device observation, micro-macros, watchers, tracked remote exec jobs, and local action-policy loops.
   - Non-device adapters (e.g., `workflow` / generic long-running jobs) implement the same `GoalAdapter` contract.
4. **Harden and rebrand the local action-policy loop**:
   - Add per-run `executionId`, `AbortController`, request timeouts, and race-safe teardown to `EdgeAutopilotEngine` (exported as `LocalActionPolicyEngine` with legacy alias).
   - Introduce `device_policy` as the primary model tool and `action_policy` / `action_policy.status` protocol messages while maintaining full backward compatibility for `device_autopilot` / `autopilot` / `autopilot.status`.
   - Replace misleading "自动驾驶" / "Devices & Autopilot" UI copy with "自主操作" / "局部自主操作" / "Autonomous operation" / "Action-policy loop".

## Consequences

- Parent chats remain responsive while multi-minute or multi-hour Goals execute, pause, wait on watchers, or yield to human takeover.
- Coding Workspaces remain strictly repository-scoped; Goal sessions remain strictly operational and budget-bounded.
- Crash recovery is fail-safe: unknown-outcome mutating actions transition to `needs_attention` instead of replaying blindly.
- Existing `device-node` clients and prompts referencing `device_autopilot` continue working during the deprecation window.
