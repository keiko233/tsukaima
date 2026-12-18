# Tsukaima 实时副驾（Realtime Co-Pilot）设备目标选择与绑定规范

- **状态**：已核准实施（Final Approved Draft v3 + `R3-L1`）
- **基线版本**：`keiko233/tsukaima` `v0.66.0`（`bfa06cc6cf02a2916779a0b3c280f76718a41735`）
- **前置规范**：[`realtime-copilot-and-live-interactions.md`](realtime-copilot-and-live-interactions.md)、[`cloud-decision-fast-path.md`](cloud-decision-fast-path.md)、[`embodied-device-control.md`](embodied-device-control.md)

---

## 1. 背景、现状边界与根因诊断

### 1.1 现状代码链路与缺口核验

| 层级 | 现有实现位置（`file:line`） | 现状行为与缺口 |
| --- | --- | --- |
| 语音模态弹窗 | `apps/web/src/routes/(messaging)/_modules/voice-call-modal.tsx:419`（共 `423 / 450` 行） | 仅渲染 `<RealtimeCopilotPanel conversationId={conversationId} />`，未传入 `targetId`；文件距 `ui-component` `450` 行硬上限仅剩 `27` 行，选择器必须内聚在 `RealtimeCopilotPanel` 子树内。 |
| 实时副驾面板与会话 Hook | `realtime-copilot-panel.tsx:67-79`（`165` 行）、`use-realtime-copilot-session.ts:162-167, 208-238`（`489` 行） | `props.targetId` 缺省为 `undefined` 时仍固定传 `enableVideo: true` 且无条件建立 `sendonly` 视频轨；交互式 `stop()`（第 `367-385` 行）先同步 `ws.close(1000, "teardown")` 再发 `sendBeacon`，与 `ws_disconnect` 存在竞态；`showVideo = active && !session.privacyBlocked` 在纯语音或断连时未隐藏空 `<canvas>`。 |
| WebRTC 客户端 | `apps/web/src/routes/(messaging)/_modules/realtime-webrtc-client.ts:34-49, 209-211`（`498` 行） | `#openConnection` 无条件调用 `pc.addTransceiver("video", { direction: "sendonly" })`；距 `domain-module` `500` 行软警告阈值仅剩 `2` 行。 |
| 服务端会话创建与工具挂载 | `realtime-session-manager.ts:174-261, 356-376, 491-550`、`realtime-coordinator.ts:183-219, 365-455, 478-502` | (1) `input.targetId === undefined` 时未创建 `poller`/`toolBridge`，但上游 `createLiveInteraction` 仍挂载 3 个设备工具且注入“可通过 1 FPS 视频流观察屏幕”的系统提示词；(2) `input.targetId !== undefined` 时创建前未校验目标在线与围栏兼容性（离线/伪造 `targetId` 仍消耗每分钟 5 次的临时 Token 配额并建连）；(3) `stopSession` 先启动 `#stopAndFinalize` 再 `this.#sessions.delete(id)`，且先 `await #teardownUpstream`（最慢达 `9s`）后才触发 `#onSessionStopped` 停 `poller`；`#onSessionStopped` 从未清理 `this.#fences`。 |
| 1 FPS 帧轮询器与围栏刷新 | `realtime-frame-poller.ts:188-235`、`realtime-coordinator.ts:170-181` | (1) `refreshLiveFence` 无独立超时，远程节点假死时可能悬挂至底层 `15s` 命令超时；(2) `RealtimeFramePoller.#poll` 在目标断连抛错或 `frame === undefined` 时仅记日志返回，**不清空 `FrameFenceRing`**（`< 5s` 缓存旧帧仍可通过 Signal 2）且**不通知前端清空残留画面与 WebRTC 视频轨**。 |
| `device-control` 快照与围栏判定 | `plugins/device-control/src/fast-path-gateway.ts:170-203`、`ws-gateway-events.ts:125-167`、`ws-gateway.ts:266-269` | (1) `fast-path-gateway.ts:184` 对宣告 `TSKB_EXT_FENCE_V1` 的远程节点硬编码 `supported: true`，漏检 `target.capabilities.includes("frame.capture")`（内置节点第 `199` 行则检查了 `frame.capture`）；(2) `buildGatewaySnapshot` 未暴露 `tskbExtFenceV1`，前端无法与服务端 `toLiveFence` 对齐过滤不支持实时围栏的旧版远程节点；(3) `refreshLocalProviders` 无冷却节流，目标断连后 1 Hz Poller 会每秒触发本地 ADB/SSH 全量探测。 |

### 1.2 设计目标与非目标

