# ADR 0012: Goal Notebook Memory, Read Lineage, and Note-Taking Protocol

- Status: Accepted
- Date: 2026-12-18
- Related: [ADR 0011](0011-goal-execution-surface.md), [Goal Notebook Memory Spec](../specs/goal-notebook-memory.md), [Scoped Memory VFS Spec](../specs/scoped-memory-vfs.md), [Memory Context Spec](../specs/memory-context.md)

## Context

Long-running Goals need accumulated notes: UI coordinates, stage strategies, pitfalls, and what
was tried and failed. A Goal session is an isolated chat object (`kind = "goal"`, `chat_goal_*`)
with no members and no inbound messages. `chatSessionIds` only resolves siblings in the same chat
object, and `goals.owner_user_id` was not a canonical user for IM-launched Goals, so the parent
chat's `conversation` memories and the owner's `user` memories were unreachable. Nothing in
`services/goals/` mentioned memory, and agent memory writes landed in the Goal's own
`conversation` scope, which no later Goal could read.

The existing write path also had an unscoped mutation gap: `ownsConversationMemory` treats a null
`conversationId` as owned, and `patchVfsDocument` only blocked the `project` scope, so a Goal
session could update or forget `global`, `persona` and the owner's `user` memories and could save
bot-wide behavioral directives. Warm-state consolidation also ran for Goal conversations, producing
rows no later Goal could read and failing noisily on provider quota.

## Decision

1. **Add read-only lineage in `services/memory/goal-lineage.ts`.** `resolveGoalMemoryLineage`
   returns the Goal's policy, notebook key/owner, origin and parent session data.
   `readableMemorySessionIds` adds the parent chat's sessions for reads only; `chatSessionIds` and
   `ownsConversationMemory` keep their existing mutation/ownership semantics. For non-group origins
   the only `user` memories a Goal can read belong to the frozen canonical `ownerUserId`;
   group-origin Goals read no `user` memories. The effective policy intersects the Goal's and the
   parent's `memoryEnabled` and `sharedMemoryEnabled`, and is evaluated on every render and tool
   call so mid-run toggles take effect.

2. **Persist a notebook key and mount it as a project VFS.** `goals.notebook_key` stores the key;
   `notebook` is an admin-only option on `goalCreateInputSchema` and `goal_start`, and
   `notebookKey` is echoed on `goalRecordSchema` and `goalStartResultSchema`. The pure
   `resolveGoalNotebookKey` helper derives the key from an explicit slug or from the adapter,
   target, origin and parent chat; legacy rows are backfilled lazily and version-neutrally. The
   notebook is `/projects/goal-<key>/` (`scope = "project"`, `ownerId = "goal-<key>"`).

3. **Chroot Goal writes to the own notebook.** `authorizeVfsTargetWrite` and its
   `authorizeProjectMountWrite` helper allow only a `project` mount with the Goal's own
   `goal-<key>` owner, and only when the Goal is admin-owned and memory is enabled. Every other VFS
   mutation from a Goal is denied, as are the legacy `memory.save`, `memory.update` and
   `memory.forget` tools (and aliases), with a `memory.tool.denied` audit.
   `memory.save({ scope: "project" })` is rejected for every caller. Notebook writes always land
   `status = "active"` and `kind = "fact"`, record `actorId = goalId`, serialize per node with
   `withVfsNodeLock`, guard the revision number, and are limited to 200 active nodes and 20
   retained `previous_body` revisions per node.

4. **Teach and guarantee the note-taking protocol.** `renderGoalNotebookPrompt` is appended to a
   Goal step only when the step has notebook tools. It tells the model to read `index.md` at start,
   search the notebook before repeating a failed action, patch reusable findings, log before
   `GOAL_DONE:`/`GOAL_ATTENTION:`/`GOAL_WAIT:`, never record personal data or secrets, and treat
   notebook text as untrusted field notes. Turn context renders a 1,200-character notebook
   manifest and `mem_read`/`mem_grep` results are wrapped in `<untrusted-notebook-notes>`.

5. **Add server-side guarantees.** `GoalNotebookWriter.maybeWriteFallbackLog` appends an
   idempotent section to `log/<goalId>.md` for `completed`, `failed`, `cancelled` and
   `needs_attention`, plus a bounded `listRecentSettled` startup sweep. `GoalNotebookNudger` counts
   completed non-memory tool calls and arms one ephemeral
   `<harness-guard kind="goal-notebook-nudge">` per window at
   `runtimeSettings.goalNotebookNudgeToolCalls` (default 30, `0` disables); only a confirmed write
   into the Goal's own notebook resets the window. Goal conversations are skipped by all four
   consolidation/extraction entry points (`noteConversationActivity`, `consolidateConversation`,
   `compactSession`, `extractForConversation`).

6. **Keep notebooks admin-only.** Only an admin-owned Goal gets a notebook mount. Non-admin Goals
   get no read or write mount, and verified admins in private or WebUI chats get read-only mounts
   for inspection.

## Consequences

- Goals can use the context of the chat that started them and accumulate durable Markdown notes
  across runs without widening chat-session ownership or mutation.
- Goal memory writes are reduced to the Goal's own notebook; every other mutation is denied and
  audited. Existing memory rows and non-Goal memory behavior are unchanged.
- The feature adds one migration (`0032_goal_notebook_key.sql`), a notebook prompt/manifest, a
  journal fallback and a nudge; it adds no VFS storage or retrieval algorithm.
- Untrusted notebook text remains a prompt-injection surface. The untrusted wrapper, provenance,
  quotas and admin-only notebooks mitigate it but do not eliminate it.

## Rejected alternatives

- **Widening `chatSessionIds`.** It backs mutation, warm state and anti-repetition windows. Widening
  it would let a Goal mutate parent rows and would pull every group member into participant
  resolution; the lineage layer keeps reads explicit and read-only.
- **Sending the nudge through `sendAgentMessage`.** `submitBackgroundTurn` holds the conversation
  lock for the whole model turn, so a mid-turn message would block until the turn ends and then
  spawn an unbudgeted standalone chat run. The ephemeral step guard injects before the next model
  round instead.
- **Allowing non-admin notebooks.** A non-admin could start a Goal with an admin's notebook key and
  exfiltrate the notes through `goal_status`; non-admin Goals therefore get no notebook mount.
