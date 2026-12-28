# Page: settings, models and providers

Boards: `SettingsModels`, `SettingsProvider`. Rule ids `P-SE-` (shared by every `settings-*.md`; numbers never repeat). Keys in backticks are existing messages (PG-07).

## Settings frame

Sidebar per [IA-17](../README.md#information-architecture): title 设置, search "搜索设置项" / "Search settings", groups Tsukaima (模型, 会话默认值, 人设与提示词, 工具与压缩), 系统 (更新与维护, 日志), 这台浏览器 (外观与语言, 退出登录). 日志 opens the log dock and is not a route. `/settings` redirects to `/settings/models`.

**P-SE-01** Search matches page names, group titles and field labels from a static index (the same one the palette uses); a result opens the page with the field in view. No match: "没有找到设置项" / "No setting matches".
**P-SE-02** Each page says how it saves: meta "改动立即生效" / "Changes apply at once" with the saving and saved mark in the header's `extra`, or a SaveBar. On compact, `/settings` is the sidebar list.

## Models (`/settings/models`)

Column max 960; immediate surface; panel 344 for the selected use. Header 模型, one action, 添加提供商 (`primary`, `settings_ai_providers_add`).

### Providers

Cards in a wrapping row (min 224): `Avatar shape="square"`, name (else id), a status line, StatusBadge.

| Status | Condition (`admin.aiProviders.list`) | Line |
| --- | --- | --- |
| `off` 已停用 | `profile.enabled` false | `settings_ai_providers_status_disabled` |
| `bad` 缺密钥 / No key | not `configured` | `settings_ai_providers_status_missing_key` |
| `wait` 没启用模型 / No models on | `enabledModelCount` 0 | `settings_ai_providers_status_no_enabled_models` |
| `on` 可用 / Ready | otherwise | `settings_ai_providers_enabled_models_count` |

**P-SE-47** The sidebar and rail use the board's icons: 模型 `cpu`, 会话默认值 `messages-square`, 人设与提示词 `drama`, 工具与压缩 `wrench`, 更新与维护 `refresh-cw`, 日志 `terminal` (the board's glyph; `square-terminal` is 工作区), 外观与语言 `sun-moon`, 设备 `monitor-smartphone`.

**P-SE-03** The board's 连不上 with a time is omitted: providers are not probed. 已连接 becomes 可用, which claims only configuration.

### Uses

Three `Table`s: columns 用途, 用哪个模型 (Select with search), 不可用时, 启动以来 (Use, Model, Fallback, Since start). Source `admin.modelRouting.get` and `admin.settings.get`.

| Table (zh / en) | Rows | Written by |
| --- | --- | --- |
| 说话和做事 / Talking and working | 对话, 工作区 | `admin.settings.update`: `chatModel`, `chatThinking`, `workspaceModel`, `workspaceThinking` |
| 后台判断 / Background decisions | 要不要回复 (`gateModelId`), 侧聊判断 (`sidechatModelId`), 记忆整理 (`memoryModelId`), 数据清理 (`hygieneModel`), then routing roles `decision.choice`, `decision.fast`, `chat.sidechat`, `memory.extract` | `settings.update`; `admin.modelPolicies.set` |
| 图像、声音和其他 / Images, voice and more | routing roles `embedding`, `image.*`, `video.*`, `audio.*`, `media.understand` | `modelPolicies.set` |

| Cell | Content |
| --- | --- |
| use | role name (`settings_models_role_*`) and one hint line |
| model | current selection; unset shows 默认（{model}） / Default ({model}) from `resolved`; unresolved `settings_models_unresolved` |
| fallback | first of `fallbacks` and "+n"; rows written by settings show "—" |
| since start | "{calls} 次" / "{calls} calls" from the role's `usage`; "—" without one |

**P-SE-04** `unavailable` marks the row with `bad` and `settings_models_unavailable`; `decision.fast` without vision keeps `settings_models_fast_not_vision`. The model list shows `eligible` entries, with `settings_models_show_all` as today.
**P-SE-05** The figures are since the server started, not monthly, and the header says so.

**P-SE-48** The three tables share column widths: 用途 fills, then 228, 120, 88. A model reads "{model name} · {provider name}"; a provider id is never shown.

**P-SE-49** On compact, tapping a row (here and in [tools](settings-tools.md)) opens the panel as a sheet.

### Use panel