- **目标**：
  1. 在 `RealtimeCopilotPanel` 内提供零弹窗遮挡的目标设备选择器（支持单目标自动预选、多目标显式必选、纯语音模式、在线状态/接管/策略运行徽标与手动刷新），`voice-call-modal.tsx` 保持 `423` 行零改动。
  2. 建立前端快照过滤与服务端 `DEVICE_FENCE_STATE_RPC` 1:1 对齐的实时围栏准入判据，消除 `fast-path-gateway.ts:184` 远程无 `frame.capture` 漏判。
  3. 实施无 TOCTOU 竞态、零配额浪费的双阶段目标校验（前置无副作用校验 + 握手后权威 `refreshLiveFence` 与失败回滚审计）以及 `1.5s` 有界围栏刷新与单调 Epoch 防迟到脏写。
  4. 闭合纯语音会话全栈隔离（上游 `tools: []`、纯语音系统提示词、WebRTC 不建视频轨、服务端硬拒绝工具调用）与会话中目标断连防护（`frameRing.clear()` 清空 `< 5s` 旧帧、去重停帧通知、WebRTC 置空视频轨且不误亮隐私徽标）。
  5. 闭合前后端停机时序（服务端先删 `#sessions`、单次释放租约保持 `leaseCount`、立即停 `poller`/`toolBridge` 再吊销上游；前端 `stopLiveSessionGracefully` + `live.stopping` 守卫优雅停机）。
- **非目标**：
  1. **不支持活跃会话中途热切换 `targetId`**：`FrameFenceRing`、`RealtimeFramePoller`、`RealtimeToolBridge`、上游工具声明与 `TargetExecutionLeaseManager` 均按会话生命周期绑定单一 `targetId | null`；切换设备须先停止当前会话。
  2. 不新增平行目标列表 RPC，统一复用既有 `DEVICE_SNAPSHOT_RPC = "device-control.snapshot"`。

---

## 2. 跨包契约与 `device-control` 对齐（`packages/contracts` & `plugins/device-control`）

### 2.1 RPC 路由与前端查询策略

- **调用通道**：复用 `client.admin.plugins.rpc({ pluginId: "device-control", method: DEVICE_SNAPSHOT_RPC, input: {} })`（`apps/server/src/services/plugin-rpc-registry.ts:48-50` 要求完整前缀方法名 `"device-control.snapshot"`）。
- **插件门控与缓存同步**：
  1. 先订阅 `orpc.admin.plugins.list.queryOptions()` 定位 `id === "device-control"` 行；仅当 `row !== undefined && row.enabled === 1 && row.lifecycle?.quarantinedAt == null && row.config.enabled !== false && row.status?.code !== "status_disabled"` 时启用快照查询。
  2. `queryKey` 绑定 `["plugin-rpc", DEVICE_SNAPSHOT_RPC, row.enabled, row.status?.code ?? "", row.status?.metrics?.nodes ?? 0, row.status?.metrics?.targets ?? 0]`，自动联动全局 SSE `"plugin.status"`（`apps/web/src/lib/use-event-stream.ts:24, 105-115`）；同时配置 `refetchOnMount: "always"`、`refetchInterval: 10_000`（覆盖目标同数量替换与 `humanYieldUntilMs` 变化）、`retry: false`，并提供手动刷新按钮与 `TARGET_UNAVAILABLE` 自动失效重拉。

### 2.2 字段剥离快照 Schema 与准入纯函数（`packages/contracts/src/realtime-copilot.ts`）

使用默认字段剥离（strip，非 `.strict()`）Zod 对象，在客户端解析边界即剥离 `remoteAddress`、`hostname`、`authActorId`、`events`、`watchers` 等无关或敏感字段：

```ts
export const realtimeDeviceTargetItemSchema = z.object({
	autopilot: z.object({ active: z.boolean() }).optional(),
	capabilities: z.array(deviceCapabilitySchema).min(1).max(16),
	humanYieldUntilMs: z.number().int().nonnegative().optional(),
	label: z.string().trim().min(1).max(256),
	platform: devicePlatformSchema,
	resolution: deviceResolutionSchema,
	targetId: z.string().trim().min(1).max(128),
});

export const realtimeDeviceNodeSummarySchema = z.object({
	builtin: z.boolean().optional(),
	nodeId: z.string().trim().min(1).max(128),
	nodeName: z.string().trim().min(1).max(256),
	targets: z.array(realtimeDeviceTargetItemSchema).readonly(),
	tskbExtFenceV1: z.boolean().optional(),
});

export const deviceControlTargetSnapshotSchema = z.object({
	enabled: z.boolean(),
	listening: z.boolean(),
	nodes: z.array(realtimeDeviceNodeSummarySchema).readonly(),
});

export function isRealtimeEligibleDeviceTarget(
	node: Pick<RealtimeDeviceNodeSummary, "builtin" | "tskbExtFenceV1">,
	target: Pick<RealtimeDeviceTargetItem, "capabilities">,
): boolean {
	return (
		target.capabilities.includes("frame.capture") &&
		(node.builtin === true || node.tskbExtFenceV1 === true)
	);
}
```

