# Page: workspace

`/workspace`, `/workspace/$sessionId`: coding sessions with a run ledger, a composer and a change review. Boards: `Workspace`, `WorkspaceDiff`, `MWorkspace`. Rule ids `P-WS-`. Reuses `Transcript`, `SessionPanel` and `SessionActions` from [chats](chats.md#components-for-other-pages).

Keys in backticks are existing messages (PG-07).

## Layout

| Region | Wide | Medium | Compact |
| --- | --- | --- | --- |
| Sidebar | 288 | 288 | list screen |
| Main | header 56, transcript max 808, composer max 808 | same | header 60, tabs, content, composer |
| Right panel 工作区面板 | docked 344 | drawer | bottom sheet |
| Change review (`?view=changes`) | file list 272 + diff, panel closed | file list 240 | file list screen, then diff screen |

## Sidebar

`SidebarHeader` 工作区 with a new IconButton, search (`search_workspaces`), then groups with `SectionLabel`.

| Group (zh / en) | `taskStatus` |
| --- | --- |
| 进行中 / Active | `pending`, `approved`, `in_progress`, `awaiting_approval`, `deploying`, none |
| 已结束 / Finished | `completed`, `failed`, `cancelled` |

**P-WS-01** Rows: StatusIcon from ST-12 (none for no status), title, `updatedAt`, one preview line from `latestMessage`, else `workspaces_empty_preview`; `awaiting_approval` shows 等你确认 / Waiting for you. Sandbox and maintenance rows add a `Tag` (`workspace_sandbox_badge`, `workspace_maintenance_badge`). Source `admin.workspace.list`, refreshed by `workspace.status`. Search matches title, goal, task id and tags.

**P-WS-02** A Disclosure at the end, 显示已归档 / Show archived, refetches with `includeArchived` and lists archived sessions with a restore action.

**P-WS-03** `admin.workspace.list` items include `proposal?: { id, state }` for the newest coding proposal ([GAP-08](README.md#backend-gaps)). The board's "测试 12/14" check subline remains omitted: the list carries no check results ([GAP-10](README.md#backend-gaps)).

New session: `admin.workspace.create({})`, one click, then navigate (`toast_workspace_created`, `toast_workspace_create_failed`).

## Header

| Part | Source |
| --- | --- |
| title | `admin.workspace.get` → `workspace.title` |
| meta | `git-branch` 基于 {baseRef} / Based on {baseRef}; "改了 {count} 个文件" / "{count} files changed" from `admin.workspace.git`; 来自对话「{title}」 / From “{title}” linking `parentSessionId`; kind `Tag`; StatusBadge of `taskStatus` |
| actions | in priority order: 停止 (only while running, P-WS-20); 提交审核 / Submit for review (`primary`, P-WS-19); panel toggle (P-SH-04) |
| overflow actions | `overflow: true`, in this order: `rename`, `workspace_tags` (dialog), `voice_call_open`, `archive` or `restore`, delete (`destructive`), 记录密度 简洁, 标准, 详细 (`pressed` marks the current one) |

**P-WS-19** 提交审核 calls `admin.workspace.proposals.submit({ sessionId })`. It is listed for a `coding` workspace with a started task, not running, with changes against the task's base, whose newest proposal is not `pending_approval`, `approved` or `deploying`, nor `deployed` with nothing changed since. It runs at once with `loading`. The agent never commits, so submit commits the pending worktree changes itself (path allowlist, configured git identity) and then records the proposal ([GAP-21](README.md#backend-gaps)); an uncommitted worktree is not a refusal, and files the server put there (the `node_modules` link) are never a change. The server requires a clean live checkout; a refusal changes nothing and its error toast says in the page's language what to do, never the server's English or a bare reason code. A repository that has moved on since the workspace started is not by itself a refusal ([GAP-26](README.md#backend-gaps)). A successful submit shows the proposal under 关联.

Admin-session procedures `admin.workspace.proposals.{submit,review,merge}` are available for governed coding proposals ([GAP-08](README.md#backend-gaps)); merge requires an approved proposal and a clean, unmoved base and never pushes or restarts. A proposal whose base has moved can be submitted again, whatever its status ([GAP-26](README.md#backend-gaps)). Sandbox and maintenance workspaces show no repository meta and no 改动.

**P-WS-20** 停止 (header, and on compact) calls `admin.sessions.abort` for whatever run the session has, including one this tab did not start (after a reload, a queued follow-up, another tab). It toasts `command_abort_done`, `command_abort_done_cancelled` or `command_abort_failed`; it never only stops the local stream.

**P-WS-22** On compact the header meta is one line: the changed file count and the status; base ref, source chat and kind tag are left out. Wherever a base ref is a commit hash it shows 7 characters. The count has a singular in English.

## Transcript and ledger

**P-WS-04** `Transcript` with `markdown` and `onRequestMode`. The newest run's ledger is open, older ones collapsed; the density switch sits on the open ledger's summary line "第 {n} 步，共用时 {duration}" / "Step {n}, {duration} total".

**P-WS-05** A step whose output is a unified diff renders with diff highlighting and a `+a −d` header; other output is a `CodeBlock`. Step titles are the tool name and its first argument, as recorded.

## Composer

Only for a session that is not archived. A card with `border-border-strong`, radius 10: `Textarea autoGrow` (1 to 8 lines), then a tool row.

| Control | zh-CN / en | Behaviour |
| --- | --- | --- |
| reference `at-sign` | 引用会话 / Reference a session | Popover with search over `admin.sessions.search`, up to 10, chips above the field |
| voice `mic` | `composer_voice_*` | today's record, transcribe, send |
| placeholder idle | `composer_placeholder` | |
| placeholder running | Tsukaima 正在工作，你的消息会先排队 / Tsukaima is working; your message will queue | |
| send idle | 发送 / Send | `admin.sessions.send` mode `follow-up` |
| send running | 排队发送 / Queue | `Enter`; mode `follow-up` |
| steer | `Ctrl Enter` 插话 / Steer | mode `steer`, shown as `Kbd` and TextLink while running |
| send menu | 打断并发送 / Interrupt and send | chevron beside send; mode `interrupt` |

**P-WS-06** Keys follow KB-04, KB-05, KB-11. The stored per-session delivery mode is dropped: the key or menu states the mode each time (today's default, steer, is `Ctrl Enter`). On compact a chip 先排队，跑完再看 opens the three modes with their `delivery_mode_*_hint` lines.

**P-WS-07** The draft stays in `tsukaima.webui.draft.<sessionId>` and is cleared only on success; a request error, `failed` or `uncertain` keeps the text, references and attachments, toasts, and leaves the transcript on screen. Success removes only what was sent: anything typed or attached while sending stays. Above 7 500 characters a counter "{count} / 8000" shows; over 8000 disables send.

**P-WS-21** A delivery mode applies to one message. 插话 or 打断 chosen from the ledger, the menu or the compact chip resets to queue after that send and when the run ends, and the send button's label (and accessible name) always names the mode it will send.

**P-WS-08** The attach button uploads through `admin.media.upload({ file, conversationId })` ([GAP-09](README.md#backend-gaps)); `admin.sessions.send` validates every `mediaId` through `MediaService` before persisting or dispatching and carries `parts` through workspace dispatch and runner (including queued and restarted runs; unsupported kinds stay explicit text references). Queued messages are listed, cancelled, and promoted to steer through `admin.sessions.queue.{list,cancel,promote}` with live updates from `queue.changed` ([GAP-07](README.md#backend-gaps)); edit-in-place is omitted. Cancelled messages are removed from the transcript because `messages.delivery_status` has no `cancelled` state.

## Panel

Tabs 进度, 改动 {n}, 行为, 关联 (Progress, Changes, Behaviour, Related).

| Tab | Content | Source |
| --- | --- | --- |
| 进度 | 待办 with "{done} / {total}", StatusIcon per todo | `workspace.todos` |
| 进度 | 改动: up to eight file paths with 新增, 修改, 删除, 未跟踪 (Added, Modified, Deleted, Untracked); a row opens the review | `admin.workspace.git` |
| 进度 | `KeyValue` 模型, 上下文 {percent}% with 上下文明细 disclosure, 开始于 | `admin.policies.get`, `admin.sessions.contextStats`, `createdAt` |
| 进度 | 会话操作 (`SessionActions`) | |
| 改动 | the full file list | `admin.workspace.git` |
| 行为 | the chats behaviour tab, without 什么时候说话 and 回复节奏; model and thinking first | [chats](chats.md#行为-behaviour) |
| 关联 | 任务目标 (`goal`, else `workspace_goal_missing`), 标签, 引用会话 (`references`), 提案 (`proposals`: title, status, "{count} 个文件", 需要重启 / Needs restart), then the chats related sections | `admin.workspace.get` |

The board's 检查 block (type check, tests, lint) is omitted (GAP-10). Line counts per file are omitted from lists: the status call returns none.

**P-WS-09** Tags: a Field with comma-separated values, saved through `admin.workspace.update({tags})`, undo restores the previous list.

## Change review

`?view=changes&file=<path>`; `Esc` or a back button returns to the transcript.

| Region | Content |
| --- | --- |
| file list | name, directory below in `muted-foreground`, status word, comment count; selected `bg-accent-soft` |
| diff header 48 | path in `font-mono`, `+a −d` from the loaded diff, SegmentedControl 改动 / 全文 (`workspace_git_diff`, `workspace_git_code`), SegmentedControl 合并 / 并排 (Unified / Split, wide only), 标为已读 / Mark as read |
| diff | from the first hunk (no `diff --git`, `index`, `---` or `+++` lines; the path is in the header), line numbers, added `success-soft`, removed `destructive-soft`, `+` and `−` marks, syntax highlighting. Rows stay dense on touch too: the comment button sits over the gutter and does not set the row height |
| footer | "{count} 条意见会一起发给 Tsukaima" / "{count} comments will be sent to Tsukaima", 要求修改 / Request changes |

**P-WS-10** Data: `admin.workspace.git({sessionId, path})`, refreshed every 5 s without moving the scroll. Files, diffs and counts are against the task's base and include committed and uncommitted work. While a proposal is `pending_approval` or `approved`, the review asks for that proposal (`proposalId`) and shows exactly its base to source revision, so what is approved is what is on screen ([GAP-22](README.md#backend-gaps)). `Esc` closes the top layer only: a dialog or menu first, the review when nothing is over it. Untracked files show full text only. `truncated`: `workspace_git_truncated`; no source: `workspace_git_code_unavailable`; no worktree: `workspace_git_unavailable`; clean: `workspace_git_clean`.

**P-WS-11** A comment is started on a line (hover or keyboard focus shows `message-square-plus`; on touch a tap selects the line, which is marked `accent-soft` and shows the button at 44 px), written in a Textarea, and kept in the browser per session until sent. Its card offers 让 Tsukaima 改 / Ask Tsukaima to change (sends that one) and 删除 / Delete. 要求修改 sends all as one `admin.sessions.send` follow-up: one block per comment with path, line number, the line and the text. Sent comments leave the list only after a confirmed delivery; a request error, `failed` or `uncertain` keeps them and shows no success toast.

**P-WS-12** 标为已读 is browser state per file and content; it dims the row and clears when the file changes. `admin.workspace.proposals.{review,merge}` provides the backend for approval and local merge ([GAP-08](README.md#backend-gaps)); 标为已解决 remains omitted (a comment is deleted, not resolved).

## States

| Situation | Behaviour |
| --- | --- |
| first-run empty | sidebar EmptyState `workspaces_empty_title`, `workspaces_empty`, new button; main `workspace_welcome_title`, `workspace_welcome_description` |
| filtered empty | `workspaces_no_results`, 清除搜索 |
| loading | list, transcript and diff `Skeleton` |
| partial failure | workspace detail failed: header falls back to the session title, panel 进度 shows ErrorState, transcript and composer work; git failed: ErrorState in 改动 only |
| disconnected | shell banner; send and stop disabled; draft kept |
| leaving unsaved | 行为 draft guarded; composer drafts and comments persist without asking |
| irreversible | delete, reset, schedule cancel: ConfirmDialog |
| reversible | archive, rename, tags, pause: undo |
| saving, saved | send shows loading; 行为 per SaveBar |

No todos: `workspace_todo_empty`. No references: `workspace_references_empty`. Long paths ellipsize at the start in lists; diff lines scroll sideways inside the diff.

## Where today's features go

| Today | v2 |
| --- | --- |
| sidebar new, search | same |
| strip: task status, repo root, proposal count, task id, tags | header badge; repository path and task id move to 关联 (`workspace_repo`, `workspace_task`); proposals and tags to 关联 |
| tab context | 进度 (上下文明细), title, goal, kind and tags to header and 关联 |
| tab model | 行为 |
| tab todos | 进度 |
| tab sessions (references) | 关联 |
| tab git | 改动 and change review |
| tab data | dropped: it lists fixed table names and never any data |
| tab schedules | 关联 |
| composer: reference, voice, delivery mode | composer |
| run card steer and interrupt | running ledger 插话, 打断 |

## Acceptance

| Id | Check |
| --- | --- |
| P-WS-13 | While running, `Enter` queues, `Ctrl Enter` steers, the menu interrupts, and each reaches `admin.sessions.send` with that mode. |
| P-WS-14 | A reload keeps the unsent draft and unsent comments. |
| P-WS-15 | Two comments sent with 要求修改 arrive as one message naming both files and lines. |
| P-WS-16 | 批准并合并 is shown only for a proposal in `pending_approval` or `approved`, opens a CONF-01 confirm dialog naming the target branch (a branch name, never `HEAD`), the changed file count and the files, shows a restart notice when `requiresRestart` is true, is disabled with the reason while the workspace runs, and surfaces any refusal `reasonCode` inside the dialog. After a failure the proposal is read again and a retry continues from its state (an approved one is only merged). |
| P-WS-17 | Sandbox and maintenance workspaces show no 改动 tab and no repository meta. |
| P-WS-18 | At 390 px a long diff scrolls inside its box and the composer stays above the tab bar. |
