# Page: plugins

`/plugins`, `/plugins/$pluginId` (search `surface`, `panel`, `view`). Boards: `Plugins`, `PluginDetail`, `Device`. Rule ids `P-PL-`. Keys in backticks are existing messages (PG-07). Plugin copy stays in each plugin's catalog.

## List

No sidebar list; main column max 960. Header 插件, meta "{count} 个" plus "，{n} 个需要处理" / "{count} plugins, {n} need attention", `extra`: search (`plugins_search_placeholder`); one action, 重新扫描 / Reload (`admin.plugins.reload`).

| Element | Source (`admin.plugins.list`) |
| --- | --- |
| groups | today's `pluginGroup` and `plugins_group_*`, in today's order |
| card (min 280, radius 10) | icon tile 36, name, one line: `status.summary`, else the plugin's description |
| state | StatusBadge: `warning` `wait`, `error` `bad`, `ok` `on`, stale 状态过旧 (`plugins_status_stale`) `unknown`; disabled shows `Tag` 已停用 |
| pin | 固定到导航 / Pin to navigation, pressed when pinned; workbench plugins only (`plugins_pin`, `plugins_unpin`) |

**P-PL-01** The line under a name is what the plugin reports; the board's monthly counts appear only when a plugin's summary says them. A plugin with a problem sorts first inside its group. `?surface=channel` shows that group alone with a removable Chip.

## Plugin page

| Region | Content |
| --- | --- |
| sidebar | back link 全部插件 (`plugins_back_to_list`); the plugin's own sidebar when `sidebar.mode` is custom, else its panels as `ListRow variant="nav"`; 这个插件 (About) |
| header | name; meta version, kind (`plugins_kind_*`); StatusBadge (meta); `extra`: 启用 Switch; actions, both `overflow`, in this order: pin (`pressed` when pinned), 刷新状态 (`plugins_refresh_status`) |
| main | the active panel, column max 848 for forms, full width for `fullbleed` |
| About | today's status, metrics, details, capabilities, tools, RPC methods, providers, permissions, lifecycle failures and quarantine reason |
| config | declarative form from `configSchema`, draft with SaveBar; secrets show 已配置 (`plugins_config_configured`) and keep their value unless retyped; `admin.plugins.updateConfig` |

**P-PL-02** `setEnabled` applies at once with undo (`plugins_toggle_updated`). A disabled plugin keeps About and config; its panels show EmptyState "插件已停用" / "Plugin is off" with 启用.
**P-PL-03** Custom UI keeps today's warning dialog before it loads (`plugins_custom_ui_warning_title`), error boundary with retry (`plugins_panel_error`), and `rpc` through `admin.plugins.rpc`. An unknown id: `plugins_unknown`, `plugins_unknown_description`.
**P-PL-04** Install, uninstall, upgrade and downgrade have procedures but no screen today and none on the boards; they are not added.

## Plugin panels

Every panel keeps its fields, strings and RPC calls. The change is chrome: SDK components from the component layers, shared tokens, and these rules.

**P-PL-05** Sub-object lists (servers, agents, skills, profiles, hosts) use the sidebar with a StatusIcon per row; the header of the selected object carries the enable Switch in `extra` and its other actions as `overflow` actions, in the order the panel lists them today, delete last (`destructive`).
**P-PL-06** Deleting or revoking (server, skill, voice profile, machine token, saved host) asks with the SDK `ConfirmDialog`, naming the object; enabling, disabling and disconnecting a node run at once. Today these have no confirmation or undo.
**P-PL-07** Text or number forms are drafts with a SaveBar; switches apply at once.
**P-PL-08** The MCP board's tool list shows "{total} 个里开放了 {open} 个" and per-tool switches where the plugin already stores that; its 谁能用 rows appear only if the plugin already has the setting. No setting is invented in the restyle.