### 2.3 `plugins/device-control` 三处精确修正

1. `plugins/device-control/src/config.ts`：`ConnectedDeviceNodeSummary` 新增 `readonly tskbExtFenceV1?: boolean;`。
2. `plugins/device-control/src/ws-gateway-events.ts:134-146`：`buildGatewaySnapshot` 在 `session.extensions?.includes(TSKB_EXT_FENCE_V1) === true && session.agentBootNonce !== undefined` 时展开 `{ tskbExtFenceV1: true }`。
3. `plugins/device-control/src/fast-path-gateway.ts:184`：将远程 `tskbExtFenceV1` 分支的 `supported: true` 修正为 `supported: target.capabilities.includes("frame.capture")`，与内置分支（第 `199` 行）及 `isRealtimeEligibleDeviceTarget` 完全一致。

---

## 3. 服务端会话目标校验、断连围栏与停机时序

### 3.1 双阶段无 TOCTOU 目标校验与纯语音会话隔离

1. **阶段 A — 前置无副作用校验（零配额损耗、零 `#fences` 预写）**：
   - `RealtimeSessionManagerOptions`（`realtime-session-core.ts:146-169`）新增 `readonly verifyTarget?: ((targetId: string) => Promise<void>) | undefined;`。
   - `RealtimeSessionManager.createSession`（`realtime-session-manager.ts:174-187`）在 `realtimeSessionCreateInputSchema.parse(params)` 之后、`#mintLimiter.reserve` 与 `#supersedeActiveSessions` **之前**，当 `input.targetId !== undefined` 时调用 `await this.#verifyTarget?.(input.targetId)`。
   - `verifyRealtimeSessionTarget`（`realtime-tool-wire.ts`）调用受 `1_500ms` 超时保护的 `DEVICE_FENCE_STATE_RPC`，校验 `DeviceTargetFenceStateSchema` 且 `toLiveFence(state) !== undefined`；失败抛 `new RealtimeSessionError("TARGET_UNAVAILABLE", "The selected device target is unavailable.")`（不预写 `#fences`）。
   - `realtime-session-manager.ts:299-310` 将 `"TARGET_UNAVAILABLE"` 纳入 `denied` 审计集合并在 `payload` 记录 `targetId: input.targetId ?? null`；`apps/server/src/rpc/realtime.ts:14-62` 映射 `TARGET_UNAVAILABLE` -> HTTP `400 BAD_REQUEST`。
2. **纯语音模式（`input.targetId === undefined`）**：
   - 上游 `createRealtimeInteraction` 传 `tools: []` -> `request.tools === undefined` -> `ai-provider-live-gemini.ts:177, 188, 219` 输出 `body.tools: []`（不触发 `gemini-live-1` 工具默认 `thinking_level: "low"`）。
   - `realtime-session-core.ts` 新增 `REALTIME_VOICE_ONLY_SYSTEM_INSTRUCTION`，`resolveRealtimePrompt`（`realtime-session-interaction.ts:73-78`）在 `input.targetId === undefined` 且无自定义 resolver 时启用该提示词。
   - `TsukaimaLiveWebRtcClientOptions`（`realtime-webrtc-client.ts:38`）新增 `readonly enableVideo?: boolean | undefined;`；`#openConnection`（第 `209` 行）仅当 `options.enableVideo ?? options.ticket.targetId !== null` 为真时调用 `pc.addTransceiver("video", { direction: "sendonly" })`；`useRealtimeCopilotSession` 传入 `enableVideo: targetId !== undefined`。
3. **阶段 B — 上游握手后权威围栏刷新与审计回滚**：
   - `#startSessionState`（`realtime-coordinator.ts:422-426`）执行 `await this.refreshLiveFence(handle.targetId)`；若 `!this.#fences.has(handle.targetId)`，抛 `RealtimeSessionError("TARGET_UNAVAILABLE", ...)`。
   - `LifecycleRealtimeCoordinator.createSession` 的 `catch` 块调用 `await this.#manager.stopSession(ticket.realtimeSessionId, { orphaned: true, reason: "stop" })` 回滚 Token 与上游 Interaction；当 `error.code === "TARGET_UNAVAILABLE"` 时补写 `action: "realtime.session.create", result: "denied", reason: "TARGET_UNAVAILABLE", payload: { ..., stage: "post_handshake_fence", targetId: handle.targetId }` 审计后重抛。

