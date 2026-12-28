# Page: contacts

People, groups and incoming requests. Board: `Contacts`. Rule ids `P-CT-`. Keys in backticks are existing messages (PG-07).

Routes: `/contacts` (search `filter=people|groups`), `/contacts/people/$userId`, `/contacts/groups/$groupId`, `/contacts/requests/$requestId`.

Layout: sidebar 288; main column max 768, padding 24, blocks 24 apart; no right panel. Compact: list screen, then detail.

## Sidebar

`SidebarHeader` 联系人 with search "搜索人或群" / "Search people and groups" and SegmentedControl 全部, 人, 群 (All, People, Groups).

| Group (`SectionLabel`, count) | Row | Source |
| --- | --- | --- |
| 新请求 New requests | avatar, name, kind line, `wait` icon | `admin.requests.list({status:"pending"})` |
| 群 Groups | title, "{members} 人，{sessions} 个会话" / "{members} people, {sessions} sessions" | `admin.groups.list` |
| 人 People | `preferredName` or `displayName`; first identity "{platform} {externalId}"; `Tag` 机器人 or 系统 for `bot`, `system` | `admin.users.list` |
| 已处理 Handled (Disclosure, closed) | name, outcome, date | `admin.requests.list({status:"processed"})` |

**P-CT-01** Kind lines: `friend` 想加好友 / Wants to be a contact; `group-add` 想进「{group}」 / Wants to join “{group}”; `group-invite` 邀请加入「{group}」 / Invites you to “{group}”. `{group}` is the title of the group whose `platformConversationId` equals `groupExternalId`, else that id.

**P-CT-02** Search filters names and external ids in the browser. The board's "今天 14:20 说过话" is omitted: the lists carry no last activity.

`/contacts` without a selection: EmptyState "选一个人或群" / "Pick a person or group".

## Request

Header: name, "{kind line}，{time}". Card (`bg-card`, border, radius 10, padding 20): `Avatar` 48, name, shared groups line, comment in a quote box, actions, note.

| Element | Source |
| --- | --- |
| request | `admin.requests.get` |
| shared groups "共同的群：{names}" | the user whose identity `externalId` equals `requesterExternalId`, then `admin.users.get().groups`; hidden when unknown |
| actions | 同意 (`request_approve`, primary), 拒绝 (`request_reject`), TextLink 拒绝并附理由 / Decline with a reason; `admin.requests.respond` |
| note | 同意后，对方可以按当前的触发设置和 Tsukaima 私聊。 / After approval they can reach Tsukaima under the current trigger settings. (friend requests only) |

**P-CT-03** Both actions reach the platform, so both open a ConfirmDialog (`request_confirm_title`, `request_confirm_description`, naming the channel by its display name, never its id); 拒绝并附理由 adds a Textarea (≤ 300, `request_reason`). While running, buttons show loading with `request_in_flight`.

**P-CT-04** Channel offline (`admin.diagnostics.status`): actions disabled with `request_channel_offline`. Already handled: the actions give way to the outcome and `request_resolved_at`, `resolutionReason`. `failed` shows `errorMessage`; `uncertain` shows `toast_request_uncertain` text in a warning banner and no retry. Unknown id: `request_not_found`.

Below the card:

| Block | Content | Source |
| --- | --- | --- |
| 已经了解的 What we know | rows: 所在的群 (names, links), 记忆 (count and first summary, link), 信任级别 (read only) | `admin.users.get`, `admin.memory.list({subjectUserId})` |
| 处理记录 History | `RunLedger`: this request received and resolved, and earlier requests of the same requester | `admin.requests.list({status:"all"})` filtered on `requesterExternalId` |

**P-CT-05** The trust level Select calls `admin.users.update({ userId, trustLevel })` (`normal`, `trusted`, `restricted`, `blocked`; audited with old and new value; [GAP-16](README.md#backend-gaps)). The value is stored only: nothing in message gating reads it, so `blocked` does not block anyone. The Select therefore carries the hint "只是标记，不会改变对方能做什么" / "A label only. It does not change what this person can do", and options are named 普通, 信任, 留意, 不信任 / Normal, Trusted, Watch, Not trusted, never 拉黑 or Block. Its message counts per group are omitted.

## Person

Header: name, `Tag` for bot or system. Sections as `SettingsGroup`s:

| Group | Rows | `admin.users.get` |
| --- | --- | --- |
| 身份 (`user_identities`) | platform, external id (mono, copy), account | `identities` |
| 档案 | `user_trust`, `user_aliases`, `user_notes` | `trustLevel`, `aliases`, `notes` |
| 对话 (`user_chats`) | chat, its sessions as links to `/chat/$id` | `chats`; empty `user_no_chat` |
| 群 (`user_groups`) | links to the group | `groups`; empty `user_no_groups` |
| 记忆 | three summaries and 查看全部 → `/library/memories?scope=user` | `admin.memory.list({subjectUserId, limit:4})` |

Unknown id: `user_not_found`.

## Group

Header: title, "{members} 人". Groups: 成员 (`group_members`: `Table` of name link, `role`, `platformRole`, both as words such as 群主, 管理员, 成员; empty `group_no_members`), 会话 (`group_sessions`: links with the status as 进行中 or 已归档, `group_no_sessions`), and the note `group_management_unavailable`. Source `admin.groups.get`; unknown id `group_not_found`.

## States

| Situation | Behaviour |
| --- | --- |
| first-run empty | "还没有联系人。频道连上并收到消息后，人和群会出现在这里。" / "No contacts yet. People and groups appear once a channel is connected and receives messages." with 查看频道 → `/plugins?surface=channel` |
| filtered empty | "没有匹配的人或群" / "No people or groups match" with 清除搜索 |
| loading | `Skeleton` rows; detail `form` |
| partial failure | each sidebar group and each detail block fails alone with 重试 |
| disconnected | shell banner; actions disabled |
| leaving unsaved | a typed decline reason asks before the dialog closes |
| irreversible | approve, decline |
| reversible | none |
| saving, saved | loading, then `toast_request_approved`, `_rejected`, or `toast_request_action_failed` |

Names ellipsize in rows and wrap in headers; comments wrap fully; a group with many members renders its table in pages of 100.

## Where today's features go

| Today | v2 |
| --- | --- |
| users list and detail | 人 |
| groups list and detail | 群 |
| requests list | 新请求, 已处理; the queue also appears in 待处理 |
| request detail | request screen |

## Acceptance

| Id | Check |
| --- | --- |
| P-CT-06 | `/users/$id`, `/groups/$id`, `/requests/$id` land on the contacts routes. |
| P-CT-07 | No request is answered without a confirmation; the reason reaches `respond`. |
| P-CT-08 | Answering a request removes it from 新请求, the inbox and the badge without a reload. |
| P-CT-09 | With the channel offline, approve and decline are disabled and say why. |
| P-CT-10 | At 390 px the member table scrolls inside its box. |
