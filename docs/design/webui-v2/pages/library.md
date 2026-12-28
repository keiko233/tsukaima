# Page: library

Media, stickers and memories. Boards: `Gallery`, `MGallery`, `MediaDetail`, `Stickers`, `Memory`. Rule ids `P-LB-`. Keys in backticks are existing messages (PG-07). Media API: [media-library.md](../../../architecture/media-library.md).

| Route | Screen |
| --- | --- |
| `/library` → `/library/media` | media grid; search `favorite`, `origin`, `kind`, `conversationId`, `model`, `q`, `view` |
| `/library/media/$mediaId` | media detail |
| `/library/stickers` | sticker library (plugin UI) |
| `/library/memories` | memories; keeps `projectId`, `scope`, `status` |

## Sidebar

| Group | Row (zh / en) | Route | Count |
| --- | --- | --- | --- |
| 媒体 Media | 全部媒体 All media | `/library/media` | `admin.media.facets().totalCount` |
| | 收藏 Favorites | `?favorite=true` | `favoriteCount` |
| | 表情包 Stickers | `/library/stickers` | sum of items over `packs.list` |
| | 设备截图 Device screenshots | `?origin=device_screenshot` | `byOrigin.device_screenshot` |
| 记忆 Memories | 全部记忆 All memories | `/library/memories` | active, "500+" at the limit |
| | 等待审核 Waiting for review | `?status=pending` | pending, "99+" |

Footer: "媒体占用 {size}" / "Media uses {size}" from `totalBytes`, text only with no bar. **P-LB-01** The board's coloured segments and "12 个文件将在 7 天后清理" are omitted: facets return no bytes per kind and no expiry count ([GAP-14](README.md#backend-gaps)). On compact the sections are chips under the header (全部, 图片, 视频, 音频, 表情包, 截图) and memories are a second segment.

## Media grid

`PageHeader` title of the sidebar row, meta "{count} 个" / "{count} items"; `extra`: search Input "搜索提示词" / "Search prompts" and the view toggle grid or list (browser preference). No header actions (上传 is in the sidebar). `Toolbar`: Chips 全部, 图片, 视频, 音频, 文件 (All, Images, Video, Audio, Files); Selects 来源 (six origins: 生成 Generated, 收到 Received, 上传 Uploaded, 设备截图 Screenshot, 头像 Avatar, 发出的文件 Sent file), 对话 (`admin.chats.list`), 模型 (`facets.models`); trailing "按时间，最新在前" / "Newest first".

| Element | Source (`admin.media.list`, `limit` 60, `cursor` on scroll) |
| --- | --- |
| day heading | `createdAt` |
| tile 4:3, radius 8 | `GET /media/{id}`: image `loading="lazy"`; video first frame (`preload="metadata"`); audio and file an icon on `bg-sunk` |
| badge | duration from `durationMs`; `star` when `favorite` |
| title | first 40 characters of `latestOrigin.prompt`, else the kind word |
| subtitle | chat title of `latestOrigin.conversationId`, time; without origin, `source` |

Tiles keep their 4:3 box for every pointer: the 44 px touch height of buttons does not apply to a tile (media and stickers).

**P-LB-02** No thumbnails exist, so tiles load originals lazily and only for rows near the viewport. The board's "本周新增 26 个", per-day counts, titles such as "营地布置图" and waveforms are not stored and are not rendered. The upload button calls `admin.media.upload({ file })` (multipart via oRPC; server sniffs bytes and accepts only `safeMediaMime`-safe image, audio, and video files up to `TSUKAIMA_MEDIA_UPLOAD_MAX_BYTES`; [GAP-09](README.md#backend-gaps)).