### 3.2 内聚超时的 `refreshLiveFence`、Poller 清环停帧与本地刷新冷却

1. **`refreshLiveFence` 内置 `1_500ms` 超时与单调 Epoch 防脏写**：
   - `LifecycleRealtimeCoordinator` 维护 `#fenceEpochs = new Map<string, number>()`，由 `realtime-tool-wire.ts` 辅助器实现 `REALTIME_FENCE_REFRESH_TIMEOUT_MS = 1_500`：使用 `#scheduler.setTimeout` 并在 `finally` 必定调用 `#scheduler.clearTimeout` 及清理 `#fenceRefresh`。
   - 超时或 RPC 抛错时递增该 `targetId` 的 `#fenceEpochs` 并执行 `this.#fences.delete(targetId)`；迟到解析的悬挂 RPC 因 `epoch` 失配被静默丢弃，绝不脏写 `#fences`。
2. **`RealtimeFramePoller` 清空 `FrameFenceRing` 与语义化停帧广播**：
   - `RealtimeFramePoller.#poll`（`realtime-frame-poller.ts:188-235`）在 `invokeRpc` / 解析抛错或 `blockedReason === undefined && observation.frame === undefined` 时：
     - 调用 `this.#frameRing.clear()`（`frame-fence-ring.ts:87`，清空环内全部 `< 5s` 旧帧使后续 `act` 立即以 `STALE_REFERENCE_FRAME` 拒绝，同时不影响待决 Signal 4 审批已通过 `snapshot()` 深拷贝冻结的帧副本）；
     - **不递增** `this.#lastFrameSeq`，以 `frameSeq: Math.max(0, this.#lastFrameSeq)` 与边沿去重 `#lastBlockedReason` 发送 `emitPrivacyBlock`（`reason: "TARGET_UNAVAILABLE"` 或 `observation.frameUnavailableReason ?? "FRAME_UNAVAILABLE"`），恢复正常帧时重置 `#lastBlockedReason = undefined`。
   - 客户端解耦 `videoVisible` 与 `privacyBlocked`：收到 `realtime.frame.privacy_blocked` 时一律清空画布、`setVideoTrack(null)` 并置 `videoVisible = false`；仅当 `reason !== "TARGET_UNAVAILABLE" && reason !== "FRAME_UNAVAILABLE"` 时置 `privacyBlocked = true`（不误亮隐私徽标）。
3. **`refreshLocalProviders` 无字段 `WeakMap` 冷却**：
   - `plugins/device-control/src/ws-gateway-target-routing.ts` 导出 `WeakMap` 支撑的 `runThrottledLocalRefresh(owner, hooks, 5_000)`，`ws-gateway.ts:266-269` 单行委托，抑制断连后 1 Hz ADB/SSH 探测风暴且不在 `ws-gateway.ts` 增加类字段。

### 3.3 无竞态停机顺序（服务端 `leaseCount` 保持 + 前端 `live.stopping` 优雅停机）

1. **服务端 `RealtimeSessionManager.stopSession` 与 `#stopAndFinalize`（`realtime-session-manager.ts:356-376, 491-550`）**：
   - `stopSession` **先**执行 `this.#sessions.delete(realtimeSessionId)`（及 `if (this.#sessions.size === 0) this.#liveness.stop()`），**再**启动 `session.stopPromise = this.#stopAndFinalize(session, options)`。
   - `#stopAndFinalize` 顶部**先且仅调用一次** `const leaseCount = this.#leaseManager?.releaseByOwner(session.realtimeSessionId) ?? 0;`（早于 `toolBridge.dispose()`，保持审计 `leaseCount` 与单次 `releaseByOwner` 调用契约），紧接着 `await this.#onSessionStopped?.(session.realtimeSessionId, { orphaned, reason, targetId: session.targetId })`（立即停 `poller`、销毁 `toolBridge`、关控制 WS），最后将 `leaseCount` 传入 `#teardownUpstream(session, orphaned, leaseCount)` 执行上游吊销。
   - `#onSessionStopped` 在 `info.targetId !== null && !this.#manager.listSessions().some((s) => s.realtimeSessionId !== realtimeSessionId && s.targetId === info.targetId)` 时同步清理 `#fences` 与 `#fenceEpochs`（`shutdown()` 中亦清空 `#fenceEpochs`）。
