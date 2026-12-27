# Page specs

One file per page. Read [the spec README](../README.md), [foundations](../foundations.md) and the component files first; this file says who builds what, in which order, and what the backend still lacks.

| Page | File | Rule ids |
| --- | --- | --- |
| Shell, More, palette, log dock, login | [shell.md](shell.md) | `P-SH-` |
| Inbox | [inbox.md](inbox.md) | `P-IN-` |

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

**PG-04** A missing shared component is a new file in `packages/ui` with its gallery entry; the barrel export line is the only shared edit.

**PG-05** `e2e/` specs belong to one section each. A section deletes no other section's assertions; a test that moves, moves in the higher layer.

### Ownership

Paths are under `apps/web/src` unless they start with another folder. `M/` is `routes/(messaging)/_modules/`, `Y/` is `routes/(system)/_modules/`, `S/` is `routes/_modules/shell/`.

| Section | Owns | E2E |
| --- | --- | --- |
| shell | `routes/__root.tsx`, `routes/more.tsx`, `S/{admin-shell,app-rail,more-menu,log-panel,pending-badge,shell-navigation}`, the frames and `destinations/`, `routes/_modules/palette/`, `routes/_modules/lib/format.ts`, `routes/_modules/hooks/`, `lib/{use-event-stream,use-log-stream,theme,locale,pinned-plugins}`, `Y/log-terminal.tsx`, moved route files | `layout.spec.ts`, `helpers.ts`, new `shell.spec.ts` |
| inbox | `routes/(inbox)/` (new) | new `inbox.spec.ts` |
| chats | `routes/(messaging)/` except the workspace files below, `S/{chat-sidebar,chat-tree}`, `routes/_modules/policy/`, `routes/_modules/ui/task-input-card.tsx`, `lib/{conversation-timeline,message-cache,message-pages,session-message-store,process-rounds,run-card-preference,live-baseline-store}`, `lib/tanstack-ai/` | `messaging.spec.ts`, `transcript.spec.ts`, `policy.spec.ts` |
| workspace | `routes/(workspace)/`, `M/{workspace-inspector,workspace-git-panel,message-composer,voice-composer-button}` (moved into `(workspace)`), `S/workspace-sidebar`, `lib/{workspace-status,workspace-shiki}` | new `workspace.spec.ts` |
| tasks | `routes/(tasks)/`, `routes/(goals)/`, `lib/agent-task-display.ts` | new `tasks.spec.ts` |
| library | `routes/(library)/` (new), `routes/(system)/memories.tsx`, `Y/{memories-page,memories-project-filter,memory-edit-modal,memory-rows}`, `S/memories-sidebar`, `plugins/sticker-meme/src/` UI files | new `library.spec.ts` |
| contacts | `routes/(directory)/`, `routes/_modules/directory/`, `S/{users-sidebar,groups-sidebar,requests-sidebar,request-meta}` | new `contacts.spec.ts` |
| settings | `routes/(system)/settings*.tsx`, `routes/login.tsx`, every file in `Y/` not listed for shell, library or plugins | `settings.spec.ts`, `sign-in.spec.ts` |
| plugins | `routes/(system)/plugins*.tsx`, `Y/{plugin-detail,plugin-detail-sections,plugin-list,plugin-route,plugin-groups,use-plugin-host-context}` and their tests, `S/{plugins-sidebar,plugin-icon,plugin-overlay-host}`, `plugins/` (folder under `apps/web/src`), UI files of every plugin except sticker-meme | `plugins.spec.ts` |
| cleanup | `routes/_modules/ui/{modal,confirm-dialog,form-action-bar,field-select,number-field}`, `S/primitives.tsx`, `Y/page-header.tsx`, root message files, `tools/ops/` drift ceilings, links to old URLs | all |

**PG-06** A section may change a file it does not own only by asking the owner's layer to expose what it needs. Until cleanup, old shared helpers stay as they are.

## Backend gaps

Contracts go in `packages/contracts` first. Priority: `P1` blocks a page, `P2` removes a stated omission, `P3` is polish.

| Id | Procedure | Used by | Priority |
| --- | --- | --- | --- |
| GAP-01 | `admin.inbox.list` and the `inbox.changed` live event | inbox, rail badge | P1 |
| GAP-02 | `admin.tasks.supplyInput` gains `note?: string`, delivered to the waiting tool and audited | inbox | P3 |
| GAP-03 | `inputRequest` gains `media?: { mediaId: string; label: string }[]` for choices between images | inbox | P3 |

### GAP-01 inbox feed

A read model over existing tables and in-memory waiters. It decides nothing and writes nothing; answering keeps using the existing procedures.

```ts
// packages/contracts/src/inbox.ts
admin.inbox.list: {
	input: { handledSince?: string }; // ISO; the browser sends its local midnight
	output: {
		items: InboxItem[]; // only items the operator can act on now (P-IN-01)
		handled: InboxHandled[]; // newest first, at most 50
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
