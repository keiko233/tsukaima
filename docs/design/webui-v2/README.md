# WebUI v2 specification

Binding design for the Tsukaima WebUI, the shared UI package, the plugin SDK UI and plugin panels. Decision record: [ADR 0021](../../adrs/0021-webui-v2-design-system-and-ia.md). Status: approved, being implemented as a stack of pull requests.

## How to use this spec

| File | Read it for | Rule ids |
| --- | --- | --- |
| this file | principles, interaction rules, status words, IA, routes, shortcuts | `PR-` `SAVE-` `CONF-` `UNDO-` `ERR-` `CP-` `ST-` `IA-` `RT-` `KB-` |
| [foundations.md](foundations.md) | tokens, type, sizes, layout, motion, drift checks | `F-` |
| [components.md](components.md) | shared component rules, ownership, what gets deleted | `C-GEN-` `C-MIG-` |
| [components-controls.md](components-controls.md) | buttons and form controls | `C-BTN-` … |
| [components-overlays.md](components-overlays.md) | dialogs, menus, toasts, save bar, palette | `C-DLG-` … |
| [components-content.md](components-content.md) | status, headers, rows, groups, run ledger, states | `C-STS-` … |
| [pages/](pages/README.md) | one screen or screen family per file, data bindings, build split, backend gaps | `PG-` `GAP-` `P-*-` |

1. Read this file, foundations, the component files you use, then your page file.
2. Visual boards are kept outside the repository and are identified by name (for example `SettingsPolicy`, `MInbox`). The boards show structure and appearance with synthetic sample data.
3. A spec may deviate from a board on purpose; it says so where it does. A board and spec disagreement that is not listed as a deliberate deviation is not the implementer's to decide: report it in the pull request and to the design owner, and do not silently pick one. Until it is answered, build what the spec says. When the backend cannot provide something a board shows, keep the structure, omit that part, and report it. Never render sample data or a control that does nothing.
4. Reviews cite rule ids. A rule changes only by a pull request that edits this spec.

## Principles

