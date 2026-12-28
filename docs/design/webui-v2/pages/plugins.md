# Page: plugins

`/plugins`, `/plugins/$pluginId` (search `surface`, `panel`, `view`). Boards: `Plugins`, `PluginDetail`, `Device`. Rule ids `P-PL-`. Keys in backticks are existing messages (PG-07). Plugin copy stays in each plugin's catalog.

## List

No sidebar list; main column max 960. Header 插件, meta "{count} 个" plus "，{n} 个需要处理" / "{count} plugins, {n} need attention", `extra`: search (`plugins_search_placeholder`); one action, 刷新 / Refresh: it refetches the list and restarts nothing (`admin.plugins.reload` restarts one plugin and is never called for all of them). The meta is one string, never two items joined by "·". Search matches the display name, the description and the id.

| Element | Source (`admin.plugins.list`) |
| --- | --- |
| groups | P-PL-20 |
| card (min 280, radius 10) | icon tile 36 (P-PL-21), display name (P-PL-19), one line (P-PL-22) |
| state | P-PL-22; disabled shows `Tag` 已停用 |
| pin | 固定到导航 / Pin to navigation, pressed when pinned; every plugin with a panel; a row without one keeps the empty 32 slot so switches line up (`plugins_pin`, `plugins_unpin`) |

**P-PL-01** Monthly counts and other figures on the board appear only when a plugin's status metrics carry them. Rows keep a fixed order (P-PL-20): enabling, disabling or a status change never moves a row. `?surface=channel` shows that group alone with a removable Chip.

**P-PL-19** A plugin has one display name, used by the list, page header, sidebar, rail pin, tooltips, toasts, accessible names and search. A plugin id is never shown as a name (About shows it as an id). First-party plugins: `plugin_name` and a new one-line `plugin_summary` in the plugin's catalog (`plugin_description` stays for About), loaded from its `i18n.ts` alone so the list does not import panel code; `history` and `memory` have no plugin catalog and use `apps/web/messages/plugins/`. Third-party plugins: manifest `name`, no description line, until GAP-25.

| id | 名称 / Name | 一句话 / One line |
| --- | --- | --- |
| onebot-napcat | OneBot / OneBot | QQ 群聊和私聊的收发 / Sends and receives QQ group and private chats |
| device-control | 设备 / Devices | 查看并操作电脑、平板和手机 / See and operate computers, tablets and phones |
| mcp | MCP 服务器 / MCP servers | 使用外部服务器提供的工具 / Tools from external servers |
| acp | 编码代理 / Coding agents | 把命令行编码代理当模型用 / Use command-line coding agents as models |
| skills | 技能 / Skills | 任务需要时加载的做事说明 / Instructions loaded when a task needs them |
| proactive-scheduler | 主动消息 / Proactive messages | 在你定的上限内主动发消息 / Starts conversations within your limits |
| history | 聊天记录 / Chat history | 查找和阅读过去的对话 / Finds and reads past conversations |
| memory | 记忆 / Memory | 记住对话之外也用得上的事 / Remembers things across conversations |
| image-generation | 图片生成 / Image generation | 按文字或参考图画图 / Draws from text or reference images |
| video-generation | 视频生成 / Video generation | 按文字生成视频 / Makes videos from text |
| speech-generation | 语音 / Voice | 用人设的音色把回复读出来 / Speaks replies in the persona's voice |
| sticker-meme | 表情包 / Stickers | 收集表情包并在聊天里发送 / Collects stickers and sends them in chats |
| media-understanding | 看图和看视频 / Media understanding | 替对话模型看图片、视频和听语音 / Reads images, video and audio for the chat model |

**P-PL-20** Groups come from what the manifest declares, never from runtime tools, providers, configuration or enabled state. In order: 渠道 / Channels (`channel.manage` or `channel.interact`); 让它能做更多 / More it can do (everything else); 图像、声音和表情 / Images, voice and stickers. The third group is a fixed first-party list (`image-generation`, `video-generation`, `speech-generation`, `sticker-meme`, `media-understanding`) until a manifest `category` of `channel`, `ability` or `media` exists (GAP-25); a third-party plugin without a channel permission goes in the second. Inside a group, first-party rows follow the table order above, then third-party rows by name. Empty groups are not drawn.