2. **前端 `stopLiveSessionGracefully` 与 `live.stopping` 守卫（`R3-L1`）**：
   - `LiveRealtimeSession` 增加 `stopping: boolean` 字段（初始 `false`），与 `stopInFlightRef = useRef<{ realtimeSessionId: string; teardownToken: string } | null>(null)` 配合；`start()` 在 `stopInFlightRef.current !== null` 时拒绝重入，面板在 `status === "stopping"` 时禁用 Stop 按钮。
   - 交互式点击 `Stop`：置 `live.stopping = true`、`status = "stopping"`，记录 `stopInFlightRef.current`，立即停本地麦克风轨、清空销毁 `compositor` 并调用 `void live.client.complete()` 切断音视频上行，但**暂不关闭 `live.ws` 且暂不清空 `teardownToken`**（防止 `ws.close` 抢跑触发 `reason: "ws_disconnect"`）；在 `live.stopping === true` 期间，`handleControlMessage`、`ws.onerror` 与 `ws.onclose` 忽略服务端因 `stopSession` 主动下发的 `realtime.session.closed` 与 `close(1000, "session_closed")` 事件，防止误闪 `errorKey: "connection"`。
   - 随后 `await` 带 `3_500ms` 超时的 `client.admin.realtime.stopSession({ realtimeSessionId })`：成功则清 `stopInFlightRef` 并执行 `teardownLiveSessionResources(live, false)` 收尾置 `"stopped"`；若超时/抛错或等待期间触发 `pagehide`/卸载，则凭 `stopInFlightRef` 调用 `stopSessionByBeacon(id, token)` 兜底销毁。

---

## 4. 选择器组件架构与交互规则

1. **挂载位置**：置于 `RealtimeCopilotPanel` 内 Start 按钮上方，`voice-call-modal.tsx` **保持 `423` 行零改动**。
2. **受控 / 自托管零侵入双分支**：
   - `RealtimeTargetSelector`（`realtime-target-selector.tsx`）：零查询 Hook 纯展示组件，采用原生受控 `<select>`（规避 `VoiceCallModal` `z-50` 层叠遮挡，支持 `renderToStaticMarkup` 纯静态测试），所有文案通过静态 `switch` 调用 `m.realtime_copilot_*()`（遵守 `apps/web/.oxlintrc.paraglide.json` `paraglide/no-dynamic-message-access`）。
   - `RealtimeCopilotPanel`：`props.targetId !== undefined` 时走无 `useQuery` 的受控子视图（无 `QueryClientProvider` 环境亦可直接渲染）；`props.targetId === undefined` 时挂载 `useRealtimeDeviceTargets` + `RealtimeTargetSelector`。
3. **默认选中与锁定**：`1` 个兼容目标自动预选；`>= 2` 个默认停在占位项 `""` 并禁用 Start（强制显式选设备或 `"__voice_only__"`）；`0` 个或插件禁用回退纯语音。`ACTIVE_STATUSES.has(session.status)`（含 `"stopping"`）期间锁定 `<select>` 与刷新按钮；画布显示条件为 `active && effectiveTargetId !== undefined && session.videoVisible`。

---

## 5. 前端状态机与中英文 i18n 文案表

### 5.1 状态机（`deriveRealtimeTargetSelectorState`）

| `kind` | 判定条件 | `<select>` | Start / Stop 按钮 | 文案键 |
| --- | --- | --- | --- | --- |
| `plugin_disabled` | 插件未安装、`enabled !== 1`、隔离或配置关闭 | 禁用（纯语音） | Start 可点（纯语音） | `realtime_copilot_target_plugin_disabled` |
| `loading` | 插件已启用，首次快照加载中 | 禁用 | Start 禁用 | `realtime_copilot_target_loading` |
| `rpc_error` | 快照 RPC 或 Schema 失败 | 可选纯语音 + 重试 | 选纯语音后可点 | `realtime_copilot_target_load_failed` |
| `empty_targets` | 兼容在线目标数为 `0` | 禁用（纯语音）+ 刷新 | Start 可点（纯语音） | `..._target_empty` / `..._unsupported_only` |
| `ready_unselected` | 兼容目标 `>= 2` 且未选定目标或纯语音 | 可选 + 刷新 | **Start 禁用** | `realtime_copilot_target_select_prompt` |
| `ready_selected` | 已选兼容 `targetId` 或 `"__voice_only__"` | 可选 + 刷新 | Start 可点 | 按需展示 `takeover` / `busy` 徽标 |
| `locked_active` | `sessionActive` 且绑定目标在线（或纯语音会话） | **禁用** | Stop（`stopping` 时禁用） | `realtime_copilot_target_locked_hint` |
| `active_target_disconnected` | `sessionActive` 且绑定 `boundTargetId` 已不在快照中 | **禁用** | Stop + 本地 `blankVideo()` | `role="alert"`: `..._target_disconnected_live` |
| `idle_target_offline` | 非活跃态下原选 `selectedTargetId` 已离线 | 可重选 | 回退单目标预选或多目标待选 | `realtime_copilot_target_went_offline` |