| Id | Rule |
| --- | --- |
| PR-01 | Quiet base; colour means state. Blue: running or selected. Green: done or connected. Amber: waiting on the operator or unsure. Red: failed or irreversible. No decorative colour. |
| PR-02 | Every account of agent work uses the run ledger ([C-LDG-01](components-content.md#runledger)). |
| PR-03 | Every state uses the status vocabulary below. |
| PR-04 | Anything waiting on the operator appears in the Inbox and also where it happened. |
| PR-05 | One level of bordered container. No card inside a card. |
| PR-06 | Every visible control works and every visible number is real. Unavailable capability is absent, or disabled with a stated reason when the operator can fix it. |
| PR-07 | Colour never carries meaning alone: pair it with an icon or text. |
| PR-08 | A failure replaces only the block that failed. Loaded content stays. |
| PR-09 | Show defaults and the few common settings; collapse the rest. Show seconds and counts, never milliseconds or raw keys. |
| PR-10 | Chats and workspaces stay visibly different: a chat with an external surface is read-only with a footer that says so; only workspace sessions have a composer. |

## Saving

| Id | Rule |
| --- | --- |
| SAVE-01 | A surface is either **immediate** or **draft**. Immediate: no save bar; every control applies on change. Draft: has a [SaveBar](components-overlays.md#savebar); edits apply only on save. |
| SAVE-02 | A `Switch` applies immediately on every surface, draft surfaces included. |
| SAVE-03 | A surface with any text, number or multi-line field is draft. All its non-switch controls (select, segmented, chips) join the draft. |
| SAVE-04 | An immediate change shows "saving", then "saved" next to the control or in the page header, and reverts the control with an error toast if it fails. |
| SAVE-05 | The save bar states how many items changed and, when the change reaches other objects, how many ("2 项未保存，会影响 11 个会话" / "2 unsaved, affects 11 sessions"). |
| SAVE-06 | Save is disabled while any field is invalid; the field says why. |
| SAVE-07 | Leaving a dirty draft (route, tab, panel, window close) is guarded by [UnsavedChangesGuard](components-overlays.md#unsavedchangesguard). |
| SAVE-08 | A failed save keeps the draft and the bar, and shows the error. |

## Confirm and undo

| Id | Rule |
| --- | --- |
| UNDO-01 | A reversible action runs at once and shows a toast with **撤销 / Undo** for 8 s; hover or focus pauses the timer. No confirmation dialog. |
| UNDO-02 | Undo calls a real inverse operation on the server. Delaying the original action in the browser is not allowed. If there is no inverse, the action is irreversible. |
| CONF-01 | Only irreversible actions, and actions that reach outside this server (approve, reject, send, upgrade, restart), ask for confirmation, using [ConfirmDialog](components-overlays.md#confirmdialog). A detail view that shows the target and the effect next to the buttons counts as that confirmation for actions that stay on this server. |
| CONF-02 | The title names the object; the body says what is lost, with counts, and what is unaffected; the confirm button repeats the verb and noun. |
| CONF-03 | When a reversible alternative exists (archive instead of delete), offer it as the second button. |
| CONF-04 | Privileged or destructive actions go through the existing audit surface. The UI adds no other path. |

## Errors, loading and offline

Every screen handles these nine situations (board `States`): first-run empty, filtered empty, loading, partial failure, disconnected, leaving unsaved, irreversible action, reversible action, saving/saved.

| Id | Rule |
| --- | --- |
| ERR-01 | A failed query renders [ErrorState](components-content.md#errorstate) with Retry in place of that block only. |
| ERR-02 | A failed action shows an error toast that names the action and keeps the operator's input. |
| ERR-03 | Field errors render under the field, not in a toast. |
| ERR-04 | Disconnected: a warning [Banner](components-content.md#banner) "连接断开，正在重连" / "Disconnected, reconnecting" with "现在重试" / "Retry now"; the body says "内容停在 {time}。你写的草稿都还在，连上后可以继续。" / "Content is from {time}. Your drafts are kept; continue once reconnected."; send and save are disabled. |
| ERR-05 | An external side effect with an unknown outcome is shown as `uncertain` and is never retried automatically. |
| ERR-06 | Loading uses [Skeleton](components-content.md#skeleton-and-spinner) shaped like the result. A spinner is only for a control or a row that is already on screen. |
| ERR-07 | First-run empty explains what the thing is and offers the action that creates one. Filtered empty names the filter and offers "清除筛选" / "Clear filters". |

## Copy

| Id | Rule |
| --- | --- |
| CP-01 | Buttons are verb + object: "删除会话" / "Delete session", "允许并继续" / "Allow and continue". Never 确定, 提交, 是 / OK, Submit, Yes. |
| CP-02 | All copy lives in `apps/web/messages/en.json` and `zh-cn.json` (plugin copy in the plugin catalog). No literal UI strings in components. |
| CP-03 | Quote object names with 「」 in zh-CN and “ ” in en. Chinese copy uses full-width punctuation. |
| CP-04 | Time: `HH:mm` today; "昨天" / "Yesterday"; weekday within 7 days; else "12 月 3 日" / "Dec 3". Hover shows the full timestamp. |
| CP-05 | Durations: "18 秒" / "18s", "9 分 22 秒" / "9m 22s"; a live timer is `m:ss`. |
| CP-06 | Plain words. No internal ids, enum values or config keys as labels. |

## Status vocabulary

| Id | State key | zh-CN | en | Lucide icon | Colour tokens |
| --- | --- | --- | --- | --- | --- |
| ST-01 | `run` | 进行中 | Running | `loader-circle` (rotates) | `accent-ink` on `accent-soft` |
| ST-02 | `wait` | 等你处理 | Needs you | `hand` | `warning` on `warning-soft` |
| ST-03 | `ok` | 已完成 | Done | `check` | `success` on `success-soft` |
| ST-04 | `bad` | 失败 | Failed | `x` | `destructive` on `destructive-soft` |
| ST-05 | `pause` | 已暂停 | Paused | `pause` | `muted-foreground` on `sunk` |
| ST-06 | `queue` | 排队中 | Queued | `clock` | `muted-foreground` on `sunk` |
| ST-07 | `plan` | 待执行 | Scheduled | `calendar-clock` | `muted-foreground` on `sunk` |
| ST-08 | `off` | 已取消 | Cancelled | `ban` | `muted-foreground` on `sunk` |
| ST-09 | `unknown` | 结果不确定 | Uncertain | `circle-help` | `warning` on `warning-soft` |
| ST-10 | `on` | 已连接 | Connected | `check` | `success` on `success-soft` |

**ST-11** The state decides icon and colour. The label defaults to the word above; a caller may pass a more specific one ("2 个失败", "1 台在线", "等了 3 分钟", "已跳过") but never a synonym of another state's word.

**ST-12** Backend values map as follows. The mapping lives in one WebUI module; pages do not re-map.

| Source (`packages/contracts`) | run | wait | ok / on | bad | pause | queue | plan | off | unknown |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Goal status | running, waiting, cancelling | needs_attention | completed | failed | paused | pending | | cancelled | |
| Agent task status | running | waiting_input | completed | failed, timed_out | | queued | | cancelled | uncertain |
| Schedule status | | | completed | failed | paused | | active | cancelled | |
| Schedule occurrence | claimed, running | | succeeded | failed | | pending | | cancelled, skipped | uncertain |
| Workspace task | in_progress, deploying | awaiting_approval | completed | failed | | pending, approved | | cancelled | |
| Run segment | running | | completed, steered | failed | interrupted | | | suppressed | |
| Sub-agent link | active | paused_awaiting_user | completed | failed | | waiting_for_parent | | cancelled | |
| Contact request | | pending | approved | failed | | | | rejected | uncertain |
| Upgrade record | running, merging, restarting | ready | completed | failed | | | | cancelled | |
| MCP server | connecting | auth_required | connected (`on`) | error | | | | disconnected | |
| Server health | starting | | ready (`on`) | failed | maintenance | | | | degraded |
| Plugin status level | | warning | ok (`on`) | error | | | | | unknown |
| Message delivery | | | | failed | | pending | | | uncertain |

**ST-13** `received`, `accepted`, `sent`, an `active` memory, an unknown plugin level on a plugin that reports nothing, and a disabled plugin show no badge. A pending memory is `wait`; rejected, expired and revoked memories are `off` with their own label.

**ST-14** Specific labels used by that mapping:

| Backend value | zh-CN | en |
| --- | --- | --- |
| occurrence `skipped` | 已跳过 | Skipped |
| task `timed_out` | 已超时 | Timed out |
| request `rejected`, memory `rejected` | 已拒绝 | Rejected |
| run segment `interrupted` | 已中断 | Interrupted |
| memory `expired` | 已过期 | Expired |
| memory `revoked` | 已撤销 | Revoked |
| health `degraded` | 部分异常 | Degraded |
| health `maintenance` | 维护中 | Maintenance |
| MCP `auth_required` | 需要登录 | Sign-in needed |
| MCP `disconnected` | 已断开 | Disconnected |

## Information architecture

### Destinations

| Id | Rule |
| --- | --- |
| IA-01 | Six fixed destinations, in this order, each with an icon and a label: 待处理 Inbox (`inbox`), 对话 Chats (`message-square`), 工作区 Workspace (`square-terminal`), 任务 Tasks (`list-checks`), 资料库 Library (`images`), 联系人 Contacts (`users`). |
| IA-02 | Above them: the logo (home) and search (`search`, "搜索或执行命令" / "Search or run a command"). |
| IA-03 | Pinned to the bottom: pinned plugins in the operator's order, 插件 Plugins (`blocks`), 设置 Settings (`settings`). A device-control plugin appears here only because the operator pinned it; it is not a fixed destination. |
| IA-04 | A destination or sidebar entry whose data or backend does not exist is not rendered. |
| IA-05 | The Inbox badge counts items waiting on the operator (blocking a run or able to wait); hidden at 0; "99+" above 99. No other destination has a badge. |
| IA-06 | Global logs are a dock toggled by `Ctrl` + backquote or the Settings entry 日志 Logs. Not a destination. |

### Desktop rail (board `Main`)

**IA-07** `nav` labelled "主导航" / "Main navigation", width 64, `bg-rail`, padding 12 block, gap 4. Items 56 × 52, radius 8, icon 20, label `text-xs` 500 with no inline padding and never truncated (the English rail label of 工作区 is "Work", with "Workspace" as tooltip and accessible name; the tab bar says "Workspace"); search is 56 × 44 without a label. Active: `bg-card text-accent-ink shadow-raised` with `aria-current="page"`; inactive `text-muted-foreground`, hover `bg-hover`. Badge: height 18, min-width 18, pill, `bg-warning text-background`, `text-xs` 600 tabular, top-right. The rail scrolls by itself on short windows.

### Mobile tab bar and More (boards `MInbox`, `MMore`)

**IA-08** Below 768 px the rail becomes a bottom bar with five items: 待处理, 对话, 工作区, 任务, 更多 More (`menu`). `bg-sidebar`, top border, items 48 high with icon 22 and `text-xs` 500 label, active `text-accent-ink`; bottom padding `max(20px, env(safe-area-inset-bottom))`. It stays on detail screens and hides while the software keyboard is open.

**IA-09** More is a page at `/more` (desktop redirects to `/`), in this order:

| Entry | zh-CN subtitle | en subtitle |
| --- | --- | --- |
| Search field "搜索或执行命令" / "Search or run a command" | | opens the palette |
| 资料库 Library | 媒体、表情包、记忆 | Media, stickers, memories |
| 联系人 Contacts | {count} 个新请求 | {count} new requests |
| each pinned plugin | from the plugin status | from the plugin status |
| 插件 Plugins | {count} 个需要处理 | {count} need attention |
| 设置 Settings | 模型、会话默认值、人设 | Models, session defaults, personas |
| *(8 px `bg-sunk` divider)* | | |
| 日志 Logs | | opens the dock full screen |
| 外观 Appearance: 跟随系统 / 浅 / 深 | | System / Light / Dark |
| 退出登录 Sign out | | |

A subtitle with a zero count is omitted.

### Sections

| Id | Destination | Sidebar (288) | Main | Right panel (344) |
| --- | --- | --- | --- | --- |
| IA-10 | Inbox | filter chips; groups 卡住了运行 Blocking a run, 可以稍后 Can wait, 今天处理过 Handled today | one item with its action | none |
| IA-11 | Chats | search, 活跃 / 已归档 (Active / Archived), chat tree | transcript, read-only footer for external chats | 会话面板 Session panel: 概况 Overview, 行为 Behaviour, 关联 Related (replaces seven tabs) |
| IA-12 | Workspace | search, 进行中 / 可以合并 / 已结束 (Active / Ready to merge / Finished) | run ledger, queue, composer; change review | 进度 Progress, 改动 Changes, 行为 Behaviour, 关联 Related |
| IA-13 | Tasks | 现在 Now, 计划 Schedules, 目标 Goals, 历史 History; source filters | list, schedule detail or goal | task detail or goal panel |
| IA-14 | Library | 媒体: 全部媒体, 收藏, 表情包, 设备截图; 记忆: 全部记忆, 等待审核; storage meter | grid, sticker library or memory list | sticker or media detail |
| IA-15 | Contacts | search, 全部 / 人 / 群, 新请求, 群, 人 | person, group or request | none |
| IA-16 | Plugins | none on the list; inside a plugin, the plugin's own list with "全部插件 / All plugins" back link | grouped list or plugin panel | plugin-defined |
| IA-17 | Settings | search; Tsukaima: 模型 Models, 会话默认值 Session defaults, 人设与提示词 Personas and prompts, 工具与压缩 Tools and compression; 系统 System: 更新与维护 Updates and maintenance, 日志 Logs; 这台浏览器 This browser: 外观与语言 Appearance and language, 退出登录 Sign out | one settings page | optional preview |

**IA-18** Server settings (including log level) live under Tsukaima or System. Browser preferences (theme, language, run ledger default) live under This browser.

**IA-19** Below 768 px a section shows its sidebar as the list screen and its main as a pushed detail screen with a back button ([P-SH-29](pages/shell.md#rail-and-tab-bar)); the right panel is a bottom sheet opened from the header. From 768 to 1199 px the right panel is closed by default and opens as a drawer.

## Routes

Derived from `apps/web/src/routes`. **RT-01** Every old URL keeps working through a `beforeLoad` redirect with `replace: true`. **RT-02** Redirects carry path params and recognised search params. **RT-03** Plugin and server code link to the new URLs.

| Current | v2 | Note |
| --- | --- | --- |
| `/login` | `/login` | unchanged |
| `/` | `/` | Chats; still the landing page |
| `/chat/$sessionId` | `/chat/$sessionId` | goal sessions still hand over to the goal page |
| — | `/inbox`, `/inbox/$itemId` | new; search `kind` |
| — | `/more` | new, mobile only |
| `/workspace`, `/workspace/$sessionId` | same | change review is search `view=changes`, `file` |
| `/tasks` | `/tasks` | Now; keeps `sessionId`, `status`, `driver`, `taskId` |
| `/tasks?tab=live` | `/tasks` | |
| `/tasks?tab=schedules` | `/tasks/schedules` | |
| `/tasks/$scheduleId` | `/tasks/schedules/$scheduleId` | |
| — | `/tasks/history` | new |
| `/goals` | `/tasks/goals` | |
| `/goals/$goalId` | `/tasks/goals/$goalId` | |
| `/memories` | `/library/memories` | keeps `projectId`, `scope`, `status` |
| — | `/library` → `/library/media`, `/library/media/$mediaId` | new; data from `admin.media` (`list`, `facets`, `get`); search as the [library page](pages/library.md) lists it |
| `/plugins/sticker-meme` | `/library/stickers` | keeps `panel`, `view` |
| `/users` | `/contacts?filter=people` | |
| `/users/$userId` | `/contacts/people/$userId` | |
| `/groups` | `/contacts?filter=groups` | |
| `/groups/$groupId` | `/contacts/groups/$groupId` | |
| `/requests` | `/inbox?kind=request` | |
| `/requests/$requestId` | `/contacts/requests/$requestId` | |
| — | `/contacts` | new |
| `/plugins`, `/plugins/$pluginId` | same | keeps `surface`, `panel`, `view` |
| `/settings` | `/settings/models` | from 768 px; below, the settings list (P-SE-02) |
| `/settings/general` | `/settings/appearance` | log level moves to `/settings/system` |
| `/settings/models` | `/settings/models` | |
| — | `/settings/models/providers/$providerId` | new: provider editor |
| `/settings/policies` | `/settings/sessions` | tool compression moves to `/settings/tools` |
| `/settings/prompts` | `/settings/personas` | |
| `/settings/tools` | `/settings/tools` | becomes a real page (was a redirect) |
| `/settings/upgrades` | `/settings/system` | |
| `/settings/maintenance` | `/settings/system` | |
| `/settings/channels` | `/plugins?surface=channel` | unchanged redirect |
| `/settings/memories` | `/library/memories` | |
| `/settings/plugins`, `/settings/plugins/$pluginId` | `/plugins`, `/plugins/$pluginId` | unchanged redirects |
| — | `/dev/components` | new: component gallery, not in navigation |

A route moves as soon as its target can show an existing page, and no layer of the stack redirects to a page that does not exist. The shell layer moves those routes ([P-SH-06](pages/shell.md#frames)); the rest arrive with their page.

## Keyboard shortcuts

`Ctrl` means `⌘` on macOS as well.

| Id | Keys | Where | Action |
| --- | --- | --- | --- |
| KB-01 | `Ctrl K` | anywhere | open the command palette; with a palette result highlighted, open its actions |
| KB-02 | ``Ctrl ` `` | anywhere | toggle the log dock |
| KB-03 | `Esc` | overlays | close the top layer. Never stops a run |
| KB-04 | `Enter` / `Shift Enter` | composer | send (queue while running) / new line |
| KB-05 | `Ctrl Enter` | composer, while running | steer (插话) |
| KB-06 | `Ctrl S` | draft surface | save |
| KB-07 | `A` / `D` / `J` | Inbox | allow / deny / next item |
| KB-08 | `↑` `↓`, `Enter` | lists, menus, palette | move, activate |
| KB-09 | `←` `→` | focused resize handle | resize by 16 px |

**KB-10** Single-letter shortcuts act once per press: the repeated `keydown` of a held key is ignored. They are inactive while focus is in a text field or any other form control (select, combobox, radio, checkbox, switch, slider, number field, listbox), while a dialog or menu is open, or while a modifier is held. **KB-11** `Enter` is ignored while an input method is composing. **KB-12** A shortcut shown in the UI uses [Kbd](components-content.md#kbd) and every shortcut action also has a visible control.

**KB-13** Queue, steer, follow-up and interrupt keep their existing meaning in the shared conversation services; the UI only calls them.