**P-PL-21** One glyph per plugin in the list, rail and sidebar (lucide): onebot `message-circle`, device `monitor-smartphone`, mcp `server`, acp `square-terminal`, skills `book-open`, proactive `bell-ring`, history `history`, memory `brain`, image `image`, video `film`, speech `audio-lines`, sticker `smile`, media `scan-eye`, third-party `puzzle`. Add missing names to `PluginPanelIcon`.

**P-PL-22** The list line and badge are chosen by `status.code` (and `metrics`), with zh and en strings in the plugin's catalog. Every first-party `setStatus` sends a code. `status.summary` is shown only for a code the client does not know (third-party) and in About's details. No endpoint, path or version number appears on the list. The line is the plugin's `plugin_summary`, followed by a count clause when the metrics have one (「{servers} 台服务器，{tools} 个工具」, 「{enabled} 个可用」, 「{nodes} 台在线」, 「{packs} 套，{items} 张」, 「{profiles} 个音色」). When something is needed, the line says what to do instead. A badge says something the switch and the line do not: connected, devices online, generating, sign-in, setup or a model needed, failed. A plugin that is merely ready has none (编码代理 keeps the board's 可用). A feature switched off in the plugin's own settings is said in the line (「还没开始主动发消息，进去打开」), with no badge that contradicts the switch. When setup is needed, the plugin's panel says so in an EmptyState or Banner with a button to the settings, and hides actions and figures that cannot work yet.

| Situation (codes) | Badge state and label | Line |
| --- | --- | --- |
| nothing configured (OneBot or ACP `status_unconfigured`, MCP `no_servers`, `no_paths`) | `wait` 需要配置 / Needs setup | the missing thing: 「填写 WebSocket 地址后开始收发」, 「添加一个代理档案后可用」, 「添加一台服务器后可用」 |
| no model (`status_no_models`, `no_modalities`) | `wait` 缺模型 / Needs a model | 「先启用一个支持图片生成的模型」 (per capability) |
| sign-in (`auth_required`) | `wait` 需要登录 / Sign-in needed | 「{n} 台服务器需要登录」 |
| switched off in its own settings (`disabled`, `status_disabled`, device control off) | `off` 未开启 / Off | description |
| items to review (`candidates_pending`) | `wait` 待审 {n} / {n} to review | description and counts |
| connected (OneBot `status_connected`; devices online) | `on` 已连接 / Connected; {n} 台在线 / {n} online | description and counts |
| no device online | `off` 没有设备在线 / No device online | description |
| other healthy codes | `on` 可用 / Ready | description and counts |
| working (video `active` > 0) | `run` {n} 个生成中 / {n} generating | description |
| lost connection (`status_disconnected`) | `wait` 连接断开 / Disconnected; `bad` when a restart is required | 「正在重连」 or what to fix |
| failed (`degraded`, `startup_failed`, `host_requirements_missing`, `setup_failed`) | `bad` 出错 / Failed | what failed, localized |
| no status, or level `unknown` with an unknown code | no badge | description |
| stale | `unknown` 状态过旧 (`plugins_status_stale`) | unchanged |

Plugin status never reads 结果不确定. "需要处理" counts enabled plugins with a `wait` or `bad` badge. The page header badge and the plugin's panel use the same label.

## Plugin page

| Region | Content |
| --- | --- |
| sidebar | back link 全部插件 (`plugins_back_to_list`); the plugin's own sidebar when `sidebar.mode` is custom, else its panels as `ListRow variant="nav"`; 这个插件 (About) |
| header | name; meta version, kind (`plugins_kind_*`); StatusBadge (meta); `extra`: 启用 Switch; actions, both `overflow`, in this order: pin (`pressed` when pinned), 刷新状态 (`plugins_refresh_status`) |
| main | the active panel, column max 848 for forms, full width for `fullbleed` |
| About | today's status, metrics, details, capabilities, tools, RPC methods, providers, permissions, lifecycle failures and quarantine reason (P-PL-23) |
| config | declarative form from `configSchema`, draft with SaveBar; secrets show 已配置 (`plugins_config_configured`) and keep their value unless retyped; `admin.plugins.updateConfig` |