| Plugin | Panels to verify |
| --- | --- |
| onebot-napcat | connection settings and status |
| mcp | servers, tools, sign-in, task driver status |
| acp | agents, runtimes, sessions |
| skills | list, editor, learned skills |
| proactive-scheduler, image, video, media-understanding | settings and status |
| speech-generation | profiles, clip trimmer, tokens |
| device-control | below |

## Device

`/plugins/device-control`; rail label 设备 when pinned. Panels `overview`, `bridges`, `tokens`, `settings` keep their ids.

| Region | Wide | Compact |
| --- | --- | --- |
| sidebar 288 | devices with preview thumbnail, "{platform}，{state}"; 管理: 连接方式 (`bridges`), 访问令牌 (`tokens`), 安全边界 (`settings`) | list screen |
| header | device name; meta: who is acting, latency; actions in priority order: 我来接管 (`primary`), 全部急停 (`destructive`) | back, name; both stay visible as icons (C-PH-02) |
| stage | live viewer, contained, on `bg-sunk`; 实时 badge | full width |
| toolbar 56 | back, home, recents, type text, screenshot; 显示识别到的控件 Switch; pop out; fullscreen | scrolls sideways; pop out hidden |
| panel 344 正在做 | linked goal title with 打开目标, its latest steps; 接管之后; 分辨率, 帧率, 允许的应用 | sheet |

| Data | Source |
| --- | --- |
| devices, targets, events | plugin `snapshot` RPC |
| frames, latency, size | preview frame RPC |
| input, takeover | preview act and takeover RPCs, today's lease |
| goal and steps | `admin.goals.list({targetId})`, `admin.goals.events({tail:true, limit:20})` |

**P-PL-09** 全部急停 runs at once, with no dialog, and is reachable from every device screen; it toasts `emergency_stop_done`. It is never disabled by another pending action.
**P-PL-17** "Every device screen" includes the console window, full screen (the element put in full screen holds the button), the pop-out window and the floating viewer's title bar. The console is a `Dialog`: named, focus trapped, Escape closes it.

**P-PL-18** On compact, `/plugins/device-control` is the device list; a device opens its stage with back. 节点与事件 opens from the panel and the header overflow, not from the sidebar. The stage draws detected controls only, no grid.

**P-PL-10** The takeover text states only what the lease does: Tsukaima stops while you hold control, and control returns when you give it back or the lease ends. The board's "5 分钟后先问你" is omitted. Offline devices show `monitor-off` and last seen; no stale frame is presented as live.
**P-PL-11** Every control of today's overview (node list and disconnect, events, popup viewer, floating viewer, overlay, ADB pairing and connect, SSH and Waydroid, agent install command) stays reachable.

## States

| Situation | Behaviour |
| --- | --- |
| first-run empty | `plugins_empty`; device `empty_nodes_title` with 连接方式 |
| filtered empty | `plugins_no_matches` with 清除搜索 |
| loading | card and `form` skeletons; panel bundle Spinner |
| partial failure | one card's unknown status; a failed panel inside its boundary; frames failing keep the last one marked 画面已暂停 / Paused |
| disconnected | banner; switches and actions disabled, except 全部急停 which tries and reports failure |
| leaving unsaved | config and plugin drafts guarded |
| irreversible | P-PL-06 |
| reversible | enable, pin |
| saving, saved | SaveBar; `toast_settings_saved` |

Long plugin names and tool names ellipsize with a tooltip; descriptions clamp to two lines on cards.

## Where today's features go

List search, groups, surfaces and pinning → list. Detail overview, config, custom and declarative UI → plugin page. Device sidebar, panels, viewer and takeover → device. `sticker-meme` → [library](library.md#stickers).

## Acceptance

| Id | Check |
| --- | --- |
| P-PL-12 | Every panel of every installed plugin opens and `plugins.spec.ts` keeps its assertions. |
| P-PL-13 | Disable then undo restores the plugin and its pinned state. |
| P-PL-14 | A secret left untouched survives a config save. |
| P-PL-15 | A crashing plugin panel leaves the shell usable. |
| P-PL-16 | 全部急停 needs one click from the device page at any width. |
