# Page: settings, updates and maintenance

`/settings/system`. Board: `SettingsSystem`. Rule ids `P-SE-`. Keys in backticks are existing messages (PG-07). Log viewing is the [log dock](shell.md#log-dock).

## Layout

Column max 848, groups in this order. Header 更新与维护, meta "当前 {version}，运行了 {duration}" / "Version {version}, up {duration}" (`admin.repository.status().version`; start time from the event snapshot); one action, 检查更新 (`upgrade_check`).

| Group | Content | Source |
| --- | --- | --- |
| 更新 Updates | state (`upgrade_status_*`), target version, commit count with 看看改了什么 (commit list), mode and branch, 现在升级; a running or ready record with 完成升级 and the workspace link | `admin.upgrade.check`, `status`, `start`, `finalize` |
| 健康 Health | rows: 服务 (lifecycle state, ST-12), one per channel (connected, reconnect attempts, restart needed) | `admin.diagnostics.status` |
| 清理 Clean-up | counts with 先看清单, 清理, 让代理整理; settings and runs | `admin.hygiene.*` |
| 重启 Restart | 会等正在发送的消息发完 / Waits for outgoing messages; 重启…; a pending one with time and 取消 | `admin.runtime.restartStatus`, `scheduleRestart`, `cancelRestart` |
| 仓库 Repository | branch, commit, upstream, ahead, behind, file counts, remotes, tags; 拉取, 拉取并重启, 推送, fetch; commit identity | `admin.repository.*` |
| GitHub | account or device login, issues, pull requests, runs | `admin.github.*` |
| 日志级别 Log level | Select (`settings_log_level_label`) and 打开日志 | `admin.settings.update({logLevel})` |
| 最近的更新 History | `RunLedger`: version pair, state, time, failure | `admin.upgrade.history` |

**P-SE-36** When agent tasks are running, the update and restart dialogs add "还有 {count} 个任务在跑，重启会打断它们。" / "{count} tasks are still running and will be interrupted." (`admin.tasks.list({statuses:["running"]})`). The board's 跑完后自动升级, time estimates and database snapshot line are omitted ([GAP-19](README.md#backend-gaps)).
**P-SE-37** These confirm, because they restart the service or leave the server: 现在升级 (`upgrade_start_confirm`), 完成升级 (`upgrade_finalize_confirm`), 重启 (`runtime_restart_confirm_description`), 拉取并重启 (`repository_pull_and_restart_confirm`), 推送 (`repository_push_confirm`), and the clean-up run that deletes. 拉取, fetch, check, cancel restart do not. Confirm buttons name the action.
**P-SE-38** Unavailable upgrade reasons keep today's strings (`upgrade_reason_*`), with `upgrade_dirty_description` and `upgrade_proposal_required` actions.
**P-SE-39** Clean-up keeps: status reasons and figures, check, deterministic run, spawn with scope, dry run, force and instructions, recent run links and every setting (`hygiene_*`). 先看清单 runs the check and lists candidates counts; 清理 is the deterministic run.

**P-SE-52** 现在升级 is the page's only `primary`. 重启 is one row with one `secondary` button 重启…; 更新并重启 sits in that row's overflow. 拉取并重启, 让代理整理 and 完成升级 are `secondary`. 完成升级 shows only with a running or ready record, and 检查更新 appears once, in the header.

**P-SE-53** Until [GAP-23](README.md#backend-gaps) there is no 看看改了什么: the update group shows the commit count. The push dialog names the remote, the branch and the number of commits. A value that is a remote name is labelled 远端 / Remote.

## States

| Situation | Behaviour |
| --- | --- |
| first-run empty | `upgrade_history_empty`, `github_pulls_empty`, `github_runs_empty` |
| filtered empty | not applicable |
| loading | each group its own skeleton |
| partial failure | each group fails alone with retry; GitHub missing: `github_cli_missing` |
| disconnected | banner; during a restart the page shows 正在重启 / Restarting and reconnects by itself |
| leaving unsaved | identity and clean-up settings drafts |
| irreversible | P-SE-37 |
| reversible | log level, cancel restart |
| saving, saved | per group toasts (today's strings) |

Long commit subjects ellipsize in lists and wrap in the detail; hashes are mono.

## Where today's features go

Upgrade center, repository card, GitHub cards, runtime maintenance, data hygiene, log level → groups above. `/settings/upgrades` and `/settings/maintenance` redirect here.

## Acceptance

| Id | Check |
| --- | --- |
| P-SE-40 | A scheduled restart can be cancelled before it starts and the group reflects it live. |
| P-SE-41 | No action of P-SE-37 runs without its dialog. |
| P-SE-42 | One failing source leaves the other groups usable. |
