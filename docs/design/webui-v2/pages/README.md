# Page specs

One file per page. Read [the spec README](../README.md), [foundations](../foundations.md) and the component files first; this file says who builds what, in which order, and what the backend still lacks.

| Page | File | Rule ids |
| --- | --- | --- |
| Shell, More, palette, log dock, login | [shell.md](shell.md) | `P-SH-` |
| Inbox | [inbox.md](inbox.md) | `P-IN-` |
| Chats: transcript, session panel | [chats.md](chats.md) | `P-CH-` |
| Workspace | [workspace.md](workspace.md) | `P-WS-` |
| Tasks, schedules, goals | [tasks.md](tasks.md) | `P-TK-` |
| Library: media, stickers, memories | [library.md](library.md) | `P-LB-` |
| Contacts | [contacts.md](contacts.md) | `P-CT-` |
| Settings: frame, models, providers | [settings-models.md](settings-models.md) | `P-SE-` |
| Settings: sessions, the policy field catalog | [settings-sessions.md](settings-sessions.md) | `P-SE-` |
| Settings: personas, prompts | [settings-personas.md](settings-personas.md) | `P-SE-` |
| Settings: tools | [settings-tools.md](settings-tools.md) | `P-SE-` |
| Settings: system | [settings-system.md](settings-system.md) | `P-SE-` |
| Settings: browser | [settings-browser.md](settings-browser.md) | `P-SE-` |
| Plugins, device control | [plugins.md](plugins.md) | `P-PL-` |

## Build split

One pull request per section, stacked. The shell lands first and is the base every section branches from; after it, sections can be written in parallel because no two own the same file.

| Order | Section | Needs below it |
| --- | --- | --- |
| 0 | shell | component layers |
| 1 | inbox | shell, inbox feed (GAP-01) |
| 2 | chats | shell |
| 3 | workspace | chats |
| 4 | tasks | chats |
| 5 | library | shell, media API |
| 6 | contacts | shell |
| 7 | settings | chats |
| 8 | plugins | shell |
| 9 | cleanup | all sections |

### Shared files

**PG-01** Copy: each section adds keys only to `apps/web/messages/<section>/{en,zh-cn}.json`. The shell layer sets `pathPattern` in `apps/web/project.inlang/settings.json` to the array of the root file and every section folder, and updates the copy rule in `AGENTS.md`. Keys are prefixed with the section (`inbox_title`). Sections never edit the two root files; cleanup prunes them.