**P-LB-03** Selection: a checkbox shows on hover and focus (long press on compact); `Space` toggles, `Shift` extends. A [SelectionBar](../components-content.md#toolbar-and-selectionbar) with:

| Action | zh-CN / en | Procedure |
| --- | --- | --- |
| download | 下载 / Download | `/media/{id}` per file |
| favorite | 收藏 / Favorite, or 取消收藏 / Remove favorite | `admin.media.setFavorite` per item; undo |
| send | 发到对话 / Send to chat | [send dialog](#send-to-chat), 16 items at most |
| delete | 删除 / Delete | [delete](#delete), 100 at most |

List view: `Table` with 预览, 名称, 类型, 大小, 对话, 时间.

### Delete

**P-LB-04** ConfirmDialog "删除 {count} 个文件？" / "Delete {count} files?", body "从资料库永久删除，无法恢复。已经发到群里的内容不受影响，对话记录里会显示为缺失。" / "They are removed from the library for good. Content already sent stays on the platform; transcripts show it as missing." `admin.media.delete({mediaIds})`.

| Result | Behaviour |
| --- | --- |
| all `deleted` | toast "已删除 {count} 个，释放 {size}" / "Deleted {count}, freed {size}" |
| `referenced` with `referenceKind: "messages"` | second dialog "{count} 个还在对话记录里" / "{count} are still in transcripts", confirm 仍要删除 / Delete anyway with `allowMessageReferences: true` |
| `referenced` `other` | listed as kept: "还被表情包、头像或记忆使用" / "Still used by a sticker, avatar or memory" |
| `failed`, `not_found` | listed with `reason` |

### Send to chat

**P-LB-05** `Dialog`: session Select with search (external sessions; placeholder 选一个对话 / Pick a chat), a required message Textarea ("附一句话" / "Add a message"), the chosen media. Confirm 发送到「{chat}」 / Send to “{chat}”, 发送 / Send while none is picked. `admin.sessions.send({target:"channel", text, parts:[{type, mediaId}]})`. The dialog is the confirmation, since it reaches other people. A server test must show that a media part reaches the channel adapter; without it the action is not offered.

## Media detail

Column max 960; panel 344, titled 详情 / Details. Header: back 回到媒体 / Back to media, title as the tile, meta time and "{i} / {loaded}". `extra` on wide: previous and next IconButtons with chevron icons, also on the `←` `→` keys. Actions in priority order: 收藏 (`pressed` when favorite), then 删除 (`destructive`, `overflow`).

| Region | Content (`admin.media.get`) |
| --- | --- |
| stage | image contained; `video controls`; `audio controls`; file: icon and download |
| actions | 下载, 发到对话 |
| 提示词 Prompt | `latestOrigin.prompt`, 复制; hidden without one |
| 来源 Source | origin word, chat title, 打开对话 (to the session, with `messageId`) |
| facts | 模型 (`model`, `provider`), 尺寸 (`width × height`), 时长, 大小, 类型 (`mimeType`), 保留到 ("一直保留" when favorite or `expiresAt` null) |
| 用在哪里 Used in | `usages[]` labels with a link when the record has a page; empty "没有地方在用" / "Not used anywhere" |
| 更多记录 | Disclosure when `originCount > 1`: every origin record with parameters |

**P-LB-06** Legacy items have no origin: prompt and source are hidden and facts show "来源没有记录" / "Origin not recorded". The board's 用时, 用这段提示词再画一张 and 以它为参考修改 are omitted: duration of generation is not stored and there is no regenerate procedure ([GAP-15](README.md#backend-gaps)). 删除 follows [delete](#delete). An unknown id: "找不到这个文件" / "File not found" with a link back.

**P-LB-16** 删除 lives in the overflow menu, so no destructive button sits between the toggles; `PageHeader` is unchanged. On compact the header holds back, 收藏, the panel toggle and the menu: previous and next are not passed as `extra` there, they sit on the two sides of the stage.

## Stickers

**P-LB-07** `/library/stickers` hosts the sticker plugin's panels inside the library frame, without the plugin's own sidebar. `/plugins/sticker-meme` redirects here keeping `panel` and `view`. Disabled plugin: EmptyState "表情包插件未启用" / "The sticker plugin is off" with 打开插件 → `/plugins`.

| Region | Content | Plugin RPC |
| --- | --- | --- |
| header | 表情包, meta "{packs} 套，{items} 张，累计发出 {uses} 次" / "{packs} packs, {items} stickers, sent {uses} times" ({uses} is the sum of `useCount`); one action, 导入 (`primary`) | `packs.list` |
| tabs | 素材, 等待审核 {n}, 导入, 设置 (`panel_library`, `panel_review`, `panel_import`, `panel_settings`) | `candidates.list` |
| pack chips | 全部 and each pack with counts; 只看已停用 / Disabled only; search name, emotion, keyword | `items.list` |
| grid | square tiles in as many columns as fit at 120 px minimum, name and "{count} 次"; `item_disabled_short` | |
| panel | 允许使用 Switch; name; 什么时候用 (keywords and emotions chips); 画面描述; score; 属于; 用过 "{count} 次，最近 {time}" (`useCount`, `lastUsedAt`); 来自 | `items.update`, `items.delete` |

**P-LB-08** The panel is a draft surface with a SaveBar; 允许使用 applies at once. Choosing another sticker, tab or pack counts as leaving a dirty draft. Deleting a candidate confirms like deleting a sticker. Pack name, tags, personas, enabled and delete move to a menu on the selected pack chip. Delete sticker and delete pack confirm (`item_delete_confirm` becomes a ConfirmDialog; `pack_delete_confirm`). Candidate approve and reject keep today's procedure and confirm nothing; they cannot be undone, so reject asks once with `reject`. Import, export, Telegram import, progress, semantic classification and plugin settings keep every field and string in the 导入 and 设置 tabs. The board's 导入记录 tab and "本周发出" are omitted: no history or weekly figure exists.

Plugin strings stay in the plugin's catalog; new ones are added there.

## Memories

`PageHeader` 记忆, meta "{count} 条，{pending} 条等你审核" / "{count} memories, {pending} to review" ({count} is the active memories, the number the sidebar shows); `extra`: search (`memories_search_placeholder`). Actions, both `overflow`, in this order: 清理过期, 压缩会话记忆. `Toolbar`: Chips 全部, 人, 群和对话, 项目, 人格, 通用, 临时 (`user`, `conversation`, `project`, `persona`, `global`, `ephemeral`); Selects 类型 (`memories_filter_kind`), 状态 (default 有效). A `projectId` param shows a removable Chip. On compact the page has one header, 记忆, and the chips scroll sideways in one line.

| Group | Rows |
| --- | --- |
| 等你审核 To review (with 全部记住 / Remember all) | `pending` |
| 置顶 Pinned | `pinned` |
| the rest, by day | `createdAt` |

Row (`ListRow variant="page"`): `summary`; `content` two lines; meta scope word, subject (the person's name from `subjectUserId`, the chat title from `conversationId`, project id; an id is shown only when no name is known), "你手动添加" when `createdBy` is `user`, 把握 {percent}% under 60; date. Source `admin.memory.list({scope, status, kind, query, projectId, limit:100, offset})`, 加载更多.

| Action | zh-CN / en | Procedure | Confirm or undo |
| --- | --- | --- | --- |
| approve | 记住 / Remember | `admin.memory.approve` | undo: `update({status:"pending"})` |
| reject | 不记 / Don't remember | `admin.memory.reject` | same undo |
| pin | 置顶, 取消置顶 | `admin.memory.pin` | toggle undoes |
| edit | 编辑 | dialog with summary, content, importance, expiry (`memories_field_*`); `update` | draft guard |
| forget | 忘掉 / Forget | `admin.memory.revoke` | **undo** `update({status:"active"})`; replaces the interim confirmation |
| source | 查看来源 / Open source | link to `sourceConversationId` | |
| expire | 清理过期 / Clear expired | `admin.memory.expire` | ConfirmDialog (`memories_expire_confirm`), no inverse |
| compact | 压缩会话记忆 | pick a session, `admin.memory.compact` | none |

**P-LB-09** Undo after revoke must return a usable memory (`revokedAt` cleared); the library layer adds that server test, and if it fails, revoke keeps its confirmation and the gap is recorded. The board's "最近使用" and "这条在 14:30 的回复里用到" are omitted: use of a memory is not recorded.

## States

| Situation | Behaviour |
| --- | --- |
| first-run empty | media "还没有媒体。生成或收到的图片会出现在这里。" / "No media yet. Generated and received files appear here."; stickers `packs_empty` with 导入; memories `memories_empty` |
| filtered empty | "没有符合条件的文件" / "No files match" with 清除筛选; `items_empty`; memories `memories_empty` with 清除筛选 |
| loading | `Skeleton variant="tiles"`, rows for memories, `loading_library` |
| partial failure | facets failed: counts hidden, grid works; a broken file shows `image-off` in its tile; a plugin error stays inside the stickers region with 重试 |
| disconnected | shell banner; actions disabled |
| leaving unsaved | sticker panel and memory edit guarded |
| irreversible | delete media, sticker, pack; expire: ConfirmDialog |
| reversible | favorite, pin, approve, reject, revoke, sticker switch: undo |
| saving, saved | per SAVE-04 |

Long prompts scroll in the detail box; long ids and names ellipsize.

## Where today's features go

| Today | v2 |
| --- | --- |
| memories page and sidebar scopes and statuses | memories chips and selects |
| memory approve, reject, revoke, pin, edit, expire, compact | row actions and overflow |
| sticker workbench: library, review, import and export, settings | stickers tabs |
| sticker sidebar (packs) | pack chips and menu |
| (none) | media library, new |

## Acceptance

| Id | Check |
| --- | --- |
| P-LB-10 | Filtering by favorite, origin and prompt updates the URL and survives reload. |
| P-LB-11 | Deleting a sticker's image reports it as kept; deleting a message-only file needs the second dialog. |
| P-LB-12 | Forget then undo restores the memory as active. |
| P-LB-13 | `/memories` and `/plugins/sticker-meme` land on the library with their parameters. |
| P-LB-14 | Every sticker capability present today is reachable at `/library/stickers`. |
| P-LB-15 | At 390 px the grid is two columns, the bar fits and the detail scrolls vertically only. |
