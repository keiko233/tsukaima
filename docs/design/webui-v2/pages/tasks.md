# Page: tasks

Everything that runs without a chat in front of it: now, schedules, goals, history. Boards: `Tasks`, `MTasks`, `Schedule`, `ScheduleNew`, `Goal`, `GoalDark`. Rule ids `P-TK-`. Keys in backticks are existing messages (PG-07).

| Route | Screen |
| --- | --- |
| `/tasks` | Now |
| `/tasks/schedules`, `/tasks/schedules/$scheduleId` | schedules |
| `/tasks/goals`, `/tasks/goals/$goalId` | goals |
| `/tasks/history` | history |

## Sidebar

`SidebarHeader` 任务 with a `plus` Menu (新建计划, 发起目标), then `ListRow variant="nav"`: 现在, 计划, 目标, 历史 (Now, Schedules, Goals, History) with counts. Below a separator the list for the section: on 现在 and 历史 a "只看" chip group; on 计划 a search field and schedule rows; on 目标 goal rows grouped 进行中 / 已结束, each with a `Meter` of model turns.

| Count | Source |
| --- | --- |
| 现在 | running, queued and waiting rows of Now |
| 计划 | `admin.schedules.list` with status `active` or `paused` |
| 目标 | `admin.goals.list` not terminal |

**P-TK-01** Source chips: 全部, 对话发起, 工作区发起, 目标发起 (All, From chats, From workspaces, From goals), filtering agent tasks by `ownerSurface` and goals by parent kind. The board's 计划触发 is omitted: a task does not record that a schedule started it ([GAP-11](README.md#backend-gaps)). `maintenance` tasks show under 全部 only.

On compact the four sections are a `SegmentedControl` under the header and rows are `ListRow variant="page"`.

## Now

Header 现在, meta "{running} 件在跑，{waiting} 件等你，接下来 24 小时有 {upcoming} 件" / "{running} running, {waiting} waiting for you, {upcoming} in the next 24 hours"; actions in priority order: 发起目标 (`primary`), 新建计划. `extra` is a filter Menu with today's status and driver filters; a `sessionId` search param shows a removable Chip.

| Group (`SectionBand`, count) | Rows | Source | Row end |
| --- | --- | --- | --- |
| 等你处理 Needs you | tasks `waiting_input`, goals `needs_attention` | `admin.tasks.list`, `admin.goals.list` | 去处理 / Open → the inbox item |
| 正在进行 In progress | tasks `running`, `queued`; goals `running`, `waiting`, `pending`, `paused`, `cancelling` | same | elapsed; "第 {n} / {max} 轮" for goals |
| 接下来 24 小时 Next 24 hours | active schedules with `nextRunAt` within 24 h | `admin.schedules.list({status:"active", limit:500})` | time and "{duration} 后" |
| 刚刚结束 Just finished | tasks and goals that ended within 24 h, five at most | same lists | time, or 重试 when `canRetry` |

**P-TK-02** A task row: StatusIcon, `toolName`, "{chat title}，{progress}" where the chat comes from `admin.chats.list` by `ownerSessionId` and progress is `progress.message` or "{current} / {total}". Schedule rows use title and "{targetSessionTitle}，{recurrence}". Empty groups are not rendered. The board's remaining-time estimate and queue position are omitted: neither is recorded.

**P-TK-03** Live: `agent_task.updated`, `goal.updated`, `schedule.changed` update rows in place; a row changing group moves after 1 s and never while focused.

### Task panel (`?taskId=`)

The panel title is the task's name and its button is `x` (close, clears `taskId`). Selecting a task opens the panel at every width, also when the panel was collapsed: a bottom sheet on compact. Compact rows carry the same actions as wide ones (去处理, 重试).

