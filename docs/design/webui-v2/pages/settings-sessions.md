# Page: settings, session defaults

`/settings/sessions`: the global conversation policy. Board: `SettingsPolicy`. Rule ids `P-SE-`. The field catalog below is also the advanced section of the [chat behaviour tab](chats.md#行为-behaviour); the chats layer builds it in `routes/_modules/policy/`.

## Layout

Column max 848; draft surface with SaveBar; panel 344 with a preview. Header 会话默认值, meta "对没有单独设置的会话生效" / "Applies to sessions without their own settings", `extra`: search "在 {count} 项里查找" / "Search {count} settings". Actions, both `overflow`, in this order: 恢复内置默认 (Use built-in values), 覆盖所有会话 (Override every session, `destructive`).

Chips: 全部, 只看改过的 {n}, 说话时机, 节奏, 记忆与上下文, 表达方式 (All, Changed, When to speak, Pace, Memory and context, Expression). Each group is a `SettingsGroup`: common rows, then `SettingsMoreRow` with the rest.

| Data | Procedure |
| --- | --- |
| values | `admin.policies.get()` → `global.policy` or `policy` |
| built-in value | `defaultConversationPolicy` from `packages/contracts` |
| save | `admin.policies.update({scope:"global", policy})` with `toPolicyPatch` |
| override | `admin.policies.overrideAll({policy})` |

**P-SE-15** A value differing from the built-in one shows "内置为 {value}" with 改回默认. `admin.policies.get()` returns `overridden: { conversationId, title }[]` for conversations with an active override revision, so "单独改过的 {count} 个会话除外", "会影响 {count} 个会话" and 不受影响的会话 bind directly to it ([GAP-04](README.md#backend-gaps)).
**P-SE-16** 覆盖所有会话 confirms with `settings_policy_override_all_title`, `_description`, `_warning`, confirm `_action`; then `_done`. It is disabled while the draft is dirty. 恢复内置默认 (whole page or one group) only fills the draft.

## Field catalog

Labels and hints of rows marked `policy_*` are those messages. Durations are stored in ms and edited in seconds, minutes or hours with the unit shown.

### 说话时机 When to speak

| Row | Field | Control |
| --- | --- | --- |
| **群里什么时候说话** / In groups | `trigger.recentActivityEscalation` | 被提到时, 适度参与, 每条都看; hint 被提到、被回复时一定会说 / Mentions and replies always get an answer |
| **私聊里** / In direct chats | `trigger.privateAccess` | 每条都回, 只回名单, 不回 (Every message, Listed only, Never) |
| **一分钟最多回几次** / Replies per minute | `pacing.maxRepliesPerMinute` | NumberInput 次 |
| **免打扰** / Quiet hours | `pacing.quietHours` | Switch and two hour Selects (whole hours) |

More: `trigger.groupAccess` (`policy_group_access`), `allowlist`, `groupMentionMode`, `keywords`, `replyToBotCounts`, `recentActivityMinIntervalMs`, `stickerOnly`, `imageOnly`, `peerBotIds`, `selfAliases`; `notices.pokeObserve`, `pokeWake`, `pokeWakeCooldownMs`; `pacing.replyCooldownMs`; all of `social.*` (`policy_social_*`); `gate.*` (`policy_gate_*`); `workspaceDelegationEnabled`, `sandboxWorkspaceEnabled`.

### 节奏 Pace

| Row | Field | Control |
| --- | --- | --- |
| **等对方说完** / Wait for them to finish | `pacing.burstSettleMs` | 秒; 对方停下这么久，才当作一句话说完 / A pause this long ends their message |
| **最多等多久** / Longest wait | `pacing.burstMaxWaitMs` | 秒 |
| **两条消息之间隔多久** / Between two messages | `pacing.sendIntervalMs` | 秒 |
| **显示「正在输入」** / Show typing | `pacing.typingEnabled` | Switch |

More: `burstMaxMessages`, `burstLongMessageThreshold`, `activeBurstWindowMs`, `directFlushEnabled`, `narrationEnabled`, `narrationMinIntervalMs`, `streamingLineFlushEnabled`, `replyDelayEnabled`, `replyDelayMaxMs`, `maxImmediateOutputMessages`. Group 运行中被打断 / Interruptions: `sidechat.*` (`policy_sidechat_*`), `followUpWhenBusy`, `steerWhenBusy`.

### 记忆与上下文 Memory and context

| Row | Field | Control |
| --- | --- | --- |
| **什么时候压缩上下文** / When to compact | `compaction` presets | 早一点 (`aggressive`), 均衡 (`balanced`), 晚一点 (`conservative`); other values show 自定义 |
| **从对话里学习** / Learn from conversations | `memoryCompactionEnabled` | Switch; hint "攒够 {n} 条或安静 {time}后整理一次" from `memoryConsolidation` |

More: `memoryEnabled`, `sharedMemoryEnabled`, `sharedMemoryWriteEnabled`, `memoryReviewRequired`, `memoryExtractModel`, `memoryExtractionPromptVersion`, `memoryMinConfidence`, `memoryMaxWritesPerActivity`; `compaction.*` (`policy_compaction_*`); `memoryConsolidation.*` (`policy_memory_consolidation_*`); `crossSession.*` (`policy_cross_session_*`).

### 表达方式 Expression

| Row | Field | Control |
| --- | --- | --- |
| **表情符号** (`policy_emoji_policy`) | `pacing.emojiPolicy` | `_forbid`, `_allow` |
| **去掉 Markdown** (`policy_strip_markdown`) | `pacing.stripMarkdown` | Switch |

More: `humanization.*` (`policy_humanization_*`), `generation.*` (`policy_generation_*`, `policy_length_truncation*`, `policy_temperature`, `policy_top_p`, `policy_stop_sequences`), `pacing.allowedTools`.

**P-SE-17** Every key of the policy schema is either in the catalog or listed in one code constant of hidden keys (`version`, `capabilities`, `enabled`, `model`, `thinking`, `pacing.quietUntilMs`), checked by a unit test, so a new policy field cannot go missing. A field without a message today gets one in both locales. Session settings edit `model` and `thinking` as their own row.
**P-SE-18** Switches inside this draft surface apply at once (SAVE-02) and do not count as unsaved.

**P-SE-54** A label never names the storage unit: a field shown in seconds or minutes has no "（毫秒）" / "(ms)" in its label or hint.

## Preview panel

按现在的设置会怎样 / What this does: two sample messages 1 s apart on a 0 to (max wait + 1) s axis, the quiet window, and the reply start `min(second + burstSettleMs, burstMaxWaitMs)`; "两条会合成一次处理" or "会分两次处理" (handled together, handled separately). With a draft: "开始回复 慢 {n} 秒" or "快 {n} 秒" against the saved values. Computed in the browser from the two settings and labelled 示意 / Illustration.

## States

| Situation | Behaviour |
| --- | --- |
| first-run empty | built-in values, nothing marked |
| filtered empty | "没有找到设置项" with 清除; 只看改过的 with none: "全部是内置默认值" / "Everything is built in" |
| loading | `Skeleton variant="form"` (`policy_loading`) |
| partial failure | load failure: ErrorState, nothing editable |
| disconnected | banner; save disabled, draft kept |
| leaving unsaved | guarded |
| irreversible | override every session |
| reversible | field edits until saved; saved revisions can be edited back |
| saving, saved | SaveBar, then `settings_policy_defaults_saved`; failure `_save_failed`, draft kept |

Invalid numbers show the range under the field and disable save.

## Where today's features go

Policy defaults card sections and jump menu → chips and groups; reset section → group menu; save → SaveBar; override all → overflow. Tool compression settings on today's policies page → [tools](settings-tools.md).

## Acceptance

| Id | Check |
| --- | --- |
| P-SE-19 | Changing two fields shows "2 项未保存"; saving keeps both and nothing else changes. |
| P-SE-20 | Search finds a field inside a closed group and opens it. |
| P-SE-21 | 改回默认 then save removes the built-in mark. |
| P-SE-22 | Override all cannot run without its dialog. |
