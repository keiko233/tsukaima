# Page: shell

Rail, section frames, mobile navigation, More, command palette, log dock, login, connection state. Boards: `Main`, `Structure`, `Palette`, `Login`, `MMore`, `MChats`, `MInbox`. IA and shortcuts: [README](../README.md#information-architecture). Rule ids `P-SH-`.

The shell is its own layer and lands before every page layer. Pages not yet redesigned keep working inside it.

## Frames

| Region | Wide (≥ 1200) | Medium (768–1199) | Compact (< 768) |
| --- | --- | --- | --- |
| Rail | 64 | 64 | bottom tab bar |
| Sidebar | 288, resizable 240–380 | same | full-width list screen |
| Main | rest | rest | pushed detail screen |
| Right panel | docked 344, resizable 304–480 | drawer, 344 | bottom sheet |
| Log dock | bottom, from the rail edge | same | full screen |

**P-SH-01** The root is `h-dvh overflow-clip`; only panes scroll. Sidebar `bg-sidebar` with a right border; main `bg-background`; panel `bg-sidebar` with a left border.

**P-SH-02** Frames live in `apps/web/src/routes/_modules/shell/`: `app-frame.tsx`, `app-rail.tsx`, `tab-bar.tsx`, `sidebar-frame.tsx`, `inspector-frame.tsx`, `log-dock.tsx`, `connection-banner.tsx`. Page headers use [PageHeader](../components-content.md#pageheader).

**P-SH-03** Each destination is one file, `shell/destinations/<id>.tsx`, so page layers change only their own:

```ts
interface Destination {
	id: "inbox" | "chats" | "workspace" | "tasks" | "library" | "contacts" | "plugins" | "settings";
	icon: LucideIcon;
	label: () => string;
	to: LinkOptions;
	match: (pathname: string) => boolean;
	isDetail: (pathname: string) => boolean; // compact: show main instead of the sidebar
	Sidebar?: ComponentType<{ onNavigate: () => void }>;
	useBadge?: () => number; // inbox only (IA-05)
}
```

**P-SH-04** A page renders its right panel as `<Inspector title actions>`; `inspector-frame.tsx` decides docked, drawer or sheet, adds the `panel-right` toggle to the page header, and keeps open state per destination (`tsukaima.webui.panel.<id>.v1`, open by default when wide). Widths are stored as `tsukaima.webui.sidebar-width.v3` and `tsukaima.webui.inspector-width.v1`.

**P-SH-05** Until a page layer replaces it, a destination shows the existing page: 待处理 the pending requests list, 资料库 the memories page, 联系人 the users and groups lists with a segmented switch, 任务 the existing tasks, schedules and goals screens behind a section switch in its sidebar. No empty stubs.

**P-SH-06** The shell layer moves every route in the [route table](../README.md#routes) whose target can show an existing page, and adds the redirects. Server and plugin code that builds old links is updated in the same layer.

## Rail and tab bar

Exactly [IA-01…08](../README.md#information-architecture). Additions:

**P-SH-07** The logo is 32 square, links to `/`, name "Tsukaima". The search button's tooltip is "搜索（Ctrl K）" / "Search (Ctrl K)".
**P-SH-08** A pinned plugin's label is one line with ellipsis and a tooltip with the full name. `device-control` uses the short label 设备 / Devices; other plugins use their name. Pins and order come from `lib/pinned-plugins.ts`; only enabled plugins appear.
**P-SH-09** The overdue dot on Tasks, the dot on pinned plugins, the terminal button and the "more" popover are removed. Overdue schedules show on the Tasks page.
**P-SH-10** While a badge or plugin query is loading or has failed, the rail shows the fixed destinations without badge or pins. Navigation never waits for data.

## More (`/more`, compact)

**P-SH-11** Rows per [IA-09](../README.md#information-architecture), `ListRow variant="page"` with a 32 icon tile and `chevron-right`; 外观 is a SegmentedControl "跟随系统 / 浅 / 深" (System / Light / Dark). Title "更多" / "More" at `text-xl`.

| Row value | Source |
| --- | --- |
| "{count} 个新请求" | `admin.requests.list({status:"pending"})` length |
| "{count} 个需要处理" | `admin.plugins.list`: enabled, `status.level` `warning` or `error` |
| device row subtitle | that plugin's `status.summary` |
| theme | browser preference (F-COL-07) |
| 退出登录 | `authClient.signOut`, then `/login` |

## Command palette

[CommandPalette](../components-overlays.md#commandpalette) opened by the rail search button, `Ctrl K`, the search IconButton in compact list headers, and the More search field. Data providers: `routes/_modules/palette/providers/<group>.ts`, one per group.

**P-SH-12** Groups in this order. Contacts has no filter chip and shows only under 全部.

| Group | Source and match | Row detail | Opens | Max |
| --- | --- | --- | --- | --- |
| 对话 Chats | `admin.sessions.search({query, limit:8})`; with no query, the 6 it returns by default | "{sessionTitle}，{time}"; title `chatTitle`; icon `message-square`, or `square-terminal` for `kind` `workspace` | `/workspace/$id` for workspace, else `/chat/$id` | 8 |
| 联系人 Contacts | `admin.users.list`, `admin.groups.list`, filtered on name in the browser | "人" / "群，{count} 人" | the contact | 5 |
| 任务与目标 Tasks and goals | `admin.schedules.list({limit:500})`, `admin.goals.list({limit:200})`, filtered on title | schedule: "{next run}，{targetSessionTitle}"; goal: "{status}，{updated}" | detail page | 5 |
| 设置 Settings | static index of settings pages and group titles | section name | that page | 5 |
| 资料库 Library | `admin.media.list({query, limit:5})` (matches the prompt) | "{kind}，{time}"; title is the first 40 characters of `latestOrigin.prompt`, else the kind | media detail | 5 |
| 命令 Commands | below, filtered on label | context | runs | all |

**P-SH-13** Queries are debounced 150 ms; earlier results stay while loading. A failed group shows one row "这一组没加载出来" / "Could not load this group" with 重试; other groups work. Library and media rows are omitted until the library page exists (IA-04).

| Command | zh-CN | en | Calls | Listed when |
| --- | --- | --- | --- | --- |
| new chat | 新建本地对话 | New local chat | existing new-chat dialog, `admin.chats.createLocal` | always |
| new workspace | 新建工作区会话 | New workspace session | `admin.workspace.create` | always |
| new schedule | 新建计划，发到「{chat}」 | New schedule for “{chat}” | schedule form with `sessionId` | a session is open; else "新建计划" / "New schedule" |
| new goal | 新建目标 | New goal | goal form | always |
| pause schedules | 暂停「{chat}」的所有计划 | Pause all schedules in “{chat}” | `admin.schedules.pause` for each active one; undo `resume` for the same ids | the open session has active schedules; detail "{count} 个计划" |
| logs | 打开日志 / 关闭日志 | Open logs / Close logs | dock | always |
| theme | 外观：跟随系统 / 浅 / 深 | Appearance: System / Light / Dark | preference | the two not in use |
| sign out | 退出登录 | Sign out | `authClient.signOut` | always |

**P-SH-14** `Ctrl K` on a highlighted result opens a Menu of its actions:

| Result | Actions (zh / en) | Calls |
| --- | --- | --- |
| chat | 打开 Open; 归档 Archive | `admin.sessions.update({status:"archived"})`, undo `"active"` |
| schedule | 打开; 暂停 Pause or 恢复 Resume; 立即运行 Run now | `pause`, `resume` (undo each other); `runNow` behind ConfirmDialog |
| goal | 打开; 暂停 or 继续 Resume | `admin.goals.pause`, `resume` |
| media | 打开; 收藏 Favorite or 取消收藏 Remove favorite | `admin.media.setFavorite` |

## Log dock

**P-SH-15** A bottom panel, `bg-sidebar`, top border, `shadow-floating`, not modal; height 340 by default, 200 to 80 % of the viewport, stored under the existing key; 5 px resize handle (`↑` `↓` by 24). Toggled by ``Ctrl ` ``, the palette, More, and Settings. `Esc` closes it when focus is inside.

**P-SH-16** Header 48: title 日志 / Logs, `Kbd`, stream state only when not live, search Input `sm`, level Select `sm`, 自动跟随 toggle Button `sm` (`aria-pressed`), clear IconButton, close IconButton. Footer 28, `text-xs muted-foreground`: retained count and filtered count. Body: the existing `log-terminal.tsx` following the theme (no forced dark block).

| Element | Source |
| --- | --- |
| entries, capacity, state | `/events/logs` stream (`lib/use-log-stream.ts`) |
| clear | `admin.diagnostics.clearLogs` behind ConfirmDialog (irreversible) |

| String | zh-CN | en |
| --- | --- | --- |
| stream connecting / reconnecting | 连接中 / 重连中 | Connecting / Reconnecting |
| search label | 搜索日志 | Search logs |
| levels | 全部级别 | All levels |
| follow | 自动跟随 | Follow |
| empty | 当前视图没有日志。 | No log entries match this view. |
| footer | 已保留 {count} / {capacity} 条；当前筛选匹配 {matched} 条 | Retained {count} of {capacity}; {matched} match |
| clear title | 清空日志？ | Clear the logs? |
| clear body | 服务器缓冲的 {count} 条日志会被移除，无法恢复。审计记录不受影响。 | {count} buffered entries are removed and cannot be restored. Audit records are unaffected. |
| clear confirm | 清空日志 | Clear logs |

## Connection state

**P-SH-17** When the event stream has been in error for 3 s, a `Banner tone="warning" variant="bar"` sits at the top of the content area ([ERR-04](../README.md#errors-loading-and-offline)) with "现在重试" (reopens the stream). `{time}` is the last event's time. Save, send and every action button are disabled through one `useConnection()` flag from `lib/use-event-stream.ts`; reading and drafting still work. The banner leaves on the next `snapshot` event.

**P-SH-18** Before the session is known, the screen is a centred Spinner named "正在加载" / "Loading".

## Login (`/login`)

**P-SH-19** `bg-sidebar` page, centred column `min(360px, 100%)` with padding 24, blocks 24 apart: logo 48 (radius 10), `h1` `text-2xl` 600, subtitle `text-base muted-foreground`; two Fields 16 apart; full-width primary button; footnote `text-xs muted-foreground`. Fields and button are 44 high. Scrolls on short windows.

| String | zh-CN | en |
| --- | --- | --- |
| title | 登录 Tsukaima | Sign in to Tsukaima |
| subtitle | 用这台服务器的管理员账号 | Use this server's administrator account |
| fields | 用户名 / 密码 | Username / Password |
| button, pending | 登录 (loading) | Sign in (loading) |
| wrong credentials | 用户名或密码不正确。 | Invalid username or password. |
| rate limited | 尝试次数过多，请稍后再试。 | Too many attempts. Try again shortly. |
| other failure | 登录失败，请查看服务器日志。 | Sign-in failed. Check the server logs. |
| footnote | 忘记密码需要在服务器上重置。 | A forgotten password has to be reset on the server. |
| not configured | 尚未配置管理员。请设置 TSUKAIMA_ADMIN_USERNAME 与 TSUKAIMA_ADMIN_PASSWORD（密码至少 8 个字符）后重启服务器。 | No administrator is configured yet. Set TSUKAIMA_ADMIN_USERNAME and TSUKAIMA_ADMIN_PASSWORD (at least 8 characters), then restart the server. |

**P-SH-20** The error sits under the password field with `circle-alert`, `role="alert"`; both values are kept. The button is disabled while either field is empty. The not-configured text replaces the form (`auth.status.configured === false`). The board's "还可以再试 4 次" is omitted: the server does not report remaining attempts.

## Where today's features go

| Today | v2 |
| --- | --- |
| rail: Users, Groups, Requests | 联系人; pending requests in 待处理 |
| rail: Goals, Tasks | 任务 |
| rail: Memories | 资料库 |
| rail: terminal button | palette, Settings, ``Ctrl ` `` |
| more popover: theme | More, Settings › 这台浏览器, palette |
| more popover: sign out, "signed in as" | More, Settings › 这台浏览器, palette |
| mobile tab: Plugins | More |
| sidebar resize, pinned plugins, plugin overlays | unchanged behaviour |

## Acceptance

| Id | Check |
| --- | --- |
| P-SH-21 | Every old URL in the route table lands on its new URL with params preserved. |
| P-SH-22 | At 390 px every destination reachable on desktop is reachable from the tabs or More, and no screen scrolls sideways. |
| P-SH-23 | Palette works with keyboard only: open, filter, move, run, `Esc` returns focus to the opener. |
| P-SH-24 | At 1280 × 320 the rail scrolls by itself and the shell does not move. |
| P-SH-25 | A dirty draft blocks rail, palette and tab navigation through the unsaved dialog. |
| P-SH-26 | Stopping the server shows the banner and disables actions; restarting it removes the banner without a reload. |
