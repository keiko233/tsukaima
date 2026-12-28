# Page: settings, personas and prompts

`/settings/personas`. Board: `SettingsPersona`. Rule ids `P-SE-`. Keys in backticks are existing messages (PG-07).

## Layout

A second column 272 inside main, then an editor column max 720. Compact: the column is a list screen.

| List | Row | Source |
| --- | --- | --- |
| 人设 Personas (新建人设, `prompts_create_persona`) | name; "全局默认" and "{count} 个会话单独指定" / "{count} sessions use it" | `admin.personas.list`, `admin.personas.bindings` |
| 系统提示词 System prompts | 对话, 对话压缩, 编码, 工作区规则, 侧聊判断, 记忆提取 (`chat-system`, `chat-compaction`, `coding-system`, `workspace-task`, `sidechat`, `memory-extraction`); 内置 / Built in or 改过 / Edited | `admin.prompts.list` |

The selection is search `persona=<id>` or `prompt=<key>`.

## Persona editor

Draft surface with SaveBar. Header: name, 全局默认 `Tag` (meta); actions, both `overflow`, in this order: 设为全局默认 (`prompts_bind_global`), 复制.

| Field | Control | `admin.personas.upsert` |
| --- | --- | --- |
| 名称 | Input ≤ 120, required | `name` |
| 一句话介绍 / Summary | Input ≤ 1000, required | `summary` |
| 怎么说话 / How it talks | Textarea autoGrow ≤ 20 000, counter "{n} 字" | `prompt` |
| 自称别名 (`policy_persona_aliases`) | chips input, 50 at most | `selfAliases` |
| 启用 / Enabled | Switch, applies at once | `isActive` |
| 声音 Voice | 音色, 什么时候发语音, 情绪, 语速, 试听 (`persona_voice_*`) | `voice`; preview through `admin.plugins.rpc` |

**P-SE-23** 复制 opens a new unsaved persona. 设为全局默认 offers undo: if another persona was the global default it binds it again; if none was set it calls `admin.personas.unbind({ scope: "global" })` ([GAP-05](README.md#backend-gaps)).
**P-SE-24** The board's 删除, 试着聊两句 and the token estimate are omitted: there is no delete or trial procedure and no tokenizer in the browser ([GAP-18](README.md#backend-gaps)). Voice fields hide with a line 语音插件未启用 / The speech plugin is off when the plugin is unavailable.

## Prompt editor

Header: prompt name, state Tag (meta); one action, 恢复内置 (`prompts_reset`). Textarea mono autoGrow with the effective text; Disclosure 查看内置版本 (`prompts_builtin`); a Switch 允许 Tsukaima 修改 (`prompts_agent_access`, hint `prompts_agent_description`, `admin.prompts.setAgentAccess`).

**P-SE-25** Save calls `admin.prompts.update({key, override, expectedOverride})`. A conflict keeps the draft, says "这段提示词刚被别处改过" / "This prompt was changed elsewhere" and offers 查看最新 / Show latest.
**P-SE-26** 恢复内置 runs at once with **undo** (saving the previous override again), replacing the interim confirmation.

**P-SE-55** 查看最新 shows the other text beside the draft; the draft stays until 放弃. With no persona the list says "还没有人设" / "No personas yet" with 新建人设.

## States

| Situation | Behaviour |
| --- | --- |
| first-run empty | `prompts_empty` with 新建人设; prompts always list six |
| filtered empty | not applicable (no filter) |
| loading | rows and `form` skeletons |
| partial failure | persona list, prompt list and voice fail separately |
| disconnected | banner; save disabled |
| leaving unsaved | guarded, also when picking another row |
| irreversible | setting the first global default |
| reversible | reset prompt, rebind, enable: undo |
| saving, saved | SaveBar; `policy_persona_saved` or the prompt toast |

Long names ellipsize in the list; long prompts scroll the page, not a nested box.

## Where today's features go

Prompt selector and editor → two lists and editors; persona create, voice fields, global bind, agent access, unsaved warning → same, restyled. Per-session persona binding is in the chat behaviour tab.

## Acceptance

| Id | Check |
| --- | --- |
| P-SE-27 | Switching rows with a dirty draft asks. |
| P-SE-28 | Reset then undo restores the exact override. |
| P-SE-29 | A concurrent change never gets overwritten silently. |