**P-PL-02** `setEnabled` applies at once with undo (`plugins_toggle_updated`). A disabled plugin keeps About and config; its panels show EmptyState "插件已停用" / "Plugin is off" with 启用. No other action starts a disabled plugin, a reload included.
**P-PL-03** Custom UI keeps today's warning dialog before it loads (`plugins_custom_ui_warning_title`), error boundary with retry (`plugins_panel_error`), and `rpc` through `admin.plugins.rpc`. An unknown id: `plugins_unknown`, `plugins_unknown_description`.
**P-PL-04** Install, uninstall, upgrade and downgrade have procedures but no screen today and none on the boards; they are not added.

**P-PL-23** Labels and values are words, not wire names: a first-party metric is labelled from its catalog (`metric_<key>`; a third-party key shows in mono), run mode reads 主进程 / 独立进程, on and off read 开启 / 关闭 (never 1, `off` or `host`), and a missing value reads 未配置 or "—", never a neighbouring field. The 配置 entry exists only when `configSchema` has a field and no panel renders it.
**P-PL-25** Compact: a list row keeps the name, switch and pin on one line with the badge under the description; there is no control-only third row. On the plugin page the Switch stays in the header row and drops only as C-PH-02 says.
**P-PL-26** A dirty SaveBar is on screen wherever the page is scrolled, including inside a `SettingsGroup`: the card clips its corners without becoming a scroll container (`overflow: clip`).

## Plugin panels

Every panel keeps its fields, strings and RPC calls. The change is chrome: SDK components from the component layers, shared tokens, and these rules.

**P-PL-05** Sub-object lists (servers, agents, skills, profiles, hosts) use the sidebar with a StatusIcon per row; the header of the selected object carries the enable Switch in `extra` and its other actions as `overflow` actions, in the order the panel lists them today, delete last (`destructive`).
**P-PL-06** Deleting or revoking (server, skill, voice profile, machine token, saved host) asks with the SDK `ConfirmDialog`, naming the object; enabling, disabling and disconnecting a node run at once. Today these have no confirmation or undo.
**P-PL-07** Text or number forms are drafts with a SaveBar; switches apply at once.
**P-PL-08** The MCP board's tool list shows "{total} 个里开放了 {open} 个" and per-tool switches where the plugin already stores that; its 谁能用 rows appear only if the plugin already has the setting. No setting is invented in the restyle. A tool switched off can be switched on again: the update always sends `disabledTools`, empty included.
**P-PL-24** An MCP server picked in the sidebar is its own view (`view=server:<id>`), with its header in place of the plugin's (self-framed): name; meta state and URL or command; `extra` 启用; 编辑, then 重新连接 and 删除 in the overflow. The body is open without a further click: a warning Banner with 去登录 when sign-in is needed, then 工具 (open count, search, 全部开放, rows of name, description, switch). 谁能用 maps to stored settings only: 对话 and 工作区 (`surface`; the last one on cannot be turned off) and 仅管理员 (`scope`). The board's "先问我" row is omitted. The 服务器 view lists servers as rows that open that view, without its own stat block. On compact the header has back to the server list. Sidebar server rows are two lines, name over tool count. Header order is the shared `PageHeader`'s (`extra`, then actions), not the board's. 这个插件 lists 启用, 配置 (P-PL-23), 状态与详情 (which holds the board's 它能做什么), pin and refresh. The 先问我 row waits for [GAP-27](README.md#backend-gaps).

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

**P-PL-09** 全部急停 runs at once, with no dialog, and is reachable from every device screen; it toasts `emergency_stop_done`. It is never disabled by another pending action. A failure is stated once, where the button was pressed: inline on a surface that can show it, otherwise a toast.
**P-PL-17** "Every device screen" includes the console window, full screen (the element put in full screen holds the button), the pop-out window and the floating viewer's title bar. The console is a `Dialog`: named, focus trapped, Escape closes it. The console and the floating viewer use the stage's words for the same control (显示识别到的控件) and show no transport, codec or frame counters.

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
| P-PL-27 | In zh, the list, rail and toasts show no plugin id and no English status text; switching a plugin off and on leaves its row in place. |