### 5.2 中英文 i18n 键名文案表（`apps/web/messages/en.json` & `zh-cn.json`）

| i18n Key | `en.json` | `zh-cn.json` |
| --- | --- | --- |
| `realtime_copilot_target_label` | `"Device target"` | `"控制目标设备"` |
| `realtime_copilot_target_placeholder` | `"Select a device target…"` | `"请选择目标设备…"` |
| `realtime_copilot_target_voice_only` | `"Voice only (no device control)"` | `"仅语音对话（不绑定设备）"` |
| `realtime_copilot_target_refresh` | `"Refresh targets"` | `"刷新设备列表"` |
| `realtime_copilot_target_loading` | `"Loading connected devices…"` | `"正在加载已连接设备…"` |
| `realtime_copilot_target_plugin_disabled` | `"Device Control plugin is disabled. Co-pilot will run in voice-only mode."` | `"设备控制插件未启用，实时副驾将以纯语音模式运行。"` |
| `realtime_copilot_target_load_failed` | `"Unable to load device targets. Retry or continue in voice-only mode."` | `"无法加载设备目标列表，请重试或选择纯语音模式继续。"` |
| `realtime_copilot_target_empty` | `"No online device targets found. Connect a device or start in voice-only mode."` | `"暂无在线设备目标，请先连接设备或以纯语音模式启动。"` |
| `realtime_copilot_target_unsupported_only` | `"Connected devices do not support realtime screen fencing. Running in voice-only mode."` | `"当前已连接设备不支持实时屏幕安全围栏，将以纯语音模式运行。"` |
| `realtime_copilot_target_select_prompt` | `"Choose a target device or select voice-only mode before starting."` | `"启动前请先选择要绑定的目标设备，或选择仅语音模式。"` |
| `realtime_copilot_target_locked_hint` | `"Stop the active co-pilot session to switch device targets."` | `"如需切换目标设备，请先停止当前实时副驾会话。"` |
| `realtime_copilot_target_went_offline` | `"The previously selected device went offline. Please choose another target."` | `"原选中的设备已离线，请重新选择目标。"` |
| `realtime_copilot_target_disconnected_live` | `"Target device disconnected. Screen vision and device actions are paused — stop the session to switch targets."` | `"目标设备已断开连接，屏幕画面与设备操作已自动中止；请停止会话后重新选择目标。"` |
| `realtime_copilot_target_badge_takeover` | `"human takeover"` | `"人工接管中"` |
| `realtime_copilot_target_badge_busy` | `"policy active"` | `"策略运行中"` |
| `realtime_copilot_target_badge_unsupported` | `"unsupported"` | `"不支持实时围栏"` |
| `realtime_copilot_error_target` | `"The selected device target is offline or unavailable."` | `"所选目标设备已离线或不可用。"` |

---

## 6. 安全不变量

1. **鉴权与同源边界**：`admin.plugins.*`、`admin.realtime.*` 强制走 `adminBase`；控制 WS 与 `beacon-stop` 保持 `trustedBrowserRequest` 与常量时间 `teardownToken` 校验。
2. **双阶段无 TOCTOU 目标门控**：创建前无副作用校验 `DEVICE_FENCE_STATE_RPC`（在线 + `frame.capture` + `supported === true`），握手后二次权威刷新 `#fences`，任一失败必回滚并记 `result: "denied"` 审计。
3. **`targetId === null` 全栈隔离**：上游 `body.tools: []` + 纯语音系统提示词 + WebRTC 不建视频轨 + 服务端 `toolBridge === undefined` 硬拒绝（`TARGET_UNAVAILABLE`）。
4. **断连清环与停轨**：Poller 异常或缺帧立即 `frameRing.clear()` 并推送去重 `realtime.frame.privacy_blocked`，驱动 WebRTC `setVideoTrack(null)` 停帧且不误亮隐私徽标。
5. **有界围栏刷新、双阶段审批与无竞态停机**：`refreshLiveFence` 内置 `1.5s` 超时与 `#fenceEpochs` 防脏写；保留 `400ms` `armDelay` 与 `APPROVAL_PENDING_MUTEX`；服务端先删会话映射、单次释放租约、停本地 Poller/Bridge 再吊销上游；前端在 `live.stopping` 守卫下等 `stopSession` 完成后才解锁重选。
6. **`device.shell` / `device_exec` 永久封禁**：根 `AuthChain` 及所有派生 Goal 永久剥夺 `device.shell` 与 `device_exec` / `device-control.exec`。