| Block | Content | Source |
| --- | --- | --- |
| media | first output image, 16:9 box | `admin.tasks.get` → `outputMediaIds` |
| state | StatusBadge, 已用 {duration}, `Meter` when `progress.total` | status, times, progress |
| actions | 停止 (ConfirmDialog, `agent_tasks_action_cancel`), 重试 (`canRetry`), 打开对话 | `admin.tasks.cancel`, `retry` |
| answer | the shared input card when `waiting_input`: the field takes its own row, 批准 or 发送 and 拒绝 stay together on the next | `admin.tasks.supplyInput` |
| facts | 来自 (chat), 完成后 (自动告诉对话 `auto_wake`, 下一轮带上 `inject_on_next_turn`, 不通知 `silent`), 用什么跑 (`agent_tasks_meta_driver` label and `serverId`), 影响 (只读, 可重复写入, 会改动), 截止 | task record |
| 过程 | `RunLedger` of task events | `admin.tasks.events` |
| 原始参数与输出 | Disclosure: `argsSummary` and the paged output with `agent_tasks_output_*`; error code and message; ids (external, parent) | `get`, `output` |

The board's 由谁发起 is omitted (GAP-11). A missing task: `agent_tasks_not_found`.

## Schedules

Header 计划, meta "{count} 个计划，{paused} 个已暂停" / "{count} schedules, {paused} paused", one action, 新建计划 (`primary`). Chips 全部, 即将执行, 已过期, 已暂停, 已完成 (`tasks_filter_*`). Rows: title, "{target}，{recurrence}", next run and "{duration} 后" or `tasks_when_overdue`. A group 需要留意 lists `failed` schedules first. Source `admin.schedules.list({limit:500})`.

**P-TK-04** Recurrence text, one formatter: once "一次"; interval "每 {duration}"; calendar "每天 {time}" or "每周{days} {time}".

### Schedule detail

Column max 848.

| Block | Content | Source (`admin.schedules.get`) |
| --- | --- | --- |
| header | title; "发到{target}，{action}" (由 Tsukaima 回答 `agent_turn`, 在工作区里做 `workspace_turn`, 只发提醒 `notify`); StatusBadge (meta); actions in priority order: 编辑, 暂停 or 恢复, 立即执行一次; then `overflow`: 复制, `tasks_open_session`, 取消计划 (`destructive`) | record |
| next | 下次执行 with absolute and relative time; the absolute time always includes the clock time (明天 08:00, 12月29日 08:00), here and in the lists | `nextRunAt` |
| last 7 days | seven day cells with the worst occurrence state of each day | `occurrences` |
| 做什么 | prompt, full | `prompt` |
| 规则 | `KeyValue` 重复, 时区, 错过了怎么办, 遵守免打扰, plus limits only when set (`maxRuns`, `maxAttempts`, `graceMs`, `flexWindowMs`, `cancelIfReplied`) | record |
| 执行历史 | `Table` 时间, 结果, 说明, 用时; 说明 is `error` or the trigger (手动, 补跑); a row with `messageId` links to the message | `occurrences` |

**P-TK-05** 立即执行一次 asks (ConfirmDialog, it can send to people): "现在执行「{title}」？" / "Run “{title}” now?", body "会立刻发到{target}，和到点执行一样。" / "It goes to {target} now, exactly like a scheduled run.", confirm 立即执行. `admin.schedules.runNow`.
**P-TK-06** Pause and resume run at once with undo. 取消计划 asks (`tasks_cancel_confirm`): `admin.schedules.cancel({scheduleId, confirm:true})` has no inverse.
**P-TK-07** 复制 opens the form prefilled; nothing is created until saved. The board's 说明 sentences with result text are not available: occurrences carry only errors.

### Schedule form

In the right panel (sheet on compact), title 新建计划 or 编辑计划. A draft surface: footer 取消, 创建计划 or `tasks_save`, `Ctrl S`.

