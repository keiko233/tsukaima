# Page: inbox

Everything that waits on the operator. Boards: `Inbox`, `MInbox`, `States`. Routes `/inbox`, `/inbox/$itemId`; search `kind=approval|request`. Rule ids `P-IN-`.

Needs the feed procedure [GAP-01](README.md#backend-gaps) below it in the stack.

## What is in the feed

**P-IN-01** An item exists only while the operator can clear it. One source each:

| `source` | Exists while | `kind` | Group | Board example |
| --- | --- | --- | --- | --- |
| `task` | agent task `waiting_input` | `approval` when `inputRequest.kind` is `approval`, else `request` | 卡住了运行 | 要运行数据库迁移 |
| `voice` | a voice session has a `pendingApproval` | `approval` | 卡住了运行 | |
| `goal` | goal `needs_attention` | `request` | 卡住了运行 | |
| `request` | contact request `pending` | `request` | 可以稍后 | 「山野」请求加好友 |
| `memory` | any memory `pending` (one item for all) | `review` | 可以稍后 | 3 条记忆等待审核 |
| `upgrade` | newest upgrade record `ready` | `approval` | 可以稍后 | |

**P-IN-02** Not in the feed: `uncertain` outcomes, failed runs, plugin errors. They have no acknowledge call, so they would never leave; they show where they happened.

**P-IN-03** Chips: 全部 (everything), 授权 (`approval`), 请求 (`request`), each with its count. Memory reviews appear under 全部 only. The chip is the `kind` search param.

**P-IN-04** Order inside a group: oldest `since` first; an item with `expiresAt` goes to the top. The rail badge is the number of open items (IA-05).

## Layout

| Region | Desktop | Compact |
| --- | --- | --- |
| Sidebar | SidebarHeader "待处理"; row of Chips; `ul` with SectionLabels 卡住了运行, 可以稍后, 今天处理过 | list screen titled `text-xl`, search IconButton |
| Row | ListRow `item`: 32 icon tile, title, one-line description, `meta` time (CP-04) | first blocking item is a card (below); others ListRow `page` with `chevron-right`, at least 64 high |
| Main | PageHeader (title; meta: context and waiting time; one action "打开…", a link through `render`), then a scrolling column `max-w-reading`, padding 24, blocks 24 apart | pushed screen with back; action buttons full width, 44 high |

A compact list has no chips until the URL carries `kind`; then it shows them, so the filter can be cleared. Titles that have no break point (tool names, ids) wrap anywhere in the card and in the detail.

**P-IN-05** Icons: task and voice `square-terminal`, task request `image` when the schema asks for media (GAP-03), else `message-circle-question`; goal `target`; request `user-plus` (`users` for group kinds); memory `brain`; upgrade `arrow-up-circle`; handled `circle-check`.

**P-IN-06** The compact card (board `MInbox`): `bg-card`, border, radius 10, padding 16, gap 8; StatusBadge `wait` "等了 {duration}" and the context at the end; title `text-lg` 600; two lines of description; CodeBlock when there is one command; two buttons 44 high, decline left, allow right. Only for `source` `task` approval and `voice`. A voice card shows the countdown 还剩 {seconds} 秒 in the badge instead of the waiting time, and drops its buttons for the expired line the moment it reaches 0. Tapping elsewhere opens the item.

**P-IN-07** `/inbox` without an id selects the first open item on wide and medium; on compact it stays on the list. After an item is answered, the open item after it in list order is selected (else the one before it; with none left, `/inbox`) and focus moves to its heading. An answer that settles while another item is shown moves nothing.

## Item detail by source

Actions are one row, gap 8, followed by Kbd hints (hidden on touch). The words match the buttons: "A 允许 · D 拒绝" (task approval, voice), "A 同意 · D 拒绝" (request), "A 继续 · D 停止" (goal), "D 不回答" (answer form); then "J 下一条".

**P-IN-08** A detail that shows what will happen next to the buttons is itself the confirmation: `task`, `voice` and `goal` actions that stay on this server run without a dialog ([CONF-01](../README.md#confirm-and-undo)).

### `task`

| Block | Content | Data |
| --- | --- | --- |
| lead | first paragraph `text-lg` 600, rest `text-base ink-soft` | `inputRequest.prompt` |
| 将要执行的内容 | CodeBlock; the `command` string if the summary has one, else pretty JSON; label is the tool name | `argsSummary`, `toolName`; hidden when empty |
| 影响范围 | SettingsGroup with one row 改动类型 and a StatusBadge: `ok` "只读" (`read_only`), `wait` "可重复写入" (`idempotent_write`), `wait` "会改动" (`mutating`) | `sideEffect` |
| form (request kind) | generated from the schema, below | `inputRequest.schema` |
| actions | approval: `primary` 允许并继续, `danger` 拒绝. request: `primary` 发送回答, `secondary` 不回答 | `admin.tasks.supplyInput` |
| 停在这一步之前 | RunLedger of the run, last step = this wait (`wait`, "等了 {duration}") | `admin.sessions.runSteps({sessionId: ownerSessionId, runId: originRunId})`; hidden when `originRunId` is null |

**P-IN-09** Calls: approve `{taskId, approved:true}`; decline `{taskId, approved:false}`; answer `{taskId, approved:true, input}`. An `elicitation` answer always sends an object (`{}` for a schema without fields); the server treats anything else as cancel.

**P-IN-10** Schema to control: string → Input; string `enum` → RadioGroup up to 5, else Select; boolean → Checkbox; number or integer → NumberInput; array of `enum` → Checkbox list; no schema or another shape → Textarea (JSON for `elicitation`, plain text for `input`). Field label is `title`, else the property name; `description` is the hint; `required` fields block sending; a blocked send moves focus to the first invalid field and scrolls it into view. A Select shows 请选择一项 until something is chosen.

**P-IN-11** When the feed says `resumable: false` (the server restarted), show a warning Banner and only `danger` 取消任务 → `admin.tasks.cancel` behind ConfirmDialog.

The board's "给它留一句话" box is omitted: no call delivers a note with an approval (GAP-02). The effect rows 网络 and 可撤销 are omitted: the server does not record them.

### `voice`

The lead, a CodeBlock of the call arguments, a countdown from `expiresAt`, buttons 允许 / 拒绝 → `admin.realtime.resolveApproval({approvalId, decision})`. An expired item shows the expired line with no buttons and leaves on the next refresh.

### `goal`

Lead: the first of `failureReason`, `checkpoint.lastReason` and the default line that is not blank (the server stores an empty string when there is no reason); the list row uses the same text. Then the objective, the checklist as KeyValue, RunLedger headed 最近的步骤 from `admin.goals.events({goalId, tail:true, limit:8})`, each step titled with the event's `summary`, `reason` or `message`, else the event name from Copy, Textarea 补充指示 with `secondary` 发送指示 (`admin.goals.send`, mode `steer`). Actions: `primary` 继续目标 (`resume`; the toast 目标已继续 has the action 暂停 → `pause`, not 撤销: a paused goal does not come back here, so it is no undo), `danger` 停止目标 (`stop` behind ConfirmDialog). One header action, 打开目标.

### `request`

Requester Avatar 40 and name, kind as meta, comment as a quote on `bg-sunk`, KeyValue (账号, 群, 时间; ids `mono`), Textarea "理由（可选）" at most 300, buttons `primary` 同意, `danger` 拒绝, each → ConfirmDialog → `admin.requests.respond({requestId, action, reason?})`. Offline channel: buttons disabled with the offline line. Result `failed` keeps the item with the server message; `uncertain` moves it out with a toast (ERR-05, never retried). One header action, 打开联系人.

### `memory`

One header action, 全部记住. One row per pending memory: `summary` (`text-base`), `content` in a Disclosure when it differs, meta "来自「{conversation}」· {kind} · {time}" (`kind` by its name from Copy), `secondary` `sm` 记住 and `ghost` `sm` 不记. 记住 → `memory.approve`, 不记 → `memory.reject`; both toast 撤销 → `memory.update({id, status:"pending"})`. 全部记住 approves one by one and offers one undo for those that succeeded; failures stay listed with a count.

### `upgrade`

Lead line, KeyValue current and target version and mode, `primary` 升级并重启 → ConfirmDialog → `admin.upgrade.finalize({upgradeId})`. One header action, 打开更新与维护.

## Handled today

**P-IN-12** Read-only rows from the feed's `handled` list since local midnight: title "{outcome} {subject}", description the context, time. Selecting one shows the same header and a KeyValue of outcome and time, no buttons. The group is hidden when empty. "全部标为已读" from the board is omitted: there is no read state; items leave when handled.

## States

| Situation | Shows |
| --- | --- |
| loading | Skeleton rows in the sidebar, `text` in main |
| nothing open | EmptyState `circle-check`: "现在没有要你处理的事" / "Nothing needs you right now"; "Tsukaima 需要授权或收到请求时会出现在这里。" On wide and medium it shows once, in main; the sidebar keeps its header and 今天处理过 |
| filtered empty | "这一类里没有待处理的" + 清除筛选, once, in main (compact: in the list) |
| feed failed | one ErrorState `block` with Retry, in main (compact: in the list); the badge hides and chips carry no count |
| one source failed | warning row in the list "部分内容没加载出来" + 重试 (feed `failedSources`). With nothing else open, main does not say that nothing needs you; it shows the same line and 重试 |
| item vanished (handled elsewhere) | "这一条已经处理过了" and the list |
| action failed | toast naming the action; buttons enabled again; input kept |
| long text | titles one line in the list, wrapped in detail and on the compact card; CodeBlock scrolls at 288 |
| disconnected | shell banner; all action buttons disabled, the confirm button of an open dialog included; fields stay editable ([P-SH-17](shell.md)) |

## Copy

| Key | zh-CN | en |
| --- | --- | --- |
| title | 待处理 | Inbox |
| voice lead, countdown | 语音通话里想操作设备 / 还剩 {seconds} 秒 | The voice call wants to act on a device / {seconds}s left |
| voice expired | 已过期，通话里会重新询问 | Expired; the call will ask again |
| goal default lead, guidance field | 它需要你看一下。 / 补充指示 | It needs a look. / Guidance |
| request fields | 账号 / 群 / 时间 / 理由（可选） | Account / Group / Time / Reason (optional) |
| channel offline | 通道离线，连上后才能处理。 | The channel is offline; handle this once it reconnects. |
| memory meta, expand | 来自「{conversation}」 / 查看全文 | From “{conversation}” / Show full text |
| upgrade lead, fields | 新版本 {version} 已经准备好。 / 当前版本 / 目标版本 / 方式 | Version {version} is ready. / Current / Target / Mode |
| chips | 全部 / 授权 / 请求 | All / Approvals / Requests |
| groups | 卡住了运行 / 可以稍后 / 今天处理过 | Blocking a run / Can wait / Handled today |
| goal steps heading, pause action | 最近的步骤 / 暂停 | Recent steps / Pause |
| goal event names (`created`, `started`, `progress`, `step`, `waiting`, `observation_requested`, `action_started`, `action_finished`, `watcher_triggered`, `human_intervened`, `steer_received`, `pause_requested`, `resume_requested`, `needs_attention`, `budget_exhausted`, `completed`, `failed`, `cancelled`) | 已创建 / 已开始 / 有进展 / 执行了一步 / 在等待 / 请求观察 / 开始操作 / 操作完成 / 监视条件触发 / 有人接手 / 收到指示 / 请求暂停 / 请求继续 / 需要你看一下 / 预算用完 / 已完成 / 失败 / 已取消 | Created / Started / Progress / Step / Waiting / Observation requested / Action started / Action finished / Watcher triggered / Human stepped in / Guidance received / Pause requested / Resume requested / Needs attention / Budget exhausted / Completed / Failed / Cancelled |
| memory kinds (`fact`, `summary`, `setting`, `person`, `preference`, `style`, `glossary`, `todo`, `event`, `relationship`, `observation`) | 事实 / 摘要 / 设定 / 人物 / 偏好 / 风格 / 术语 / 待办 / 事件 / 关系 / 观察 | Fact / Summary / Setting / Person / Preference / Style / Glossary / To-do / Event / Relationship / Observation |
| waiting | 等了 {duration} | Waiting {duration} |
| task title, approval | 要运行 {tool} | Wants to run {tool} |
| task title, request | {tool} 在等你回答 | {tool} is waiting for your answer |
| voice title | 语音通话请求操作设备 | A voice call wants to act on a device |
| goal title | 目标「{title}」停下来了 | Goal “{title}” stopped |
| request title, friend | 「{name}」请求加好友 | “{name}” wants to be a friend |
| request title, join | 「{name}」申请进群 | “{name}” asks to join a group |
| request title, invite | 「{name}」邀请进群 | “{name}” invites to a group |
| memory title | {count} 条记忆等待审核 | {count} memories to review |
| upgrade title | 可以升级到 {version} | Ready to upgrade to {version} |
| context prefix | 工作区「{title}」 / 对话「{title}」 | Workspace “{title}” / Chat “{title}” |
| blocks | 将要执行的内容 / 影响范围 / 停在这一步之前 | What will run / Effect / Before this step |
| effect | 改动类型；只读 / 可重复写入 / 会改动 | Change type; Read only / Safe to repeat / Changes things |
| actions | 允许并继续 / 拒绝 / 发送回答 / 不回答 / 继续目标 / 停止目标 / 发送指示 / 同意 / 记住 / 不记 / 全部记住 / 升级并重启 | Allow and continue / Deny / Send answer / Don't answer / Resume goal / Stop goal / Send guidance / Approve / Remember / Don't remember / Remember all / Upgrade and restart |
| open | 打开工作区 / 打开对话 / 打开目标 / 打开联系人 / 打开更新与维护 | Open workspace / Open chat / Open goal / Open contact / Open updates |
| handled outcomes | 允许 / 拒绝了 / 回答了 / 同意 | Allowed / Denied / Answered / Approved |
| toasts | 已允许 / 已拒绝 / 回答已发送 / 已记住 / 没有记 | Allowed / Denied / Answer sent / Remembered / Not remembered |
| not resumable | 服务器重启过，这个任务没法接着跑。 | The server restarted, so this task cannot resume. |
| confirm stop goal | 停止目标「{title}」？ / 停止后不能继续，已经做完的步骤保留。 / 停止目标 | Stop goal “{title}”? / It cannot be resumed; finished steps are kept. / Stop goal |
| confirm cancel task | 取消这个任务？ / 任务会结束，不会再重试。 / 取消任务 | Cancel this task? / It ends and is not retried. / Cancel task |
| confirm approve | 同意「{name}」的请求？ / 会通过 {channel} 回复对方，发出后撤不回。 / 同意请求 | Approve “{name}”? / The answer is sent through {channel} and cannot be recalled. / Approve request |
| confirm reject | 拒绝「{name}」的请求？ / 会通过 {channel} 回复对方，发出后撤不回。 / 拒绝请求 | Reject “{name}”? / The answer is sent through {channel} and cannot be recalled. / Reject request |
| confirm upgrade | 升级到 {version} 并重启？ / 服务会短暂中断，正在进行的运行会在重启后恢复。 / 升级并重启 | Upgrade to {version} and restart? / The server is briefly unavailable; running work resumes afterwards. / Upgrade and restart |

## Keyboard

`A` allow or approve, `D` deny, `J` next item ([KB-07, KB-10](../README.md#keyboard-shortcuts)); `J` stops at the last item. `A` and `D` do nothing for 500 ms after the detail moves to another item by itself (an answer, an expiry, a change from elsewhere), so a double press cannot answer an item the operator has not read. For contact requests `A` and `D` open the dialog with focus on Cancel ([C-CFM-03](../components-overlays.md#confirmdialog)); `Tab` reaches the confirm button. `↑` `↓` move in the list.

## Data and live updates

**P-IN-13** List, badge and compact cards all read `admin.inbox.list({handledSince})` (GAP-01). It refreshes on `inbox.changed`, `agent_task.updated`, `goal.updated`, `heartbeat` and `snapshot` events. Actions use the existing procedures named above; the page never writes through the feed.

**P-IN-20** Waiting time in rows, cards and headers: seconds under a minute, then whole minutes, then hours and minutes. In a row description the context truncates and the waiting time never does.

**P-IN-21** A typed answer, reason or guidance stays with its item while the page is open, across switching items.

## Where today's features go

| Today (`/requests`, request detail) | v2 |
| --- | --- |
| search requests | contact search and the palette |
| 待处理 / 已处理 toggle | feed; full history per contact and 今天处理过 |
| approve, reject with reason | `request` detail |
| resolved time, reason, error | handled detail; contacts request page |
| task input card (tasks, chat banner) | stays there, and appears here |

## Acceptance

| Id | Check |
| --- | --- |
| P-IN-14 | Answering an item anywhere removes it here without reload, and the reverse. |
| P-IN-15 | The badge equals the number of open rows and hides at 0. |
| P-IN-16 | No button exists whose call would be refused for state (offline channel, expired, not resumable). |
| P-IN-17 | `A`, `D`, `J` do nothing while typing in the note or answer fields. |
| P-IN-18 | Undo after 记住 returns the memory to pending and leaves other memories unchanged. |
| P-IN-19 | At 390 px every action is reachable with 44 px targets and the tab bar stays. |
