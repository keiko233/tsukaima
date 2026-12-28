# Page: chats

`/` and `/chat/$sessionId`: chat tree, read-only transcript, session panel. Boards: `Main`, `ChatBehavior`, `MChats`, `MChat`. Rule ids `P-CH-`.

Copy tables give new and changed strings. A key in backticks means "reuse that message as it is" (PG-07 in [README](README.md#shared-files)).

## Layout

| Region | Wide | Medium | Compact |
| --- | --- | --- | --- |
| Sidebar (chat tree) | 288 | 288 | list screen, rows 72, avatar 40 |
| Header | [PageHeader](../components-content.md#pageheader), 56 | same | 60, back, two actions plus overflow |
| Transcript | column max 808, padding 24 | same | padding 16 |
| Footer | 48, top border | same | 52, text wraps to two lines |
| Session panel | docked 344 | drawer 344 | bottom sheet |

**P-CH-01** Kinds listed here: `private`, `group`, `webui`, `plugin`, `task`. `workspace` belongs to the workspace page and `goal` to tasks; opening one through `/chat/$sessionId` redirects there. An unknown session shows `session_not_found`.

## Chat tree

`SidebarHeader` with the title 对话 / Chats (the rail's word, also in 搜索对话 / Search chats), a filter IconButton (Menu of RadioItems) and a new-chat IconButton; search Input; `SegmentedControl` 活跃 / 已归档; then a tree on `@ui-sdk/react/tree`.

| Element | Source |
| --- | --- |
| chats and sessions | `admin.chats.list({status:"all"})`; order as returned |
| chat row | `Avatar` from `title`, a circle for every chat kind (the rounded square is Tsukaima's own); title; time of the newest `latestMessage.updatedAt`; preview "{sender}：{text}" from that message, on rows with several sessions too |
| session row | `title`, `updatedAt`; `isReceiving` shows `radio` icon and 接收中 (external chats only) |
| running icon (ST-01) | live `run.state` for any session of the chat |
| needs-you icon (ST-02) | an item of `admin.inbox.list` whose `context.sessionId` is one of the sessions |
| schedules mark | `admin.schedules.summary`: `calendar-clock` and the active count on the session row |

**P-CH-02** A chat with one visible session is a single row that opens it. With more, the chat row expands to its session rows; the chat holding the open session is expanded. The board's `check` mark on a chat row is omitted: there is no read or "finished since you looked" state.

**P-CH-03** Search matches chat title, session title and latest message text in the browser. 活跃 / 已归档 filters sessions as today; today's 全部 filter is dropped because every session is in one of the two and the palette searches both.

**P-CH-04** Each row has a `more-horizontal` menu (long press on compact), siblings of the row link:

| Item | zh-CN / en | Procedure | Confirm or undo |
| --- | --- | --- | --- |
| new session (chat row) | `new_session` | `admin.sessions.create` | dialog with `session_name_label` |
| open | `open_session` | navigation | |
| rename | `rename` | `admin.sessions.update({title})` | dialog; toast with undo (previous title) |
| set receiving | 设为接收会话 / Make receiving | `admin.sessions.setReceiving` | undo: same call with the previous session |
| archive, restore | `archive`, `restore` | `admin.sessions.update({status})` | undo: the other status; a receiving session follows [session actions](#session-actions) |
| delete | 删除会话 / Delete session | `admin.sessions.delete` | [confirm](#session-actions) |

**P-CH-05** Rows update from `message.received`, `run.state`, `schedule.changed` and `inbox.changed` without reordering the row that has focus until focus leaves it.

## Header

| Part | Content and source |
| --- | --- |
| title | chat title (`admin.sessions.get` → `chat.title`) |
| meta | session title (only when the chat has more than one session); kind; connection; `Tag` 已归档 when archived |
| kind | 群聊，{count} 人 (`admin.groups.list` entry with the same `channelId` and `platformConversationId`; without one, 群聊) / 私聊 / 本地对话 / `tab_goals` never shown here |
| connection | external chats only: `admin.diagnostics.status` → `channels[]` with this `channelId`: StatusIcon `on` 已连接, or `bad` 未连接 |
| live state | the harness connection label of today (`harnessConnectionLabel`), only while it is not live |
| actions | in priority order: 语音通话 (`voice_call_open`; `pressed` while a call is open; absent when archived); panel toggle (P-SH-04); then `overflow`: 重命名, 设为接收会话, 归档 or 恢复, 删除 (`destructive`), and 记录密度 简洁, 标准, 详细 (`pressed` marks the current one) |

## Transcript

Data and streaming stay as today: `admin.sessions.messages` pages (`cursor`, older on scroll up), the harness stream (`lib/tanstack-ai/`), live `run.state` / `run.delta`, virtualized with end anchoring. A message never widens the column: an unbroken string such as a URL wraps anywhere.

**P-CH-06** Messages are left aligned: `Avatar` 32 (`assistant` for Tsukaima), name, `HH:mm`, then content. Consecutive messages of one sender share one header. Names: `message_sender_tsukaima`, `message_sender_webui`, `message_sender_unknown`, else `senderDisplayName`. A centred date line separates days (今天, 昨天, else CP-04).

**P-CH-07** Text: Tsukaima's messages in local and workspace sessions, and system or scheduler messages everywhere, render Markdown (tables and code scroll inside themselves). Everything in `private` and `group` chats shows the delivered text with its line breaks, because that is what the chat received. The board's table is a Markdown rendering example, not a promise for external chats. IM pacing (one message per line, Markdown stripped) is for external channels: a local reply must be stored whole and unstripped for this rule to show anything ([GAP-20](README.md#backend-gaps)). Until then the stored text is shown as it is.

**P-CH-08** Below a message, when present:

| Element | Render | Field |
| --- | --- | --- |
| quoted reply | 2 px `line2` bar, sender, one line; click scrolls to the message | `replyTo`, else `message_reply_unavailable` |
| delivery mode | `Tag` beside the time | `deliveryMode` (`message_delivery_*`) |
| delivery problem | StatusIcon and word: `pending` 发送中, `failed` 发送失败, `uncertain` 投递结果不确定; other states show nothing (ST-13) | `deliveryStatus` |
| images, stickers | thumbnail max 240 × 240, radius 8, click opens the file | media part `mediaId` → `/media/{id}` |
| missing media | dashed tile `message_image_unavailable` / `message_sticker_unavailable`, tooltip `message_media_unavailable_hint` | `mediaUnavailableReason` |
| other media | chip with icon and `previewText` | media part |
| unsupported | `message_unsupported` | |

**P-CH-09** Reply decision: when `replyDecision` says Tsukaima stayed out, a muted row with `message-square-off` 14 under the message: "Tsukaima 没有插话：{reason}" (without a reason, "Tsukaima 没有插话") and TextLink 查看判断. Other messages with a decision show only the link. It opens a Disclosure with trigger reason, gate result, model, confidence and cooldown (`reply_decision_*`). A live or persisted lurk with `reply_decision_lurk` renders the same row.

**P-CH-10** Messages with `direction: "system"` (goal outcomes, scheduler, system) render as one collapsed event row: icon, 系统通知, first line with ellipsis; expanding shows the Markdown. The board's "目标「X」已完成　查看结果" needs a structured link the message does not carry ([GAP-06](README.md#backend-gaps)); no row is invented from the goal list, which would say it twice.

**P-CH-11** One [RunLedger](../components-content.md#runledger) per Tsukaima turn that did work, above its answer: above the first message of the turn when the reply was delivered as several. A turn with no steps that did not fail has no bar. Bar state and icon come from the run segment status; a failed tool marks its own step only. Any run in progress in the session shows the running bar, whoever started it, and 停止运行 in the footer never appears beside a finished bar for that turn.

| State | Bar | Source |
| --- | --- | --- |
| finished | "完成 {count} 步：{summary}", duration; summary is the first three step titles joined with 、 | run segment `stepCount`, `durationMs`; steps from `admin.sessions.runSteps` on first expand |
| running | "{phase}，第 {n} 步", `m:ss`, 停止 | `run.state.phase` (`live_run_phase_*`), current tool name, `startedAtMs` |
| failed | "运行失败：{reason}" | `failureDetail` |
| steered, interrupted, suppressed | finished bar with `run_segment_status_*` | segment status |

The collapsed bar never says more than the server recorded: the board's "正在画营地布置图" becomes the phase label and tool name. Expanded steps: model calls and thinking from `standard` up (thinking text in `detailed`), tool arguments and output in `detailed`, sub-agents as steps linking to their session, earlier rounds behind `run_card_earlier`. Loading `run_steps_loading`, empty `run_steps_empty`, failure `run_steps_load_failed` with retry. 停止 calls `admin.sessions.abort`, without confirmation (the run can be asked again), and toasts `command_abort_done` or `command_abort_done_cancelled`.

**P-CH-12** Session handoff: when `baseline.status` is not `none`, a `Banner tone="info" variant="block"` above the first message with today's strings (`baseline_*`), source link and expandable summary; `compacting` shows a Spinner, `failed` uses `warning`.

**P-CH-13** Background tasks: when `admin.tasks.list({sessionId, statuses:["queued","running","waiting_input"]})` is not empty, a Disclosure sits above the footer, closed by default: "{count} 个后台任务", plus "{n} 个等你处理". A task that starts waiting opens it once; the operator can always close it, and it stays closed until another task starts waiting. Each row: tool name, StatusBadge, elapsed, `Meter` when `progress` has a total, output tail (`admin.tasks.output`, refresh), cancel (ConfirmDialog; `admin.tasks.cancel`), retry when `canRetry`, and the answer card of `routes/_modules/ui/task-input-card.tsx` for `waiting_input`. The open panel is at most 40% of the viewport height and scrolls inside, so the transcript and the footer stay visible and every row stays reachable.

**P-CH-14** Scrolling: follows new content only when already at the end; otherwise a 回到最新 button floats above the footer.

## Footer

No composer. `eye` icon and one line; 停止运行 (`secondary`, `command_abort_action`) at the end only while a run is active.

| Case | zh-CN | en |
| --- | --- | --- |
| group | 这里只看不发。回复会由 Tsukaima 发到群里。 | Read only. Tsukaima sends replies to the group. |
| private | 这里只看不发。回复会由 Tsukaima 发给对方。 | Read only. Tsukaima sends replies to this person. |
| local, plugin, task | 这里只看不发。 | Read only. |
| channel offline | 频道未连接，回复暂时发不出去。 | The channel is offline, so replies cannot be sent right now. |
| archived | `session_archived_notice`, button 恢复会话 | button Restore session |

## Voice call

**P-CH-15** The header button opens today's call (`voice-call-modal`) in a `Dialog size="lg"`, full screen on compact: state, captions, mute, interrupt, typed prompt, hang up, and the co-pilot panel with its device target selector and approval row, all with their current strings and procedures. Only the chrome changes (component layers); behaviour and tests stay. Deny is focused first in the approval row.

## Session panel

Title 会话面板. Tabs 概况 / 行为 / 关联, remembered per browser (`tsukaima.webui.inspector-tab.chat`). Workspace passes two more tabs in front (`进度`, `改动`), so the panel is `<SessionPanel sessionId surface tabs?>` and exports its behaviour and related tabs.

### 概况 Overview

| Block | Content | Source |
| --- | --- | --- |
| context | heading "上下文已用 {percent}%" with "{used} / {window}", said once: the segmented `Meter` size 8 has no visible label of its own. Legend 消息, 系统工具, 人设与策略, 记忆, 其他, one row each (swatch, name, count at the end); counts from 1000 read as "11.7k" | `admin.sessions.contextStats`: `messagesTokens`, `toolsTokens`, `personaTokens` + `policyTokens`, `memoriesTokens`, `otherSystemTokens` + `turnContextTokens` |
| threshold | "用到 {tokens} 时自动压缩。" when autocompact is enabled and the window is known | `contextWindow - autocompact.bufferTokens`, as today |
| details | Disclosure 上下文明细: everything in today's context view (all categories with free space, deferred tools and buffer; measured or estimated; message count; compacted and baseline badges with summary and method; memories recent, warm, long-term, topics; sections with text; tool list with tokens and deferred; refresh) | same call |
| facts | `KeyValue` 模型, 人格, 接收会话 (external only), 连接 | `model` + thinking from `admin.policies.get`; `contextStats.personaName`, the persona in effect (沿用默认 only when there is none); `admin.chats.list`; diagnostics |

Unknown window: the meter is hidden and `context_window_unknown` follows the used count. No data: `context_empty`.

### Session actions

Section 会话操作, two-column grid of `secondary` buttons, delete last and alone.

| Button | zh-CN / en | Behaviour |
| --- | --- | --- |
| compact | 压缩上下文 / Compact context | Dialog with optional 关注重点 (`command_compact_instructions_placeholder`); `admin.sessions.compact`; `command_compact_done` / `_noop` / `_failed` |
| memories | 压缩记忆 / Compact memories | `admin.memory.compact`; `command_memory_compact_*` |
| rename | `rename` | as the tree |
| make receiving | 设为接收会话 / Make receiving | external, not receiving |
| reset | 重置上下文 / Reset context | ConfirmDialog with optional handoff Textarea; `admin.sessions.resetContext({handoff})` |
| archive, restore | `archive`, `restore` | run at once, undo. The server never archives a receiving session: with siblings 归档 is shown disabled with `command_archive_receiving_hint`, alone it is absent (the same in the header and tree menus) |
| delete | 删除会话 / Delete session | ConfirmDialog, `alternative` 改为归档 / Archive instead when the session can be archived |

Under the grid: "重置后模型不再读取之前的对话，可以附一段交接备忘。归档后可随时恢复。" / "After a reset the model no longer reads earlier turns; you can leave a handoff note. Archived sessions can be restored." The board's "重置会先生成交接摘要" is not what `resetContext` does: the note is what the operator writes.

| Dialog | zh-CN | en |
| --- | --- | --- |
| reset title | 重置「{session}」的上下文？ | Reset the context of “{session}”? |
| reset body | 模型从下一轮起不再读取之前的对话。消息记录保留，原来的上下文无法恢复。 | From the next turn the model no longer reads earlier messages. The transcript is kept; the old context cannot be restored. |
| handoff field | 交接备忘（可选） | Handoff note (optional) |
| delete title | 删除会话「{session}」？ | Delete session “{session}”? |
| delete body | 消息记录、{schedules} 个计划和 {memories} 条会话记忆会一并删除，无法恢复。聊天和其他会话不受影响。 | Its messages, {schedules} schedules and {memories} session memories are deleted for good. The chat and other sessions are unaffected. |
| last session | 这是该聊天的最后一个会话，聊天也会一并移除。 | This is the chat's only session, so the chat is removed too. |
| receiving session | 接收会话会转给另一个会话。 | Another session takes over receiving. |

Counts come from `admin.schedules.list({sessionId})` and `admin.memory.list({conversationId})`; while they load, the confirm button is disabled.

### 行为 Behaviour

A draft surface: search Input "查找行为设置", a `Banner tone="info"` "这个会话改了 {count} 项" with a 只看已改动 toggle when `admin.policies.get({conversationId}).conversation` differs from `global`, common rows, advanced rows, [SaveBar](../components-overlays.md#savebar). Rows are flat and full width, separated by lines, with no card around them; the label line carries the row's state at its end and the control below takes the panel width. Switching panel tabs keeps the draft.

**P-CH-16** A row differing from the global value shows `modified` with 改回默认; an equal one shows a muted 沿用默认. 改回默认 puts the global value into the draft. When `source.scope` is `"conversation"`, restoring the whole session to follow global defaults calls `admin.policies.reset({ conversationId })` (which deactivates the active conversation revision while keeping history). Before the first save the panel says "保存后，这个会话使用自己的一份设置，不再跟随全局默认。" / "After saving, this session keeps its own settings and no longer follows the global defaults." (the server stores a full snapshot per conversation revision; [GAP-04](README.md#backend-gaps)).

| Row (zh / en) | Control | Writes |
| --- | --- | --- |
| 什么时候说话 / When to speak (group only) | Segmented 被提到时, 适度参与, 每条都看 (When mentioned, Now and then, Every message) | `trigger.recentActivityEscalation`: `off`, `throttled`, `always`. Hint "默认是「{value}」。"; on 适度参与 add "最多每 {interval}主动开口一次。" from `recentActivityMinIntervalMs` |
| 模型 / Model | Select (model and thinking) | `model`, `thinking`; empty is 沿用默认 |
| 回复节奏 / Reply pace | Segmented 快, 自然, 沉稳 (Fast, Natural, Measured) | `pacing` presets below; other values select nothing and show 自定义 / Custom |
| 运行中收到新消息 / Messages during a run | Select 自动判断 (Decide automatically), 先排队，跑完再看 (Queue until the run ends) | `sidechat.enabled` true or false |
| 人格与音色 / Persona and voice | Select persona; Select voice profile and auto mode | `admin.personas.bindPersona({scope:"conversation"})`; voice through `admin.plugins.rpc` with the full method names `speech-generation.snapshot` and `speech-generation.bindings.setConversation`; save button runs them with the policy patch |
| 记忆 / Memory: 从这个会话学习 / Learn from this session | Switch, applies at once (SAVE-02) | `memoryCompactionEnabled`; disabled with "记忆已关闭" / "Memory is off" when `memoryEnabled` is false |
| 全部高级参数（{count} 项） / All advanced settings | `SettingsMoreRow` per group | every other policy field |

| Preset | `burstSettleMs` | `burstMaxWaitMs` | `replyDelayEnabled` | `replyDelayMaxMs` |
| --- | --- | --- | --- | --- |
| 快 | 600 | 3000 | false | unchanged |
| 自然 | 1200 | 5000 | false | unchanged |
| 沉稳 | 3000 | 10000 | true | 2000 |

**P-CH-17** The advanced groups, their fields, labels and order are the field catalog of [settings-sessions.md](settings-sessions.md#field-catalog), built in `routes/_modules/policy/` by this section and reused by settings. It holds every field of today's trigger, model, pacing and persona tabs, including self aliases and the persona editor link. {count} is the number of catalog fields (the board's 64 is illustrative). A label or hint never names a unit that differs from the one its control shows.

**P-CH-18** The persona select includes 沿用默认, which calls `admin.personas.unbind({ scope: "conversation", conversationId })` to remove the session's active persona binding (idempotent and audited; [GAP-05](README.md#backend-gaps)).

### 关联 Related

Sections with `SectionLabel` and a count; each row is a link.

| Section | Rows | Source | Empty |
| --- | --- | --- | --- |
| 计划 Schedules | title, next run; menu pause or resume (undo each other), cancel (ConfirmDialog, `tasks_cancel_confirm`); 查看全部 → `/tasks?sessionId=` | `admin.schedules.list({sessionId})` | 这个会话还没有计划。 / No schedules in this session. |
| 派生的工作 Spawned work | workspaces, goals and sub-agents with status | `admin.tasks.list({sessionId, includeLinkedAgents:true}).linkedAgents` | hidden |
| 这里产生的内容 Created here | "图片与文件 {count} 个" with up to six thumbnails (video shows its first frame, audio and files an icon; never a broken image) | `admin.media.list({conversationId: sessionId, limit:100})`; "100+" when `nextCursor` | 这里还没有图片或文件。 / No images or files yet. |
| 相关记忆 Related memories | summary and the translated scope word, three rows, 查看全部 | `admin.memory.list({conversationId: sessionId, status:"active"})` | 还没有记忆。 / No memories yet. |
| 策略历史 Policy history | what changed and when; the active one marked `policy_revision_active` | `admin.policies.history({scope:"conversation", conversationId})`, diffed in the browser | `policy_history_empty` |

## States

| Situation | Behaviour |
| --- | --- |
| first-run empty | tree: EmptyState `chats_empty_title`, `chats_empty`, 新建对话; main: `welcome_title`, `welcome_description` |
| filtered empty | `chats_no_results` with 清除搜索 / Clear search; archived tab: "没有已归档的会话。" / "No archived sessions." |
| loading | tree and transcript `Skeleton`; header title from the tree cache when present |
| partial failure | messages failed: ErrorState in the column, header and panel work; older page failed: row "更早的消息没加载出来" / "Could not load earlier messages" with retry; each panel block and 关联 section fails alone |
| disconnected | shell banner; actions disabled; footer and header show channel state |
| leaving unsaved | 行为 draft guards tab, panel close, session change and navigation |
| irreversible | reset, delete, schedule cancel, task cancel: ConfirmDialog |
| reversible | archive, restore, rename, make receiving, pause, resume: at once with undo |
| saving, saved | SaveBar; switches show saving then saved in the row |

New session without messages: `messages_empty`. Long text: titles and names one line with ellipsis; message text wraps and breaks long strings; code and tables scroll inside their box; dialog bodies scroll.

## Components for other pages

**P-CH-19** This section splits `ui-message-view.tsx` and `chat-page.tsx` under the line budget and exports, for workspace and tasks:

| Export | File in `routes/(messaging)/_modules/` | Props |
| --- | --- | --- |
| `Transcript` | `transcript/transcript.tsx` | `sessionId`, `markdown`, `onRequestMode?` |
| `useSessionTranscript` | `transcript/use-session-transcript.ts` | `sessionId` → messages, active run, send |
| `SessionPanel` | `session-panel/session-panel.tsx` | `sessionId`, `surface`, `tabs?` |
| `SessionActions` | `session-panel/session-actions.tsx` | `sessionId` |

`onRequestMode` puts "插话" (steer) and "打断" (interrupt) on the running turn for surfaces with a composer.

## Where today's features go

| Today | v2 |
| --- | --- |
| filter active, archived, all | 活跃, 已归档; all dropped (P-CH-03) |
| tree: new chat, new session, rename, receiving, archive, delete | tree menus |
| header voice call, inspector toggle | header |
| header stop (workspace) | footer and running bar |
| workspace strip, composer, git | workspace page |
| tab context | 概况, 上下文明细 |
| tab commands | 会话操作; abort is the footer stop |
| tabs trigger, model, pacing, persona | 行为 |
| voice card and its history | 行为 (人格与音色) |
| tab schedules | 关联 |
| active task banner, baseline banner | P-CH-13, P-CH-12 |
| delivery toasts | failures only; state is on the message |

## Acceptance

| Id | Check |
| --- | --- |
| P-CH-20 | No control on a chat session sends a message into it. |
| P-CH-21 | A run started from the channel appears live, stops from the footer, and leaves a finished ledger. |
| P-CH-22 | Scrolling to the top loads older pages without moving the message under the pointer. |
| P-CH-23 | Archive then undo restores the session and its receiving state. |
| P-CH-24 | Changing one behaviour row marks it, the banner counts it, saving keeps it, 改回默认 and saving removes the mark. |
| P-CH-25 | The tree and transcript work by keyboard; each row menu is reachable without a pointer. |
| P-CH-26 | At 390 px the header, ledger and footer fit without sideways scrolling; long tables scroll inside. |

`messaging.spec.ts`, `transcript.spec.ts` and `policy.spec.ts` move to the new names (tabs 行为, save bar) without dropping assertions.