| Field (zh / en) | Control | Writes |
| --- | --- | --- |
| 名称 / Title | Input, 200 | `title` (`tasks_title_label`) |
| 要做什么 / What to do | Textarea, 10 000 | `prompt` |
| 发到哪里 / Send to | Select with search | `targetSessionId` from `admin.sessions.search` (within its `limit` of 25, searching on the server); the value shows the chat or session title, never an id |
| 怎么做 / How | Select: the three actions above | `actionKind` |
| 什么时候 / When | Segmented 一次, 每隔一段, 每天, 每周 (Once, Every, Daily, Weekly) | `recurrence.kind` |
| 时间 (一次) | date and time Inputs | `at` |
| 每 {n} 分钟 | NumberInput ≥ 1 min; optional 结束于 | `everyMs`, `anchorAt`, `until` |
| 每天, 每周 | time, start date; weekday toggles for 每周 | `time`, `startDate`, `daysOfWeek` |
| preview | "接下来：{a}，{b}，{c}" | `admin.schedules.preview({count:3})` |
| Disclosure 错过、免打扰与时区, summary "{catchUp}，{quiet}" | 错过了怎么办: 跳过, 补最近一次, 全部补上; 遵守免打扰 Switch; 时区 Select | `catchUp`, `respectQuietHours`, `timeZone` |