**PG-02** Navigation: each section edits only `shell/destinations/<id>.tsx` ([P-SH-03](shell.md#frames)) and its own `palette/providers/` file.

**PG-03** Routes: the shell moves existing routes. A section that adds a new screen adds its own route file; `route-tree.gen.ts` is generated and untracked.

**PG-04** A missing shared component is a new file in `packages/ui` with its gallery entry; the barrel export line is the only shared edit. The gallery is `/dev/components` (`routes/dev/components.tsx` with one entry file per component group under `routes/dev/entries/`); the shell layer creates it if no component layer has.

**PG-05** `e2e/` specs belong to one section each. A section deletes no other section's assertions; a test that moves, moves in the higher layer.

### Ownership

Paths are under `apps/web/src` unless they start with another folder. `M/` is `routes/(messaging)/_modules/`, `Y/` is `routes/(system)/_modules/`, `S/` is `routes/_modules/shell/`.

| Section | Owns | E2E |
| --- | --- | --- |
| shell | `routes/__root.tsx`, `routes/more.tsx`, `routes/dev/components.tsx`, `S/{admin-shell,app-rail,more-menu,log-panel,pending-badge,shell-navigation}`, the frames and `destinations/`, `routes/_modules/palette/`, `routes/_modules/lib/format.ts`, `routes/_modules/hooks/`, `lib/{use-event-stream,use-log-stream,theme,locale,pinned-plugins}`, `Y/log-terminal.tsx`, moved route files | `layout.spec.ts`, `helpers.ts`, new `shell.spec.ts` |
| inbox | `routes/(inbox)/` (new) | new `inbox.spec.ts` |
| chats | `routes/(messaging)/` except the workspace files below, `S/{chat-sidebar,chat-tree}`, `routes/_modules/policy/`, `routes/_modules/ui/task-input-card.tsx`, `lib/{conversation-timeline,message-cache,message-pages,session-message-store,process-rounds,run-card-preference,live-baseline-store}`, `lib/tanstack-ai/` | `messaging.spec.ts`, `transcript.spec.ts`, `policy.spec.ts` |
| workspace | `routes/(workspace)/`, `M/{workspace-inspector,workspace-git-panel,message-composer,voice-composer-button}` (moved into `(workspace)`), `S/workspace-sidebar`, `lib/{workspace-status,workspace-shiki}` | new `workspace.spec.ts` |
| tasks | `routes/(tasks)/`, `routes/(goals)/`, `lib/agent-task-display.ts` | new `tasks.spec.ts` |
| library | `routes/(library)/` (new), `routes/(system)/memories.tsx`, `Y/{memories-page,memories-project-filter,memory-edit-modal,memory-rows}`, `S/memories-sidebar`, `plugins/sticker-meme/src/` UI files | new `library.spec.ts` |
| contacts | `routes/(directory)/`, `routes/_modules/directory/`, `S/{users-sidebar,groups-sidebar,requests-sidebar,request-meta}` | new `contacts.spec.ts` |
| settings | `routes/(system)/settings*.tsx`, `routes/login.tsx` ([spec](shell.md#login-login)), every file in `Y/` not listed for shell, library or plugins | `settings.spec.ts`, `sign-in.spec.ts` |
| plugins | `routes/(system)/plugins*.tsx`, `Y/{plugin-detail,plugin-detail-sections,plugin-list,plugin-route,plugin-groups,use-plugin-host-context}` and their tests, `S/{plugins-sidebar,plugin-icon,plugin-overlay-host}`, `plugins/` (folder under `apps/web/src`), UI files of every plugin except sticker-meme | `plugins.spec.ts` |
| cleanup | `routes/_modules/ui/{modal,confirm-dialog,form-action-bar,field-select,number-field}`, `S/primitives.tsx`, `Y/page-header.tsx`, root message files, `tools/ops/` drift ceilings, links to old URLs | all |

**PG-06** A section may change a file it does not own only by asking the owner's layer to expose what it needs. Until cleanup, old shared helpers stay as they are.

**PG-07** Copy tables list only new or changed strings. A key in backticks means: reuse that existing message verbatim, from whichever file holds it. A kept string that breaks a [copy rule](../README.md#copy) gets a replacement key in the section folder.

**PG-08** Components used across sections have one owner. Chats exports the transcript and the session panel ([list](chats.md#components-for-other-pages)), which workspace and tasks import. Chats also builds the policy controls of the [field catalog](settings-sessions.md#field-catalog), which settings reuses.

## Confirm and undo

[CONF-01 to CONF-05](../README.md#confirm-and-undo) decide; this table settles the dialogs that exist today.

| Today's confirmation | v2 | Inverse |
| --- | --- | --- |
| forget a memory (interim) | undo | `admin.memory.update({status:"active"})`. Needs a server test; until it passes the dialog stays ([P-LB-09](library.md#memories)) |
| clear a model role | undo | `admin.modelPolicies.set` with the previous values |
| reset a prompt to built-in | undo | `admin.prompts.update` with the previous override |
| set the global persona | undo | bind the previous persona, or `admin.personas.unbind({scope:"global"})` if none was set |
| stop a goal, emergency stop (interim) | confirm | none: a cancelled goal cannot restart |
| cancel a task, cancel a schedule (interim) | confirm | none |
| clear expired memories (interim) | confirm | none |
| pull and restart, upgrade, finalize (interim), restart, push | confirm | none: restarts the service or leaves the server |
| reset context, delete a session, delete a provider | confirm | none |
| answer a contact request | confirm | none: the answer reaches the platform |
| open a plugin's own interface | warning dialog stays | a trust decision, not an action to undo |

## Backend gaps

Contracts go in `packages/contracts` first. Priority: `P1` blocks a page, `P2` removes a stated omission a user will miss, `P3` is polish. No page waits for a `P2` or `P3`: each spec says what renders without it. Sketches are minimal shapes, not final names.

| Id | Procedure | Used by | Priority |
| --- | --- | --- | --- |
| GAP-01 | `admin.inbox.list` and the `inbox.changed` live event | inbox, rail badge | P1 |
| GAP-02 | `admin.tasks.supplyInput` gains `note?: string`, delivered to the waiting tool and audited. Neither the input waiter nor MCP elicitation can carry a note today, so it needs that path first | inbox | P3 |
| GAP-03 | `inputRequest` gains `media?: { mediaId: string; label: string }[]` for choices between images | inbox | P3 |
| GAP-04 | `admin.policies.reset({ conversationId })` → `{ ok }`: deactivates the conversation's active override revision (history kept) so it follows the global policy again. Policy reads expose `overridden: { conversationId, title }[]`. Implemented (no partial overrides: conversation revisions store full snapshots, and `overrideAll` writes an active revision on every conversation). | chats, settings sessions | P2 (done) |
| GAP-05 | `admin.personas.unbind({ scope, chatKind?, chatObjectId?, conversationId? })` → `{ ok }` (implemented for the real `persona_bindings` scopes: `global`, `chat-kind`, `chat-object`, `conversation`; no `user` scope column exists in storage) | chats, settings personas | P2 (done) |
| GAP-06 | `MessageSummary.reference?: { kind: "goal" \| "schedule" \| "task"; id; title }` | chats | P3 |
| GAP-07 | `admin.sessions.queue.list({ sessionId })` → `{ available, items: { id, text, createdAt, delivery }[] }`, `.cancel({ sessionId, id })` → `{ ok, status }`, `.promote({ sessionId, id })` → `{ ok, status }` (send now as steer), and a `queue.changed` live event (backed by `@tanstack/ai-harness` durable queue atomics for chat and `TanStackWorkspaceRunner` workspaces, and an atomic FIFO queue for turn-based provider workspaces where promote returns `unsupported`). Cancel and promote are restricted to local (`workspace`, `webui`) sessions and admin-sent messages; other targets return `unsupported`. Unloaded workspaces return `{ available: false, items: [] }`. Cancelled rows are deleted because `messages.delivery_status` has no `cancelled` state. | workspace | P2 (done) |
| GAP-08 | `admin.workspace.list` items gain `proposal?: { id, state, requiresRestart }`; admin-only `admin.workspace.proposals.submit({ sessionId })`, `.review({ proposalId, decision, note? })`, `.merge({ proposalId })` share a repository lock with `UpgradeService`, recover orphaned `deploying` proposals at startup, reuse `DomainCodingStore`, `measureTaskSnapshot`, `validatePathAllowlist`, and `isPathWithinAllowlist`, supersede older open proposals on submit, resolve approvals before transitioning, compute `requiresRestart` (true unless all files are `docs/**` or `*.md`), refuse dependency changes (`dependencies_changed`) and empty/invalid allowlists (`proposal_allowlist_invalid`), never push or restart, and refuse upgrade-owned proposals. | workspace | P2 (done) |
| GAP-09 | `admin.media.upload({ file, conversationId? })` → `{ mediaId, kind, mimeType, sizeBytes }` (oRPC `File`/multipart input, size cap `TSUKAIMA_MEDIA_UPLOAD_MAX_BYTES`, bytes sniffed and restricted to `safeMediaMime`, stored with `source: "webui"` and origin `"uploaded"`). `admin.sessions.send` validates every `mediaId` through `MediaService` before persisting or dispatching, passes `parts` to channels, chat sessions, and workspace sessions (images inline when the model supports images; other kinds and text-only models receive text references, including queued and restarted runs). | workspace composer, library | P2 (done) |
| GAP-10 | workspace detail gains `checks?: { name, state, passed?, total?, finishedAt }[]` | workspace | P3 |
| GAP-11 | task summaries gain `requestedBy?: { userId, name }` and `scheduleId?: string` | tasks | P3 |
| GAP-12 | recurrence gains a monthly rule (`{ type: "monthly", day, time }`) and a cron expression | tasks | P3 |
| GAP-13 | `admin.tasks.list` and `admin.goals.list` gain `cursor` → `nextCursor` | tasks | P3 |
| GAP-14 | `admin.media.facets` gains `bytesByKind` and `expiringSoon: { count, before }` | library | P3 |
| GAP-15 | media detail gains `durationMs?`; `admin.media.regenerate({ mediaId, prompt?, asReference? })` → `{ taskId }` | library | P3 |
| GAP-16 | `admin.users.update({ userId, trustLevel?, preferredName?, notes? })` → `UserDetail` (existing columns only; `trustLevel` validated against `normal \| trusted \| restricted \| blocked` and audited with old/new value; platform `displayName` stays read-only). Stored only: enforcing trust levels in message gating is separate work that needs its own ADR | contacts | P2 (done) |
| GAP-17 | per model role: count of sessions with their own model, and average time to first token | settings models | P3 |
| GAP-18 | `admin.personas.delete({ personaId })`, `admin.personas.preview({ persona, text })` → `{ reply }` | settings personas | P3 |
| GAP-19 | upgrade gains `autoApplyWhenIdle`, `estimatedSeconds` and the last database snapshot | settings system | P3 |
| GAP-20 | replies in local (`webui`) sessions are stored as one message with their Markdown, without IM pacing (line splitting and stripping); external channels keep it. Server behaviour, no contract change | chats | P2 |
| GAP-21 | `admin.workspace.proposals.submit` commits the worktree's pending changes (allowlisted paths, configured git identity) before recording the proposal, and the `node_modules` link is excluded from git status. Without it no proposal can be submitted | workspace | P1 |
| GAP-22 | `admin.workspace.git` reports files and diffs against the task's base, and gains `proposalId?` to return exactly a proposal's base to source revision | workspace | P1 |
| GAP-23 | `admin.upgrade.check` also returns the incoming commits (short hash, subject), for 看看改了什么 | settings, system | P2 |
| GAP-24 | `admin.aiProviders.discoverModels` and `upsert` refuse to use a stored key with a kind or base URL other than the saved one; discovery errors carry the provider's status instead of a generic 500 | settings, models | P1 |
| GAP-25 | the plugin manifest and `pluginRowSchema` carry localized `displayName`, `description` and metric labels, and `category` (`channel`, `ability`, `media`), so third-party plugins get names, a description line and a group | plugins | P2 |
| GAP-26 | `admin.workspace.proposals.submit` accepts a moved base: after committing the pending changes it merges the live head into the worktree branch and records the proposal against that head, superseding an older one; a conflict is refused, names the files, and leaves a way to have Tsukaima resolve it. Without it, one merge strands every other open workspace | workspace | P1 |
| GAP-27 | an MCP server setting that asks before running a tool that writes or deletes (the board's 会写入或删除的工具 → 先问我). Today `defaultSideEffect` only classifies the call; an open tool runs without asking | plugins, mcp | P2 |

### GAP-01 inbox feed

A read model over existing tables and in-memory waiters. It decides nothing and writes nothing; answering keeps using the existing procedures.

```ts
// packages/contracts/src/inbox.ts
admin.inbox.list: {
	input: { handledSince?: string }; // ISO; the browser sends its local midnight
	output: {
		items: InboxItem[]; // only items the operator can act on now (P-IN-01)
		handled: InboxHandled[]; // newest first, at most 50, at most 7 days back
		failedSources: InboxSource[]; // a source that threw; the others still return
	};
}

type InboxSource = "task" | "voice" | "goal" | "request" | "memory" | "upgrade";
interface InboxContext { sessionId: string | null; sessionTitle: string | null; chatTitle: string | null; surface: "chat" | "workspace" | "goal" | "maintenance" | null }
type InboxItem = {
	id: string; // "<source>:<source id>", stable across calls
	kind: "approval" | "request" | "review";
	blocking: boolean; // a run is waiting
	since: string; // ISO
	expiresAt: string | null;
	context: InboxContext;
} & (
	| { source: "task"; taskId: string; toolName: string; inputRequest: AgentTaskInputRequest; argsSummary: Record<string, unknown>; sideEffect: AgentTaskSideEffect; ownerSessionId: string; originRunId: string | null; resumable: boolean }
	| { source: "voice"; approvalId: string; realtimeSessionId: string; call: RealtimeToolCall }
	| { source: "goal"; goal: GoalRecord }
	| { source: "request"; request: RequestRow; channelConnected: boolean }
	| { source: "memory"; memories: MemoryRow[]; total: number } // memories capped at 100
	| { source: "upgrade"; upgrade: UpgradeRecord }
);
interface InboxHandled {
	id: string;
	source: InboxSource;
	outcome: "allowed" | "denied" | "answered" | "approved" | "rejected";
	subject: string; // tool or requester name; no message content
	context: InboxContext;
	handledAt: string;
}
```

| Rule | Detail |
| --- | --- |
| auth | admin session; read only, not audited |
| sources | open: the six of [P-IN-01](inbox.md#what-is-in-the-feed). Handled: contact requests by `resolvedAt`, task answers from the `agent_task.input_supplied` audit records; more sources may be added |
| `resumable` | false when no live input waiter exists (after a restart) |
| event | `{ type: "inbox.changed", timestamp }` whenever any source gains or loses an item |
| tests | one item per source, disappearance after each answer, a failing source, restart (`resumable`) |

Also verify for the inbox: `memory.update({status:"pending"})` after approve or reject restores only that memory (undo in [inbox.md](inbox.md#memory)).