| Block | Content |
| --- | --- |
| 按顺序尝试 Tried in order | numbered primary and fallbacks, move up and down IconButtons, remove, 添加备选 (`settings_models_add_fallback`). Routing roles only |
| 思考强度 Reasoning effort | Segmented; chat and workspace use `chatThinking`, `workspaceThinking` (all levels, `effort_default` first); roles use `thinking`: off, low, medium, high |
| 用量 | calls, input, output, cached, cost when present |
| 来源 | `resolved.source` in words (`settings_models_source_*`) |
| 恢复默认 / Use default | `admin.modelPolicies.delete` |

**P-SE-06** Clearing a role is **undo**, not a confirmation: `modelPolicies.set` with the previous primary, fallbacks, thinking and output limit restores it. This replaces the interim dialog. Fallbacks reorder by buttons, so keyboard and touch work without dragging.
**P-SE-07** The board's 单独改过的会话 and 平均首字 are omitted ([GAP-17](README.md#backend-gaps)).

The links to multimodal plugin settings shown today stay as a last group 插件提供的能力 / From plugins.

## Provider (`/settings/models/providers/$providerId`, `new`)

Column max 848; draft surface with SaveBar ("保存并应用" / "Save and apply"). Header: back 回到模型, name, status (meta); `extra`: 启用 Switch; one action, 删除 (`destructive`, `overflow`).

| Field | Control | `admin.aiProviders.upsert` |
| --- | --- | --- |
| `settings_ai_providers_profile_id` | Input, only when new; `_validation_id` | `profile.id` |
| `settings_ai_providers_profile_name` | Input | `name` |
| `settings_ai_providers_kind` | Select | `kind` |
| `settings_ai_providers_base_url` | Input mono; required for compatible | `baseUrl` |
| `settings_ai_providers_api_mode` | Select | `apiMode` |
| 密钥 / API key | stored: "已保存" with 更换 and 清除; env: `_api_key_env_placeholder`; new: password Input | `apiKey`: absent keeps, `null` clears |
| 测试连接 / Test connection | secondary button | `admin.aiProviders.discoverModels` with the form values; shows count or error |

Note under the key: "只存在服务器上，这里不会再显示完整内容。" / "Stored on the server only; it is never shown again."

Models: heading "共 {total} 个，启用了 {enabled} 个", 重新获取 (`_discover`), 手动添加; today's search, type and capability filters, grouping, expand and select all; a `Table` 模型, 类型, 能力, 启用 with a details row holding every per-model field of today.

**P-SE-08** `Switch` 启用 on the header applies at once and only to `enabled`; other edits wait for save. Discovery merges into the draft and saves nothing.
**P-SE-50** A stored key is only ever used with the saved kind and address. When either differs in the draft and no new key is typed, 测试连接 and 重新获取 are disabled, save asks for 更换 or 清除, and a line says "地址改了，请重新填写密钥" / "The address changed; enter the key again" ([GAP-24](README.md#backend-gaps)). A failed test starts with 连接失败 / Could not connect, then the cause.

**P-SE-51** No switch that applies at once, and no refetch, ever replaces a dirty draft.

**P-SE-09** Delete confirms (`settings_ai_providers_delete_confirm`); `alternative` 改为停用 / Disable instead.

## States

| Situation | Behaviour |
| --- | --- |
| first-run empty | `settings_ai_providers_empty` with add; uses show `settings_models_empty` |
| filtered empty | `settings_ai_providers_no_matches` |
| loading | `Skeleton variant="form"` and rows |
| partial failure | providers (`settings_ai_providers_error`) and uses (`settings_models_error`) fail separately |
| disconnected | banner; selects and save disabled |
| leaving unsaved | provider draft guarded |
| irreversible | delete provider, clear key on save |
| reversible | model and fallback changes, clear role: undo |
| saving, saved | header mark; failure reverts the Select with a toast (`toast_settings_save_failed`) |

Long model ids wrap in the table and ellipsize in selects with a tooltip.

## Where today's features go

Provider cards and editor → providers and provider page (dialog becomes a route). Usage group → 说话和做事 and 后台判断. Role cards → tables and use panel. Plugin links → last group.

## Acceptance

| Id | Check |
| --- | --- |
| P-SE-10 | Changing a use saves at once and shows 已保存; a failure restores the previous model. |
| P-SE-11 | Clear then undo restores the same order. |
| P-SE-12 | Saving a provider without touching the key keeps it. |
| P-SE-13 | No screen ever contains a stored key. |
| P-SE-14 | At 390 px tables become stacked rows and every control is reachable. |
