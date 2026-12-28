# Page: settings, tools and compression

`/settings/tools`. No board; it follows `SettingsPolicy` (rows) and `Gallery` (table and toolbar). Rule ids `P-SE-`. Keys in backticks are existing messages (PG-07).

## Layout

Column max 960. Header 工具与压缩, meta "缩短工具说明，省下上下文" / "Shorter tool descriptions save context", actions in priority order: 让代理压缩 (`primary`, `tools_compression_compress_agent`), 检查更新 (`tools_compression_check_updates`).

| Block | Content | Source |
| --- | --- | --- |
| alert | `Banner tone="info"` `tools_compression_alert_body` | `admin.tools.list` alert |
| figures | five `KeyValue` pairs: `tools_compression_stat_saved`, `_pending`, `_stale`, `_last_checked`, `_next_run`; `_hook_events`; last spawned session link | same |
| settings | draft `SettingsGroup`: `_enabled`, `_scope` (`_scope_mcp`, `_plugin`, `_all`), `_min_chars`, hooks (`_on_updated`, `_hook_notify`, `_hook_auto`, `_hook_new_tools`), schedule (`_schedule_enabled`, `_interval`, `_auto`), `_hint_label` | `admin.tools.updateSettings` |
| catalog | `Toolbar`: source Select, status chips, search (`_filter_*`), count; `Table`: name, source, 原始, 压缩后 sizes, 状态, 使用压缩版 Switch | `admin.tools.list` |
| panel 344 | selected tool: original description, parameters, compressed Textarea, character count, 保存改写, 恢复原始, 让代理压缩 | `saveOverride`, `resetOverride`, `toggleOverride`, `spawnCompress` |

**P-SE-30** Status badge: compressed `ok`, stale `wait` (`_stale_hint`), uncompressed none, disabled `off` (`_disabled_hint`).
**P-SE-31** 恢复原始 runs with undo (`saveOverride` with the previous text). The override Switch applies at once. The rewrite Textarea is a draft guarded on row change, saved by its own button.
**P-SE-32** 让代理压缩 starts a workspace and toasts `tools_compression_spawned` with a link; while one is pending the button shows `_spawn_pending` and is disabled.

**P-SE-56** The panel wraps the original description; nothing is clipped behind the copy button.

## States

| Situation | Behaviour |
| --- | --- |
| first-run empty | `tools_compression_catalog_empty_all` |
| filtered empty | `tools_compression_catalog_empty` with 清除筛选 |
| loading | `tools_compression_loading` skeleton |
| partial failure | one ErrorState (one call feeds all); action failures toast (`*_failed`) |
| disconnected | banner; actions disabled |
| leaving unsaved | settings draft and rewrite |
| irreversible | none |
| reversible | toggle, reset rewrite |
| saving, saved | SaveBar; `tools_compression_settings_saved`, `_rewrite_saved` |

Invalid numbers show `tools_compression_validation_error`. Long names wrap.

## Where today's features go

Tool compression settings (from the policies page) and the tool catalog keep every control; `/settings/tools` stops redirecting.

## Acceptance

| Id | Check |
| --- | --- |
| P-SE-33 | Saving a rewrite updates sizes and the status without a reload. |
| P-SE-34 | Reset then undo restores the rewrite. |
| P-SE-35 | At 390 px the catalog rows stack and the panel is a sheet. |