**P-TK-08** Create through `admin.schedules.create`, edit through `update` (today's edit changes only title and prompt; the form now edits every field `update` accepts and disables the rest). `update` carries `recurrence` only when a 什么时候 field changed: saving a new title keeps the interval anchor, the end time and the next run. The success toast offers 立即执行一次. An invalid recurrence shows the preview error under the preview line and disables save. A new schedule opened from a chat has 发到哪里 filled (`?create=true&sessionId=`).

The board's 每月 and 自定义 are omitted: recurrence has no monthly or free rule ([GAP-12](README.md#backend-gaps)). 先试跑一次 is omitted: only a saved schedule can run.

## Goals

List: title, target (never `stage`), state, a `Meter` of model turns; groups 进行中, 已结束 (`goals_*` empty strings). On wide the list lives in the sidebar, which adds no second 发起目标 button beside the header menu, and `/tasks/goals` shows an empty selection with 发起目标. On compact `/tasks/goals` is the list itself.

### Goal form

`Dialog size="lg"` (sheet on compact), today's fields and strings: 目标 (`goals_field_objective`, ≤ 4000), title, adapter (`goals_adapter_device`, `goals_adapter_workflow`), mode (`goals_mode_bounded`, `goals_mode_open_ended`), target id, notebook (`goals_create_notebook_label`, key pattern error), max model turns (NumberInput, default 24). `admin.goals.create`, then navigate to the goal.

### Goal detail

| Region | Content |
| --- | --- |
| header | title; "目标 · {targetId}" ("目标" alone without a target); StatusBadge (ST-12, meta); actions in priority order: 暂停 or 继续 (`goals_action_pause` / `_resume`), 我来接管, 紧急停止 (`destructive`), panel toggle (P-SH-04); then `overflow`: 打开设备 (device goals, P-TK-13), 停止 (`destructive`) |
| main top | 进展: checklist as a row of cells (done, current, open) when `checklist` is not empty; `summary` text; `failureReason` in a `Banner tone="danger"` |
| main | `SegmentedControl` 过程 / 对话 (Steps / Transcript): `RunLedger` of `admin.goals.events({tail:true, limit:200})` with event types as words (the inbox's formatter), or `Transcript` of `sessionId` |
| composer | `SegmentedControl` 引导, 稍后说, 改目标 (`goals_control_steer`, `_follow_up`, `_update_objective`; change the message values), field, 发送: `admin.goals.send`; success removes only the text that was sent |
| panel 目标面板 | 目标说明 (objective, constraints); 预算; 记下的经验; facts; recovery |

**P-TK-09** 预算: `Meter` rows 模型轮次 (`usage.modelTurns` / `budget.maxModelTurns`), 用时 (`wallTimeMs` / `maxWallTimeMs`), 动作 (`actions` / `maxActions`), 费用 (only with `maxCostUsd`); 工具调用 is a plain number (never budgeted). The note under them follows `stopPolicy.onBudgetExhausted`: 用完任何一项都会暂停 / 标记为需要处理 / 结束. Fast-path counts and the fast-path model stay in the details, not above the steps. 我来接管 is the value of `goals_action_takeover`.

**P-TK-10** 记下的经验: with `notebookKey`, up to three `admin.memory.list({scope:"project", projectId:"goal-<key>"})` summaries and "全部 {count} 条" → `/library/memories?scope=project&projectId=goal-<key>` (the URL used today).

**P-TK-11** Facts: 在哪里执行 (`targetId`), 什么时候算完成 (`stopPolicy.mode`), 自动恢复 "已用 {attempts} 次，最多 {max} 次", capabilities, created and heartbeat times.

**P-TK-21** 自动恢复 appears once, as that fact row, and only when `stopPolicy.autoRecover.enabled` or a recovery record exists. While a record exists, 下次重试 and 最近原因 follow it as rows (`goals_recovery_*`); there is no second section.

**P-TK-22** `stage` is an internal code and is never shown. Goal text written by the model (`summary`, `failureReason`, lessons) is rendered as Markdown in the detail, and reduced to plain text where space is one or two lines: rows and the lessons list (two lines each). The failure banner's title is 需要你处理 or 目标失败 by status, and `failureReason` appears once, as its body. A goal under 等你处理 shows `failureReason` first.

**P-TK-12** 停止 and 紧急停止 confirm with today's text (`goals_action_stop_confirm`, `goals_action_emergency_stop_confirm`): a cancelled goal cannot restart. Pause, resume and takeover run at once; pause and resume undo each other. Terminal goals have no actions or composer.

**P-TK-13** The board's live device screen and 放大并接管 are omitted: the goal API has no frame source. For `adapterKind: "device"` the header's overflow menu links 打开设备 → `/plugins/device-control`. The step list keeps only the newest 200 (server retention); with more, a line says 只显示最近 200 步 / Showing the latest 200 steps.

## History

Header 历史. One list, newest first, grouped by day: finished agent tasks (`completed`, `failed`, `cancelled`, `timed_out`, `uncertain`) and terminal goals. Rows as Now, opening the same panel or goal page. Schedule runs stay in each schedule's detail. Each source loads 100; the footer says 只显示最近的记录 / Only recent records are shown when a source returned 100 ([GAP-13](README.md#backend-gaps)).

## States

| Situation | Behaviour |
| --- | --- |
| first-run empty | Now: "现在没有任务" / "Nothing is running" with 新建计划; schedules `tasks_empty_title`, `tasks_empty`; goals `goals_empty` with 发起目标; history "还没有结束的任务" / "Nothing has finished yet" |
| filtered empty | `tasks_no_results`, 清除筛选 / Clear filters |
| loading | `Skeleton` rows; panel and detail `text` |
| partial failure | each Now group and sidebar count fails alone: a row "这一组没加载出来" with 重试; `tasks_load_failed` for a whole list |
| disconnected | shell banner; actions disabled |
| leaving unsaved | schedule form, goal form and goal composer text are guarded |
| irreversible | cancel task, cancel schedule, stop goal, run now: ConfirmDialog |
| reversible | pause, resume: undo |
| saving, saved | form button loading, then the toast (`tasks_created`, `tasks_updated`) |

Long titles ellipsize in rows, wrap in detail headers up to two lines. Output and prompt scroll inside their box.

## Where today's features go

| Today | v2 |
| --- | --- |
| tasks tabs live, schedules | 现在, 计划 |
| live filters status, driver, session | Now filter Menu and Chip; history |
| task detail with events, output, cancel, retry, input | task panel |
| schedule sidebar search and filters | 计划 sidebar and chips |
| schedule create, edit, preview, pause, resume, run now, cancel, history | form and detail |
| goals list, create, detail, transcript, timeline, inspector, controls, steer bar, recovery | goals |

## Acceptance

| Id | Check |
| --- | --- |
| P-TK-14 | A task that starts, waits for input, is answered and finishes moves between Now groups without a reload. |
| P-TK-15 | Creating a weekly schedule shows three upcoming times that match its detail afterwards. |
| P-TK-16 | Pause then undo leaves the schedule active with the same next run. |
| P-TK-17 | Run now sends nothing before the dialog is confirmed. |
| P-TK-18 | Stopping a goal asks first; a paused goal can be resumed without asking. |
| P-TK-19 | Old URLs `/goals/$goalId` and `/tasks/$scheduleId` land on the new pages. |
| P-TK-20 | At 390 px the form, the ledger and the history table are usable without sideways page scrolling. |