---

## 7. 文件行数预算与完整改动清单（零超限、零新增软警告）

| 文件路径 | 操作 | 基线 (`wc -l`) | 目标上限 | 预算类别（警告 / 上限） | 改动摘要 |
| --- | --- | ---: | ---: | --- | --- |
| `packages/contracts/src/realtime-copilot.ts` | 修改 | `149` | `< 200` | `contract-or-schema` (`350 / 550`) | 字段剥离版 `deviceControlTargetSnapshotSchema` |
| `plugins/device-control/src/config.ts` | 修改 | `93` | `< 110` | `domain-module` (`500 / 700`) | `ConnectedDeviceNodeSummary.tskbExtFenceV1?: boolean` |
| `plugins/device-control/src/fast-path-gateway.ts` | 修改 | `665` | `<= 666` | `domain-module` (`500 / 700`) | 第 `184` 行要求 `frame.capture` |
| `plugins/device-control/src/ws-gateway-events.ts` | 修改 | `693` | `<= 698` | `domain-module` (`500 / 700`) | `buildGatewaySnapshot` 展开 `tskbExtFenceV1` |
| `plugins/device-control/src/ws-gateway-target-routing.ts` | 修改 | `461` | `< 495` | `domain-module` (`500 / 700`) | `WeakMap` 版 `runThrottledLocalRefresh(owner, hooks, 5_000)` |
| `plugins/device-control/src/ws-gateway.ts` | 修改 | `696` | `<= 698` | `domain-module` (`500 / 700`) | `refreshLocalProviders` 无字段单行委托 |
| `apps/server/src/services/realtime/realtime-session-core.ts` | 修改 | `382` | `< 410` | `domain-module` (`500 / 700`) | `TARGET_UNAVAILABLE`、纯语音提示词、`verifyTarget`、`StopInfo.targetId` |
| `apps/server/src/services/realtime/realtime-session-interaction.ts` | 修改 | `156` | `< 180` | `domain-module` (`500 / 700`) | 无目标时切换纯语音默认提示词 |
| `apps/server/src/services/realtime/realtime-session-manager.ts` | 修改 | `628` | `< 655` | `domain-module` (`500 / 700`) | 前置 `verifyTarget`、无目标传 `tools: []`、`stopSession` 先删 Map + 单次 `releaseByOwner` + 前置 `#onSessionStopped` |
| `apps/server/src/services/realtime/realtime-frame-poller.ts` | 修改 | `258` | `< 320` | `domain-module` (`500 / 700`) | 异常/缺帧执行 `frameRing.clear()` + 不推进 `frameSeq` 去重推送 `emitPrivacyBlock` |
| `apps/server/src/rpc/realtime.ts` | 修改 | `148` | `< 170` | `rpc-handler` (`250 / 400`) | `TARGET_UNAVAILABLE` -> `400 BAD_REQUEST` |
| `apps/server/src/lifecycle/realtime-tool-wire.ts` | 修改 | `283` | `< 435` | `domain-module` (`500 / 700`) | `verifyRealtimeSessionTarget`、`1.5s` 超时与 Epoch 围栏刷新器、`createCoordinatorWsBridge` |
| `apps/server/src/lifecycle/realtime-coordinator.ts` | 修改 | `688` | `< 685` | `domain-module` (`500 / 700`) | 双阶段校验与回滚审计、`#fenceEpochs`、防重引用清理 `#fences`、抽离 `#createWsBridge` |
| `apps/web/src/routes/(messaging)/_modules/realtime-webrtc-client.ts` | 修改 | `498` | `<= 500` | `domain-module` (`500 / 700`) | 无新字段 `enableVideo` 门控 `addTransceiver("video")` |
| `apps/web/src/routes/(messaging)/_modules/realtime-copilot-logic.ts` | 修改 | `273` | `< 320` | `domain-module` (`500 / 700`) | `errorKey: "target"` 与阻塞原因判定纯函数 |
| `apps/web/src/routes/(messaging)/_modules/realtime-copilot-session-runtime.ts` | 修改 | `290` | `< 460` | `domain-module` (`500 / 700`) | `LiveRealtimeSession.stopping` + `stopLiveSessionGracefully` |
| `apps/web/src/routes/(messaging)/_modules/use-realtime-copilot-session.ts` | 修改 | `489` | `<= 500` | `domain-module` (`500 / 700`) | `stopInFlightRef`、`live.stopping` 守卫、`videoVisible` 与 `privacyBlocked` 解耦 |
| `apps/web/src/routes/(messaging)/_modules/use-realtime-device-targets.ts` | **新增** | `0` | `< 370` | `domain-module` (`500 / 700`) | 插件/快照查询（含 `10s` 保底刷新）与 `deriveRealtimeTargetSelectorState` |
| `apps/web/src/routes/(messaging)/_modules/realtime-target-selector.tsx` | **新增** | `0` | `< 180` | `ui-component` (`300 / 450`) | 零 Hook 纯展示选择器（静态 `switch` Paraglide 调用） |
| `apps/web/src/routes/(messaging)/_modules/realtime-copilot-panel.tsx` | 修改 | `165` | `< 250` | `ui-component` (`300 / 450`) | 受控/自托管双分支、`videoVisible` 画布门控、`stopping` 按钮禁用 |
| `apps/web/src/routes/(messaging)/_modules/voice-call-modal.tsx` | **不改** | `423` | `423` | `ui-component` (`300 / 450`) | 零改动（`<= 425` 行） |
| `apps/web/messages/en.json` & `zh-cn.json` | 修改 | `1484` | `1501` | JSON | 同步新增 17 组中英文词条 |

