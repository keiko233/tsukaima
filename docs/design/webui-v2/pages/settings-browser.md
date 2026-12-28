# Page: settings, this browser; login

`/settings/appearance`. No board beyond the sidebar in `SettingsSystem` and the rows of `MMore`. Rule ids `P-SE-`. Keys in backticks are existing messages (PG-07). Login is specified in [shell.md](shell.md#login-login); the settings layer builds it.

## Layout

Column max 848, immediate surface. Header 外观与语言, meta "只影响这台浏览器" / "Only this browser".

| Row (zh / en) | Control | Stored |
| --- | --- | --- |
| 外观 / Appearance (`settings_theme_label`) | 跟随系统, 浅, 深 | today's theme key (`lib/theme`) |
| 语言 / Language (`settings_language_label`) | 跟随浏览器, 中文, English | today's locale setting (`lib/locale`) |
| 过程显示 / Run detail | 简洁, 标准, 详细; hint 对话和工作区里默认展开到哪一层 / The default depth of run steps | `lib/run-card-preference` |
| 账号 / Account | "登录为 {name}", 退出登录 | `authClient` |

**P-SE-43** Changes apply at once without a toast. Storage failure (private mode) keeps the choice for the visit and says "这台浏览器不能保存设置" / "This browser cannot save settings".
**P-SE-44** `/settings/general` redirects here; its log level moved to [system](settings-system.md).

## States

Loading: account row skeleton. Disconnected: preferences still work, sign out disabled. No empty, filtered, draft, irreversible or server-saving states.

## Where today's features go

General settings theme and language → rows; log level → system; more-menu theme and sign out → here, More and the palette.

## Acceptance

| Id | Check |
| --- | --- |
| P-SE-45 | Theme and language survive a reload and apply without one. |
| P-SE-46 | Run detail changes the next ledger opened in chat and workspace. |