---

## 8. 测试计划（100% 合成数据）

1. **契约、插件与 RPC 测试**：`packages/contracts/src/realtime-copilot.test.ts`（敏感字段剥离）、`plugins/device-control/src/realtime-target-snapshot.test.ts`（远程无 `frame.capture` 时 `supported: false`、`tskbExtFenceV1` 快照字段、`5s` 本地刷新冷却）、`apps/server/tests/realtime-rpc.test.ts`（`TARGET_UNAVAILABLE: 400` 穷举映射）。
2. **服务端目标绑定与时序单测（`apps/server/tests/realtime-target-binding.test.ts`）**：
   - 前置校验拒绝不存在/`!supported` 目标（零上游创建、零 Token 签发、单条 `denied` 审计）及握手期 TOCTOU 回滚 + `post_handshake_fence` `denied` 审计。
   - `refreshLiveFence` `1_500ms` 超时后清理 `#fenceRefresh` 与定时器，且迟到解析的旧 RPC 因 `#fenceEpochs` 失配绝不脏写 `#fences`。
   - Poller 断连/缺帧调用 `frameRing.clear()` 使 `< 5s` 旧帧立即失效（`STALE_REFERENCE_FRAME`），同时已挂起 Signal 4 审批仍可凭快照正常决议，控制 WS 收到去重 `TARGET_UNAVAILABLE` / `FRAME_UNAVAILABLE`。
   - 停机时序：上游吊销慢响应期间 `poller.running === false` 且 `leaseManager` 单次释放（`realtime-session-liveness.test.ts` 与 `realtime-session-lifecycle-integration.test.ts` 全绿），单会话与多会话共享目标下 `#fences` 引用清理精确。
3. **前端与门禁测试**：`realtime-webrtc-client.test.ts`（`enableVideo: false` 跳过视频轨）、`realtime-target-selector.test.tsx`（9 状态机、优雅停机 `live.stopping` 屏蔽正常关流误报错并保留 `teardownToken` 供 `pagehide` 兜底、断连隐藏画布但不亮隐私徽标、受控面板免 `QueryClientProvider` 渲染），并通过 `bun run check:budget`、`check:i18n`、`lint:i18n`、`typecheck`、`lint` 与 `bun test`。

---

## 9. 未决问题清单（演进决策项）

1. **多设备（`>= 2` 个兼容目标）默认策略**：当前默认停在占位项并禁用 Start 防误控；后续是否引入 `localStorage` 记忆最近一次 `targetId`？
2. **会话中目标断连处置**：当前默认停推视频轨与工具并横幅告警（保留语音流）；是否需提供可配置的后端自动 `stopSession` 挂断策略？
3. **`TARGET_UNAVAILABLE` HTTP 状态码**：当前映射为 `400 BAD_REQUEST`；是否需细分为 `404 NOT_FOUND`（目标不存在）与 `409 CONFLICT`（目标不支持围栏）？
4. **未来多操作员目标隔离**：当前依托单管理员 `AuthService`；未来多租户化时是否新增按 `authActorId` 过滤的 `device-control.listRealtimeTargets` 专用 RPC？
5. **从设备卡片一键拉起带绑定 `targetId` 的语音副驾**：`RealtimeCopilotPanel` 已保留受控 `targetId` 属性，后续是否在 `DeviceTargetCard` 增加快捷发起入口？
