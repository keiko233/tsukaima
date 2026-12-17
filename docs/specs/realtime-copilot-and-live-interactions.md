# Realtime Co-Pilot Agent and Gemini Live Interactions Integration Specification

Status: Reviewed & Approved (3-Agent Cross-Review Passed — 3 Rounds, 49 Findings Resolved, 0 Open Issues) — Ready for Batch 1–4 Implementation
Baseline: `v0.65.0` (`06b40b8`)
Owner: `@tsukaima/contracts`, `@tsukaima/sdk`, `@tsukaima/core`, `@tsukaima/server`, `@tsukaima-plugin/device-control`, `@tsukaima-plugin/speech-generation`, `@tsukaima/web`, `tools/device-agent-linux`
Related specs: `cloud-decision-fast-path.md`, `embodied-device-control.md`, `linux-native-agent-and-binary-transport.md`, `goal-execution-surface.md`, `speech-and-persona-voice.md`, `agent-workflow-isolation-and-bidirectional-steer.md`, `core-plugin-decoupling-and-pruning.md`, `module-decomposition-and-file-budget.md`
Related ADRs: `0010-tanstack-ai-harness.md`, `0011-goal-execution-surface.md`, `0012-goal-notebook-memory.md`

## 1. Problem Statement & Architectural Boundary

Tsukaima (`v0.65.0`, `06b40b8`) currently separates live voice conversation and embodied device operation into two disjoint execution loops:

1. **Cascaded Pseudo-Duplex Voice Loop (`plugins/speech-generation/src/realtime-stream.ts` + `VoiceCallModal`)**:
   - Streams `16 kHz` PCM over `/ws/plugins/speech-generation/stream`, segments speech via local/server RMS (`RealtimePcmVad`), runs sequential `STT (/audio/transcriptions)` -> `LLM (context.models.complete)` -> `IncrementalSentenceSplitter` -> `TTS (synthesizeSpeech)`, and hard-aborts turns on `vad.speech_start`.
   - Cannot distinguish brief listener backchannels (`"yeah"`, `"嗯"`, `"got it"`) from genuine redirections, incurs 3-stage cascaded latency, and lacks continuous live visual awareness of a controlled device screen while speaking.
2. **Discrete Turn-Based Device Goal & Fast-Path Loop (`DeviceGoalAdapter` + `FastPathRunner`)**:
   - `DeviceGoalAdapter` executes background multi-step device workflows via discrete `TanStackConversationHost.submitBackgroundTurn()` text/image prompts (`GOAL_DONE:` / `GOAL_FAST_SUBGOAL:`), delegating bounded high-speed visual UI loops (`>= 4` steps) to `FastPathRunner` (`decision.fast` classifier + `TSKB_EXT_FENCE_V1` dual-epoch CAS fencing).

Google's **Live Interactions API (`v1beta`)** introduces **`gemini-live-duplex-1`** (full-duplex simultaneous audio listening, 1 FPS live vision, parallel background reasoning, and 24 kHz speech output on one shared timeline) alongside **`gemini-live-1`** (GA 70+ language turn-based live voice with barge-in, `output.interrupted`, and discrete `input` turns).

### 1.1 Why `gemini-live-duplex-1` Cannot Be Wired as a `TanStackModelAdapterPort` or Background `DeviceGoalAdapter`

1. **Disjoint Wire Protocol**: `gemini-live-duplex-1` runs exclusively on the `v1beta` Live Interactions API (`POST /v1beta/interactions`, `POST /v1beta/interactions/{id}:webrtc`, and `wss://generativelanguage.googleapis.com/v1beta/interactions/live`). Neither `generateContent`, `BidiGenerateContent`, nor `Structured outputs` is supported.
2. **No Mid-Session Discrete Text Turns**: `gemini-live-duplex-1` rejects mid-session discrete `input` turns (only create-time `input_mode: "silent"` step seeding is supported), breaking `DeviceGoalAdapter`'s per-step prompt loop.
3. **Unbroken Audio Clock, 60s Idle Death Timer & Duration Billing**: Direct WebSocket Duplex sessions require continuous `16 kHz` PCM (`0x00` silence chunks every `100–500 ms` during pauses and tool calls) and terminate after a strict `60s` `session_idle_timeout`. Sessions bill per connected second (`$0.09/min` audio, `$0.105/min` audio + 1 FPS video, plus `$1.50/$7.50` per `1M` thinking input/output tokens; `$0.02/min` standby pending) and are explicitly not for always-on background polling.
4. **1 FPS Visual Ceiling vs. Fast-Path Precision**: Frames above `1 FPS` per `stream_id` are silently dropped. Unattended multi-step UI actuation remains strictly faster, cheaper, and safer on `FastPathRunner`.
5. **Async Tool Latency Cap (`< 15–20s`), Missing Server Tool Cancellation & Duplex Imperative-Action Caveat**:
   - Client tools taking `> 15–20s` cause repeated filler speech or hallucinated completion claims, and user voice barge-in emits neither `output.interrupted` (on Duplex 1) nor any server-side tool-cancellation signal.
   - On `v1beta`, `gemini-live-duplex-1`'s front-end Audio Talker can skip waking its background reasoning orchestrator (`total_input_tokens == 0`) on bare imperative commands unless tools and system instructions enforce query-verified state inspection, whereas `gemini-live-1` executes deterministic multi-step tool calls across 70+ languages at ~1/4 the audio cost (`~$0.023/min`).

### 1.2 Chosen Architecture (Option C): Zero-SDK `LiveSessionPort` + Bounded `Realtime Co-Pilot Agent`

Tsukaima introduces a bounded, operator-attended **Realtime Co-Pilot Agent** (`surface: "realtime"`) backed by a zero-SDK **`LiveSessionPort`** supporting both `gemini-live-duplex-1` and `gemini-live-1`:

- **Tier 1 — Edge-Redacted 1 FPS Live Vision & Fenced Sub-5s Micro-Actions**: While co-working on a `device-control` target, the Co-Pilot views an **edge-redacted, unannotated** `1 FPS` frame stream composited in the browser onto a `1280x720` `<canvas>` (with optional normalized `[0, 1000]` SoM grid and 28px Goal status HUD), converses over native browser WebRTC (non-trickle ICE + `?auth_token=` SDP exchange, hardware/OS AEC, and zero-renegotiation `RTCRtpSender.replaceTrack` privacy gating), and executes bounded `1..4`-step micro-actions (`< 4.5s` timeout) via `TSKB_EXT_FENCE_V1` `dispatchActionChunk` gated by a server-authoritative **4-Signal Stale Call Gate**.
- **Tier 2 — Two-Phase Confirmed Background Goal Delegation (`< 150 ms`)**: Multi-step (`>= 4` steps) or long-running workflows are delegated via `realtime_goal_control` to `GoalService` (`DeviceGoalAdapter` + `FastPathRunner`) under an attenuated `AuthChain` (`deniedCapabilities` permanently stripping `device.shell` and removing `device_exec` from `TanStackConversationHost` & `TurnAuthTracker`), coordinated by a shared per-`targetId` `TargetExecutionLeaseManager`.

## 2. Multi-Agent Adversarial Review Resolutions (v1 -> v2 -> v3)

### 2.1 Round-1 Resolutions (35 Findings)

| ID | Reviewer & Severity | Draft v1 Defect | Resolution |
| --- | --- | --- | --- |
| **R1-B01 / R1-B04 / R3-H3** | R1 Blocker, R3 High | `@google/genai` adds `13.98 MB` (`1.3 MB` browser ESM + `@experimental` spam), encapsulates private `RTCPeerConnection`, and `pc.removeTrack` kills `1280x720` RTP video (`:webrtc` lacks SDP renegotiation; DataChannel caps messages at `64 KiB` / `~44 KiB` JPEG) | Removed `@google/genai` completely; specified zero-SDK `TsukaimaLiveWebRtcClient` using `await videoSender.replaceTrack(null)` on privacy/video-off (`1s` drop to audio-only billing, `0` black frames) and `await videoSender.replaceTrack(newTrack)` on restore with zero SDP renegotiation |
| **R2-B1 / R3-B1** | R2 Blocker, R3 Blocker | Tapping raw operator `VIDEO_CHUNK` (`router.rs:1702`) leaks background `1Password` / 2FA layer-shell toasts and GNOME/KDE desktops; `apps/web` cannot import `plugins/*`; `plugins/**/*.ts` lacks `DOM` lib; `apps/server` cannot import `@tsukaima-plugin/*` | Prohibited tapping raw `VIDEO_CHUNK`; `RealtimeFramePoller` in `apps/server` polls `PluginHost.invokeRpc(DEVICE_FAST_PATH_OBSERVE_RPC, { privacyFailClosed: true, annotateSom: false, includeUiTree: false })` at `1 FPS`, feeding `FrameFenceRing` and pushing redacted frames over `/ws/realtime/session` to `apps/web/.../realtime-video-compositor.ts` |
| **R2-B2 / R2-M1** | R2 Blocker, R2 Medium | `som_annotator.rs:432` crops `roi` before `apply_redaction_masks_rgba` (shifting masks by `(+rx, +ry)`), `router.rs:704` drops `redaction_rects` when `fast_path_som == false`, and `toplevel_privacy.rs:141` uses SipHash vs TS `fnv1a64Hex` | Mandated full-frame pre-crop redaction + `ui_nodes` redaction filtering across both `som_annotator.rs` and unannotated `router.rs` paths, synced dynamic `blockedAppPatterns` + `"tsukaima webui"` self-UI redaction to Layer 0, and unified `compute_focus_window_hash` on deterministic 64-bit FNV-1a |
| **R2-B3 / R2-H1** | R2 Blocker, R2 High | Client-forged `StaleFenceEnvelope`, stale server `activeApp` cache, unfenced `handle_act` TOCTOU, `waiting -> running` Goal watcher race, and `runnerRunEpoch: goal.version` poisoning `AgentRouter.active_runner_epoch` | Added server-authoritative `FrameFenceRing`, routed `realtime_device_act` through fenced `DEVICE_DISPATCH_ACTION_CHUNK_RPC` (`handle_act_chunk` + live edge `is_sensitive_window`), added `TargetExecutionLeaseManager`, and added per-node monotonic `allocatedRunnerRunEpoch` |
| **R2-B4 / R3-B2** | R2 Blocker, R3 Blocker | `surface: "realtime"` fell open through `ToolPolicyGate` Stage 3, broke `auth-chain-factory.ts` (`TS2366`) & `agent-lineage.ts` (`TS2322`) | Updated all 7 surface files, converted `ToolPolicyGate` Stage 3 & `assertSurfaceToolIsolation` to exhaustive `switch (surface)` with constructive allowlist on `"realtime"`, and banned `"both"` tools |
| **R1-B02 / R3-H1** | R1 Blocker, R3 High | `gemini-live-1` emits `usage_update` (not `status_update`), Duplex 1 wire `Usage` uses `total_thought_tokens`, `ModelUsageLedger` lacked duration fields, and `admin.ts:241` counted every 15s update as `+1` call | Added `thoughtTokens` & `billingMode` to `realtimeUsageSnapshotSchema`, dual-path accounting, optional duration/`costUsd` fields on `ModelUsageRecord` & `modelRoleUsageSchema`, and `count: isInitialRecord ? 1 : 0` |
| **R1-B03 / R2-H2** | R1 Blocker, R2 High | Duplex 1 skips `orch_inv_*` on bare imperatives & degrades on non-English; prompt injection could escalate `realtime -> goal -> device_exec`, type shell payloads, or `uinput`-click WebUI's own `Approve` pill | Added locale/reliability auto-routing (`gemini-live-1` default for non-English / `deterministic_agent`), `referenceFrameSeq` tool framing, `device.shell` capability & tool stripping on spawned Goals, terminal/typed-text/self-WebUI Signal 4 gates, and `maxInFlightToolCalls = 1` approval mutex |
| **R1-B05 / R1-H01..H04** | R1 Blocker, R1 High | `server_ws` browser timer throttling breaks 60s Duplex keepalive, warm WS reconnect omits `output.audio.start`, `output.interrupted` split, `Step[]` / flat `tools` schemas, `auth_tokens/` `DELETE` prefix, and Free-tier `1`-session / `5 RPD` quotas | Specified server-owned 100ms zero-PCM muxer, lazy `output.audio.append` init, model-aware `output.interrupted` flush vs 250ms cap, exact `Step[]` & flat `type: "function"` wire schemas, `^auth_tokens\/` stripping, `<180s` token pre-refresh, and `429` quota classification |
| **R3-B3 / R3-B4 / R2-H3** | R3 Blocker, R2 High | `"audio.live_interactive"` polluted `"audio.tts"` / `"audio.transcribe"`, overflowed `model-list.tsx` (`448/450`), fell back to `active` chat models, broke `sendBeacon` on oRPC, and risked 30m crash zombies / CSWSH | Added `isLiveOnly` & `PROTOCOL_SPECIFIC_ROLES` guards, extracted `model-list-helpers.ts`, added `contract-realtime.ts` under `appContract.admin.realtime`, and mounted CSWSH-checked `/ws/realtime/session` (`25s` zombie reaper) + CSRF-proof `POST /api/realtime/beacon-stop` |

### 2.2 Round-2 & Round-3 Verification Resolutions (14 Findings -> 3/3 Auditor Sign-Off)

| ID | Reviewer & Severity | Draft v2 Residual Gap | Final v3 Resolution |
| --- | --- | --- | --- |
| **R3-R2-B1** | R3 Blocker (`TS2305`) | `realtime-copilot.ts` imported non-existent `deviceNormalizedBoundsSchema` | Replaced with actual `@tsukaima/contracts` export `normalizedBoundsSchema` (`packages/contracts/src/device-control.ts:13`) |
| **R3-R2-B2** | R3 Blocker (`check:budget`) | `apps/server/src/rpc/admin.ts` (`1116 / 1118`) overflowed ceiling when adding router mount + 5-field usage aggregation | Extracted `modelRoutingView()` (`admin.ts:195–249`, 55 lines) to `apps/server/src/rpc/model-routing-view.ts` (`admin.ts` drops `1116 -> ~1065`; ratchet ceiling to `1075`) and composed `admin: { ...adminRouter, realtime: adminRealtimeRouter }` in `apps/server/src/rpc/index.ts` (`10 -> 13 / 400`) |
| **R1-R2-H01** | R1 High (Wire) | Zero-SDK `:webrtc` omitted non-trickle ICE candidate gathering before reading SDP, STUN server config, `ev.streams[0]` empty-array fallback, and `?auth_token=` query-param auth | Specified STUN (`stun:stun.l.google.com:19302`), `pc.addTransceiver(micTrack, { direction: "sendrecv" })`, `ev.streams[0] ?? new MediaStream([ev.track])`, non-trickle `waitForIceGatheringComplete(pc, 2_000)` reading `pc.localDescription!.sdp`, and `POST .../interactions/{id}:webrtc?auth_token={token}` (`Content-Type: application/json`) |
| **R2-R2-H1** | R2 High (Security) | `PluginHost` / `TurnAuthTracker.goalAdminPrincipal` did not enforce `AuthChain.deniedCapabilities` (`"device.shell"`), and `steer[mode="steer" \| "follow_up"]` bypassed Signal 4 into pre-existing admin Goals | Mapped existing SQLite `goals.auth_chain_snapshot_json` (`packages/db/src/schema/goals.ts:65`, zero migration) onto `GoalRecord`; `onGoalSessionStarted` (`platform-wiring.ts:449` + startup recovery) removes `["device_exec", "device-control.exec"]` via `host.updateToolAccess`, and `TurnAuthTracker.goalAdminPrincipal(conversationId, toolName)` returns `undefined` specifically on `device_exec` / `device-control.exec` (preserving approved `device_act` `launch_app`); gated **all** `steer` modes (`"steer" \| "follow_up" \| "update_objective"`), `start`, and `resume` behind Signal 4 confirmation |
| **R1-R2-M01 / M02** | R1 Medium (Wire) | Zero-SDK `realtime-ws-bridge.ts` lacked explicit opening `interaction.connect` -> `interaction.connected` handshake and `detach` vs `complete` drain; rejected tool calls needed explicit `function_result` wire closure | Mandated `{ event_type: "interaction.connect", id }` -> await `interaction.connected` before `100 ms` ticker, explicit `interaction.disconnect` (`detach`) vs `interaction.complete` -> drain `interaction.completed` (`complete`), REST `POST /v1beta/interactions/{id}/cancel` (or 1-retry cleanup WS) on `25s` crash reaper, and mandatory `function_result` emission (`is_error: true` on stale/aborted calls; `is_error: false` with `pendingConfirmation: true` on out-of-band Signal 4 hold) |
| **R2-R2-M1** | R2 Medium (Perf/Race) | 1 FPS `DEVICE_FAST_PATH_OBSERVE_RPC` baked 240 SoM boxes into passive video frames and overwrote `GatewayFastPathState.cachedCandidates` mid-run | Defined `FastPathObserveRequestSchema` (`fast-path-protocol.ts`) with `annotateSom`, `includeUiTree`, and `roi: normalizedBoundsSchema.optional()`, forwarded in `fast-path-rpc-handlers.ts:18–44`; `RealtimeFramePoller` passes `{ privacyFailClosed: true, annotateSom: false, includeUiTree: false }` (skipping `state.cachedCandidates` mutation), while `realtime_device_act` embeds `resolvedCandidates` from `FrameFenceRing` |
| **R2-R2-M2** | R2 Medium (Timing) | `5s` `FrameFenceRing` & `4.5s` lease expired before Signal 4's `15s` approval pill; `GoalRunner.scheduleIdleAware(goal, 250)` spun at `0 ms` when `remainingIdleMs === 0` | Specified Two-Phase Out-of-Band Approval (`16,000 ms` `approval_hold` lease + frozen `FrameFenceSnapshot` re-verifying live `DualFenceToken` & `focusWindowHash` on `resolveApproval`, returning `pendingConfirmation` in `< 200 ms`), and `this.schedule(goalId, 250)` deferral right after `goal-runner.ts:271` |
| **R2-R2-M3 / M4** | R2 Medium (Security) | `executeDispatchActionChunk` skipped `expectedFocusWindowHash` when `isRemoteFenceV1 === false` (Android); unfocused split-screen `Tsukaima WebUI` panes bypassed `activeApp`-only `SELF_UI_ACTUATION_FORBIDDEN` | Enforced `expectedFocusWindowHash` inside `checkTargetAndDualFence` (`fast-path-gateway.ts:309`) for Android/local targets (`FOCUS_WINDOW_DRIFT_ABORT`), added `"tsukaima webui"` to Layer 0 `SENSITIVE_TITLE_PATTERNS` + edge `PixelRedactionRect` click rejection in `handle_act_chunk`, and added a `400 ms` mount-to-arm `disabled` guard on WebUI `Approve` |
| **R3-R2-M1 / M2** | R3 Medium (Budget/Zod) | `parseGeminiModel` alone was only `50` lines (`793 -> ~743 > 700`); `DeviceTargetFenceStateSchema.parse()` stripped unvalidated `runnerRunEpoch` | Expanded extraction (`parseGeminiModel` + `discoverGeminiModels` + `syncAiProviderModels`, `~160` lines -> `ai-provider-discovery.ts` `~633 <= 700`); added `allocatedRunnerRunEpoch: SafeMonotonicCounterSchema.optional()` to `DeviceTargetFenceStateSchema` (`fast-path-protocol.ts:212`) |
| **R2-R2-L1 / R3-R2-L1** | R2/R3 Low | Stage 3 `"realtime"` used denylist + `"plugin.invoke"`; `contract-realtime.ts` re-export belonged in `packages/contracts/src/api.ts` | Switched Stage 3 `case "realtime":` to strict constructive allowlist (`RESERVED_REALTIME_ONLY_TOOL_NAMES` only), omitted `"plugin.invoke"` from `DEFAULT_REALTIME_CAPABILITIES`, and re-exported `./api/contract-realtime.ts` from `packages/contracts/src/api.ts` |

## 3. Non-Negotiable Invariants

1. **Zero API Key Leakage & Interaction-Scoped Token Lifecycle**: `GEMINI_API_KEY` and stored provider keys NEVER leave `apps/server`. Browser WebRTC legs authenticate via `?auth_token=` query parameters carrying interaction-scoped tokens (`POST /v1beta/interactions/{id}/auth_tokens`, `auth_tokens/<64-hex>`) locked server-side to `{id}` (`interaction.update` is rejected with `PERMISSION_DENIED` by Google), rate-limited to `<= 5` mints/min per operator (`maxConcurrentSessions = 1` default, `supersedeExisting: true`), bound to an active `/ws/realtime/session` liveness lease (`10s` ping, `25s` zombie reaper), and revoked via `DELETE /v1beta/interactions/{id}/auth_tokens/{64-hex-suffix}` (paired with REST `POST /v1beta/interactions/{id}/cancel` or 1-retry cleanup WS `interaction.cancel` if orphaned) on stop, beacon unload, lease expiry, or server shutdown.
2. **Edge-Redacted Cloud Vision Only (Zero Raw `VIDEO_CHUNK` Tap & Self-WebUI Redaction)**: Frames sent to Live Interactions MUST originate exclusively from `DEVICE_FAST_PATH_OBSERVE_RPC` executed with `{ privacyFailClosed: true, annotateSom: false, includeUiTree: false }` and full-frame pre-crop Layer 0 redaction (`scan_live_toplevel_privacy` + synced `blockedAppPatterns` + `"tsukaima webui"` self-UI redaction + `apply_redaction_masks_rgba` before ROI crop). Raw operator `TSKB VIDEO_CHUNK` (`0x02`) streams MUST NEVER be piped to external model endpoints.
3. **Constructive Surface Allowlist & End-to-End `device.shell` Stripping**: Every Realtime session freezes an immutable `AuthChain` (`surface: "realtime"`) whose Stage 3 `ToolPolicyGate` enforces a **strict constructive allowlist** (`RESERVED_REALTIME_ONLY_TOOL_NAMES` only) and whose `deniedCapabilities` permanently excludes `"device.shell"`, `"code.run*"`, `"workspace.*"`, `"admin.*"`, `"memory.write"`, `"subagent.spawn"`, and `"plugin.invoke"`. Every Goal spawned from `realtime` persists this derived child `AuthChainSnapshot` (`deniedTools: ["device_exec", "device-control.exec"]`) in `goals.auth_chain_snapshot_json`, stripping `device_exec` from both `TanStackConversationHost` (`host.updateToolAccess`) and `TurnAuthTracker.goalAdminPrincipal(conversationId, toolName)`.
4. **Server-Authoritative Fencing, Two-Phase Out-of-Band Approval & Target Lease**: Fence tokens (`DualFenceToken`, `focusWindowHash`, `activeAppId`, `resolvedCandidates`) are resolved strictly from `apps/server`'s `FrameFenceRing`—never trusted from client RPC payloads. `realtime_device_act` dispatches exclusively via fenced `DEVICE_DISPATCH_ACTION_CHUNK_RPC` (verifying `expectedFocusWindowHash` on both remote Linux `TSKB_EXT_FENCE_V1` and Android/local targets) under `TargetExecutionLeaseManager` (`maxInFlightToolCalls = 1`), holding a `16,000 ms` `approval_hold` lease with `APPROVAL_PENDING_MUTEX` while any Signal 4 `Approve` pill (`400 ms` mount-to-arm guard) is open.
5. **Zero Cross-Boundary Imports & Zero Plugin DOM Types**: `apps/server` never imports `@tsukaima-plugin/*`, `apps/web` never imports `plugins/*`, and `plugins/**/*.ts` contains zero `DOM` / WebRTC globals (respecting root `tsconfig.json` `"lib": ["ES2023"]`).
6. **Harness-First & Strict File-Budget Compliance**: No hardcoded spoken reply strings; `cargo test` (`0` warnings) and `bun run check` pass with `0` budget violations and `0` new budget warnings.

## 4. Contracts, SDK & Surface Isolation (`@tsukaima/contracts`, `@tsukaima/sdk`, `@tsukaima/core`)

### 4.1 Model Capabilities, Role Routing & Catalog Isolation

1. **`packages/sdk/src/model-capabilities.ts`**:
   - Add `liveDuplex: "audio.live_duplex"` and `liveInteractive: "audio.live_interactive"`.
2. **`packages/sdk/src/ui/model-list-helpers.ts` (New, `~155 / 700` lines) & `packages/sdk/src/ui/model-list.tsx` (`448 -> ~305 / 450` lines)**:
   - Extract `MODEL_CAPABILITY_CHIPS`, `capabilityChips`, `formatContextWindow`, `modelListFilters`, `filterModels`, and `groupModels` from `model-list.tsx` into `model-list-helpers.ts` and re-export them from `model-list.tsx`.
   - Add `"audio.live_duplex": "duplex"` and `"audio.live_interactive": "live"` to `MODEL_CAPABILITY_CHIPS` and include `"live"` / `"duplex"` in the `"audio"` filter predicate.
3. **`packages/contracts/src/api/diagnostics-and-settings.ts`, `apps/server/src/rpc/model-routing-view.ts` & WebUI Role Cards**:
   - Append `"audio.live_interactive"` to `MODEL_ROUTING_ROLES` after `"audio.tts"`.
   - Extend `modelUsageRecordSchema` and `modelRoleUsageSchema` with optional non-negative `thoughtTokens`, `cachedInputTokens`, `audioSeconds`, `audioVideoSeconds`, and `costUsd`.
   - Extract `modelRoutingView()` (`apps/server/src/rpc/admin.ts:195–249`, 55 lines) into `apps/server/src/rpc/model-routing-view.ts` (`~85 / 400` lines) to aggregate the new usage fields while shrinking `admin.ts` from `1116` to `~1065` lines (ratcheting `LEGACY_LINE_CEILINGS["apps/server/src/rpc/admin.ts"]` to `1075`).
   - Update `apps/web/src/routes/(system)/_modules/model-role-cards.tsx`, `apps/web/messages/en.json`, `apps/web/messages/zh-cn.json`, and `model-role-cards.test.tsx`.
4. **Protocol-Specific Role Guard & Non-Pollution of `audio.tts` / `audio.transcribe`**:
   - In `apps/server/src/services/model-role-routing.ts`, guard `PROTOCOL_SPECIFIC_ROLES = new Set(["audio.live_interactive"])` so `resolve()` returns `undefined` instead of falling back to `this.#catalog.active()`.
   - Extract `parseGeminiModel` (`50` lines), `discoverGeminiModels` (`36` lines), and `syncAiProviderModels` + field lists (`89` lines) out of `apps/server/src/services/ai-provider-discovery.ts` (`793 -> ~633 <= 700` lines, removing `"apps/server/src/services/ai-provider-discovery.ts"` from `LEGACY_LINE_CEILINGS`) into `apps/server/src/services/ai-provider-live-catalog.ts` (`~240 / 700` lines), seeding/enriching `gemini-live-duplex-1` (`reasoningLevels: ["low", "medium", "high"]`, `defaultReasoningLevel: "medium"`, `capabilities: ["audio.live_interactive", "audio.live_duplex"]`) and `gemini-live-1` (`reasoningLevels: ["minimal", "low", "medium", "high"]`, `defaultReasoningLevel: "low"`, `capabilities: ["audio.live_interactive"]`) with `modelType: "audio"`, `contextWindow: 64_000`, `maxOutputTokens: 64_000`, `supportsTts: false`, `supportsTranscribe: false`, `supportsSidechat: false`.
   - Guard `ai-provider-registry.ts:173`, `provider-draft.ts:41` (`const isLiveOnly = custom.includes("audio.live_interactive") && !model.supportsTts`), and `ai-provider-discovery.ts` (`!id.includes("live-")`) so Live models never enter `"audio.tts"` or `"audio.transcribe"`.
5. **Fast-Path Contract Extension (`packages/contracts/src/fast-path-protocol.ts:212`, `223 -> ~235 / 550` lines)**:
   - Add `allocatedRunnerRunEpoch: SafeMonotonicCounterSchema.optional()` to `DeviceTargetFenceStateSchema`.
   - Define `FastPathObserveRequestSchema` (with `annotateSom: z.boolean().default(true)`, `includeUiTree: z.boolean().default(true)`, and `roi: normalizedBoundsSchema.optional()`) and forward `annotateSom`, `includeUiTree`, and `roi` in `plugins/device-control/src/fast-path-rpc-handlers.ts:18–44`.

### 4.2 `packages/contracts/src/realtime-copilot.ts` (`<= 395 / 550` lines) & `packages/contracts/src/api/contract-realtime.ts` (`<= 95 / 550` lines)

Re-exported from `packages/contracts/src/index.ts` (`export * from "./realtime-copilot.ts";`, `226 -> 227 / 550`) and `packages/contracts/src/api.ts` (`export * from "./api/contract-realtime.ts";`, `18 -> 19 / 550`), keeping `packages/contracts/src/device-control.ts` (`526 / 550`) untouched:

```typescript
import { z } from "zod";
import { deviceActionStepSchema, normalizedBoundsSchema } from "./device-control.ts";
import { goalControlModeSchema } from "./goals.ts";

export const LIVE_INTERACTION_MODELS = ["gemini-live-duplex-1", "gemini-live-1"] as const;

export const liveTransportKindSchema = z.enum(["webrtc", "server_ws"]);
export type LiveTransportKind = z.infer<typeof liveTransportKindSchema>;

export const actionReliabilityModeSchema = z.enum([
	"auto",
	"duplex_collab",
	"deterministic_agent",
]);
export type ActionReliabilityMode = z.infer<typeof actionReliabilityModeSchema>;

export const duplexKnobLevelSchema = z.enum(["omit", "low", "high"]);
export type DuplexKnobLevel = z.infer<typeof duplexKnobLevelSchema>;

export const duplexBehaviorPresetSchema = z.enum([
	"balanced",
	"warm_listener",
	"live_coach",
	"quiet_listener",
	"custom",
]);
export type DuplexBehaviorPreset = z.infer<typeof duplexBehaviorPresetSchema>;

export const liveThinkingLevelSchema = z.enum(["minimal", "low", "medium", "high"]);
export type LiveThinkingLevel = z.infer<typeof liveThinkingLevelSchema>;

export const realtimeVideoOverlayModeSchema = z.enum([
	"clean",
	"som_grid",
	"som_grid_and_hud",
]);
export type RealtimeVideoOverlayMode = z.infer<typeof realtimeVideoOverlayModeSchema>;

export const realtimeSessionCreateInputSchema = z
	.object({
		actionReliabilityMode: actionReliabilityModeSchema.default("auto"),
		backchannelLevel: duplexKnobLevelSchema.default("omit"),
		conversationId: z.string().trim().min(1).max(128),
		enableVideo: z.boolean().default(false),
		greetFirst: z.boolean().default(false),
		interruptionLevel: duplexKnobLevelSchema.default("omit"),
		languageCode: z.string().trim().min(2).max(16).optional(),
		maxDurationSeconds: z.number().int().min(60).max(3_600).default(900),
		modelId: z.string().trim().min(1).max(128).optional(),
		overlayMode: realtimeVideoOverlayModeSchema.default("som_grid_and_hud"),
		preset: duplexBehaviorPresetSchema.default("live_coach"),
		providerId: z.string().trim().min(1).max(128).optional(),
		supersedeExisting: z.boolean().default(true),
		targetId: z.string().trim().min(1).max(128).optional(),
		thinkingLevel: liveThinkingLevelSchema.optional(),
		transport: liveTransportKindSchema.default("webrtc"),
		voiceName: z.string().trim().min(1).max(64).optional(),
	})
	.strict();
export type RealtimeSessionCreateParams = z.input<typeof realtimeSessionCreateInputSchema>;
export type RealtimeSessionCreateInput = z.output<typeof realtimeSessionCreateInputSchema>;

export const realtimeSessionTicketSchema = z.object({
	authToken: z.string().min(1).optional(),
	authTokenExpiresAt: z.string(),
	capabilities: z.object({
		emitsOutputInterrupted: z.boolean(),
		supportsDiscreteTextInput: z.boolean(),
		supportsFullDuplex: z.boolean(),
	}),
	controlWsPath: z.literal("/ws/realtime/session"),
	hardDeadlineAt: z.string(),
	interactionId: z.string().min(1),
	modelId: z.string().min(1),
	personaName: z.string().optional(),
	providerId: z.string().min(1),
	realtimeSessionId: z.string().regex(/^rtc_[0-9a-f]{24}$/u),
	targetId: z.string().nullable(),
	teardownToken: z.string().regex(/^[0-9a-f]{64}$/u),
	transport: liveTransportKindSchema,
	webrtcEndpointUrl: z.string().url().optional(),
});
export type RealtimeSessionTicket = z.infer<typeof realtimeSessionTicketSchema>;

export const clientCallFenceHintSchema = z
	.object({
		callId: z.string().trim().min(1).max(128),
		clientBargeInDetected: z.boolean().default(false),
		clientSpeechEpochAtCall: z.number().int().nonnegative(),
		clientSpeechEpochNow: z.number().int().nonnegative(),
		referenceFrameSeq: z.number().int().nonnegative().optional(),
	})
	.strict();
export type ClientCallFenceHint = z.output<typeof clientCallFenceHintSchema>;

export const realtimeInspectArgsSchema = z
	.object({
		resetZoom: z.boolean().optional(),
		roi: normalizedBoundsSchema.optional(),
	})
	.strict();

export const realtimeActArgsSchema = z
	.object({
		candidateIds: z.array(z.string().trim().min(1).max(32)).max(4).optional(),
		intentSummary: z.string().trim().min(1).max(120),
		referenceFrameSeq: z.number().int().nonnegative(),
		steps: z.array(deviceActionStepSchema).min(1).max(4),
	})
	.strict();

export const realtimeGoalControlArgsSchema = z
	.object({
		action: z.enum(["start", "steer", "pause", "resume", "stop", "status"]),
		emergency: z.boolean().optional(),
		goalId: z.string().trim().min(1).max(128).optional(),
		message: z.string().trim().min(1).max(2_000).optional(),
		mode: goalControlModeSchema.optional(),
		objective: z.string().trim().min(1).max(2_000).optional(),
	})
	.strict();

export const realtimeToolCallSchema = z.discriminatedUnion("toolName", [
	z.object({ arguments: realtimeInspectArgsSchema, toolName: z.literal("realtime_device_inspect") }),
	z.object({ arguments: realtimeActArgsSchema, toolName: z.literal("realtime_device_act") }),
	z.object({ arguments: realtimeGoalControlArgsSchema, toolName: z.literal("realtime_goal_control") }),
]);

export const realtimeToolInvokeInputSchema = z
	.object({
		call: realtimeToolCallSchema,
		fence: clientCallFenceHintSchema,
		realtimeSessionId: z.string().regex(/^rtc_[0-9a-f]{24}$/u),
	})
	.strict();
export type RealtimeToolInvokeInput = z.output<typeof realtimeToolInvokeInputSchema>;

export const realtimeUsageSnapshotSchema = z.object({
	billingMode: z.enum(["duration_plus_thinking", "token"]),
	cachedInputTokens: z.number().int().nonnegative().default(0),
	estimatedSessionSeconds: z.number().nonnegative().default(0),
	inputTokens: z.number().int().nonnegative().default(0),
	outputTokens: z.number().int().nonnegative().default(0),
	thoughtTokens: z.number().int().nonnegative().default(0),
	toolUseTokens: z.number().int().nonnegative().default(0),
	totalAudioSeconds: z.number().nonnegative().default(0),
	totalAudioVideoSeconds: z.number().nonnegative().default(0),
	totalTokens: z.number().int().nonnegative().default(0),
	webrtcZeroTurnMinApplied: z.boolean().default(false),
});
export type RealtimeUsageSnapshot = z.output<typeof realtimeUsageSnapshotSchema>;
```

`packages/contracts/src/api/contract.ts` (`42 -> 44 / 550` lines) mounts `admin: { ...adminDomainContract, ...adminRuntimeContract, realtime: adminRealtimeContract }`, and `apps/server/src/rpc/index.ts` (`10 -> 13 / 400` lines) mounts `admin: { ...adminRouter, realtime: adminRealtimeRouter }`.

### 4.3 `packages/sdk/src/live-session.ts` (`<= 220 / 700` lines, Dual-`tsconfig` Safe)

All optional properties carry explicit `| undefined` (`exactOptionalPropertyTypes: true` clean); `packages/sdk/src/types.ts` (`1137 -> 1139 / 1142` lines) adds `readonly liveSession?: PluginLiveSessionProvider | undefined;` to `PluginModelProvider`; `PluginModelBroker` exposes `createLiveInteraction`, `mintLiveEphemeralToken`, `revokeLiveEphemeralToken`, `cancelLiveInteraction`, and `openLiveServerWebSocket`.

### 4.4 Exhaustive Constructive `AgentSurface = "realtime"` & End-to-End `device.shell` Stripping

1. **`packages/core/src/agent/types.ts` & `packages/contracts/src/agent-lineage.ts`**: Add `"realtime"` to `AgentSurface`, `agentLinkSurfaceSchema`, `authLineageEntrySnapshotSchema`, and `authChainSnapshotSchema`.
2. **`packages/core/src/agent/auth-chain.ts` & `apps/server/src/services/auth-chain-factory.ts`**:
   - `SURFACE_TRANSITIONS`: add `"realtime"` to `chat`, and `realtime: new Set<AgentSurface>(["goal"])`.
   - `DEFAULT_REALTIME_CAPABILITIES = ["chat.reply", "memory.read", "device.observe", "device.act", "goal.create", "goal.control"]` (**omitting `"plugin.invoke"`**, `"device.shell"`, `"code.run*"`, `"workspace.*"`, `"admin.*"`).
   - `createRootAuthChain` on `"realtime"` attaches permanent `deniedCapabilities: ["device.shell", "code.run", "code.run.network", "workspace.read", "workspace.write", "workspace.exec", "admin.host", "admin.config", "admin.runtime", "admin.mcp", "memory.write", "subagent.spawn", "plugin.invoke"]` and `deniedTools: ["device_exec", "device-control.exec"]`.
3. **Strict Constructive Allowlist in `ToolPolicyGate` Stage 3 (`packages/core/src/agent/tool-policy-gate.ts`) & `surface-isolation.ts`**:
   - Convert Stage 3 and `assertSurfaceToolIsolation` to exhaustive `switch (surface)` with `const _exhaustive: never = surface`.
   - For `case "realtime":`, enforce a **strict constructive allowlist**:
     ```typescript
     case "realtime": {
        if (
           !RESERVED_REALTIME_ONLY_TOOL_NAMES.has(request.toolName) &&
           !RESERVED_REALTIME_ONLY_TOOL_NAMES.has(canonical)
        ) {
           return deny("surface_isolated", `Tool "${canonical}" is forbidden on "realtime" surface`);
        }
        break;
     }
     ```
   - `assembleRealtimeSurfaceTools()` (`surface-tool-assembler.ts`) mounts strictly `allowedSurfaces = new Set(["realtime"])` (never `"both"`).
4. **End-to-End `GoalService` -> `GoalRepository` -> `PluginHost` `device.shell` Enforcement (Zero SQLite Migration)**:
   - Expose existing SQLite column `goals.auth_chain_snapshot_json` (`packages/db/src/schema/goals.ts:65`) as `authChainSnapshotJson: z.string().nullable().optional()` on `goalRecordSchema` (`packages/contracts/src/goals.ts:312`, `438 -> 439 / 550`) and map it in `GoalRepository` (`apps/server/src/services/goals/goal-repository.ts`, `629 -> ~635 / 700`).
   - `GoalService.startGoal` accepts an optional `parentAuthChain` (`deriveChildAuthChain(realtimeChain, { targetSurface: "goal", ... })`), persisting `authChainSnapshotJson` on the `GoalRecord` and excluding `"device.shell"` from `goal.allowedCapabilities`.
   - In `onGoalSessionStarted` (`apps/server/src/lifecycle/platform-wiring.ts:449–457`, plus startup recovery), whenever `authChainSnapshotJson` denies `"device.shell"` or `"device_exec"`, `host.updateToolAccess(goal.durableConversationId, { remove: ["device_exec", "device-control.exec"] })` strips `device_exec` from the Goal's conversation host AND `TurnAuthTracker.goalAdminPrincipal(conversationId, toolName)` returns `undefined` specifically when `allowDeviceShell === false && (toolName === "device-control.exec" || toolName === "device_exec")` (hard-denying remote shell execution while still allowing approved `device_act` `kind: "system"` `launch_app` / `focus_window` steps).

## 5. Zero-SDK Gemini Live Interactions Provider (`apps/server/src/services/ai-provider-live-gemini.ts`)

1. **Locale & Action-Reliability Auto-Routing**:
   - When `modelId` is unpinned: `deterministic_agent` OR (`auto` with non-English `languageCode`, e.g., `zh-*`, `ja-*`) prefers `gemini-live-1`; `duplex_collab` OR (`auto` with English `en-*`) prefers `gemini-live-duplex-1`.
2. **`POST {baseUrl}/v1beta/interactions` Exact Wire Schema**:
   - Headers: `{ "content-type": "application/json", "x-goog-api-key": apiKey }`.
   - Body:
     - `"store": false` (mandatory; `previous_interaction_id` forbidden).
     - `"model"`, `"system_instruction"`.
     - `"input_mode": "silent"` + `"input"` as Interactions `Step[]` (`{ type: "user_input" | "model_output", content: [{ type: "text", text }] }`).
     - `"tools"`: flat `[{ type: "function", name, description, parameters }]` (never `functionDeclarations`).
     - `"generation_config"`:
       - `"thinking_level"`: Duplex 1 coerces `"minimal" | undefined -> "medium"`; Live 1 defaults to `"low"` when tools are attached.
       - `"speech_config"`: `[{ voice: voiceName ?? "Fola", language: languageCode ?? "en-US" }]`.
       - `"audio_config"`: included only when `transport === "server_ws"` as `{ input_stream: "audio/pcm;rate=16000", ...(isLive1 ? { vad_mode: "auto" } : {}) }` (never on `:webrtc`, never custom VAD on Duplex 1).
       - `"proactivity_config"`: `{ proactive_video: true }` on Live 1 when `enableVideo === true`; omitted on Duplex 1. No `top_k`.
3. **Ephemeral Token Minting, Prefix-Safe REST Revocation & Orphan Cancellation**:
   - `POST {baseUrl}/v1beta/interactions/{encodeURIComponent(id)}/auth_tokens` with `expire_time = min(20h, now + maxDurationSeconds + 300s)`.
   - `DELETE {baseUrl}/v1beta/interactions/{encodeURIComponent(id)}/auth_tokens/{hex}` after `authToken.replace(/^auth_tokens\//u, "")` and `/^[0-9a-f]{64}$/iu` validation.
   - `cancelInteraction`: calls `POST {baseUrl}/v1beta/interactions/{encodeURIComponent(id)}/cancel` (with 1-retry cleanup WS `interaction.cancel` fallback) to terminate orphaned server sessions deterministically even when a crashed browser's UDP DTLS leg is half-open.
4. **Tiered Quota Mapping**: Maps HTTP `429` (`1` concurrent / `5 RPM` / `5 RPD` Free Duplex 1; `10/25/50` Paid) to `LIVE_QUOTA_EXHAUSTED` with one-click fallback to `gemini-live-1`.

## 6. Transport Topologies, Edge-Redacted 1 FPS Pipeline & Wayland Layer 0 Hardening

### 6.1 Mandatory Layer 0 & Gateway Hardening (`tools/device-agent-linux` & `plugins/device-control`)

1. **Full-Frame Pre-Crop Redaction & Unfocused Self-WebUI Masking**:
   - In `som_annotator.rs:432` and unannotated `router.rs:699–740`, always apply `apply_redaction_masks_rgba` in **full-frame physical coordinates before applying `roi` crop** (or translate `PixelRedactionRect` by `(-rx, -ry)` clipped to `(rw, rh)`) and filter `ui_nodes` against full-frame redacted bounds on both `fast_path_som: true` and `false` paths.
   - Add `"tsukaima webui"` (and custom configured WebUI title/origin tokens) plus dynamic `blockedAppPatterns` synced from `plugins/device-control` into Layer 0 privacy scanning (`toplevel_privacy.rs`), automatically blacking out unfocused split-screen `Tsukaima WebUI` panes on Hyprland/Sway and rejecting any `handle_act_chunk` (`router.rs:963`) step whose `resolved_pt10k` lands inside a redacted/self-UI `PixelRedactionRect` or whose focused window matches `is_sensitive_window`.
2. **Non-Clobbering Unannotated 1 FPS Poll (`fast-path-gateway.ts` & `fast-path-rpc-handlers.ts`)**:
   - Forward `annotateSom`, `includeUiTree`, and `roi` in `fast-path-rpc-handlers.ts:18–44` and honor `annotateSom: false` / `includeUiTree: false` in `executeFastPathObserve` (`fast-path-gateway.ts:223`). When `annotateSom === false`, `executeFastPathObserve` skips `state.cachedCandidates.set(targetId, ...)` completely so passive `1 FPS` `RealtimeFramePoller` frames neither bake 240 SoM boxes over UI text nor clobber concurrent `FastPathRunner` / `realtime_device_inspect` candidate caches.
3. **Bit-Exact 64-bit FNV-1a Focus Hash Parity (`toplevel_privacy.rs:141` & `fast-path-gateway.ts:309`)**:
   - Replace `DefaultHasher` (SipHash) in `toplevel_privacy.rs:141–162` with deterministic 64-bit FNV-1a over `"{app_id}|{window_id}"` matching TS `fnv1a64Hex`, and enforce `expectedFocusWindowHash` inside `checkTargetAndDualFence` (`fast-path-gateway.ts:309`) on the `isRemoteFenceV1 === false` branch (Android/Redroid & builtin targets), aborting with `FOCUS_WINDOW_DRIFT_ABORT` on mismatch.
4. **Per-Node Monotonic `allocatedRunnerRunEpoch` (`fast-path-gateway.ts`)**:
   - Allocate monotonic `runnerRunEpoch` per connected node session inside `FastPathGatewayState` (`fast-path-gateway.ts` + `fast-path-rpc-handlers.ts`, exposed via `DeviceTargetFenceStateSchema.allocatedRunnerRunEpoch`), shared across `FastPathRunner` (`fast-path-port-wiring.ts:203`) and `RealtimeToolBridge`.

### 6.2 Zero-SDK Browser WebRTC Client (`apps/web/src/routes/(messaging)/_modules/realtime-webrtc-client.ts`)

1. **Non-Trickle ICE Gathering & Query-Param `:webrtc` Handshake**:
   - Instantiates `new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }] })`.
   - Adds bidirectional audio: `pc.addTransceiver(micTrack, { direction: "sendrecv", streams: [micStream] })`; in `pc.ontrack`, binds `if (ev.track.kind === "audio") { audioEl.srcObject = ev.streams[0] ?? new MediaStream([ev.track]); }` (handling answers without `a=msid` stream grouping).
   - Adds unidirectional video: `const vt = pc.addTransceiver("video", { direction: "sendonly" }); if (initialVideoTrack) await vt.sender.replaceTrack(initialVideoTrack);`.
   - Creates `const dc = pc.createDataChannel("events")`.
   - Calls `await pc.setLocalDescription(await pc.createOffer())`, **awaits non-trickle ICE candidate gathering** (`pc.iceGatheringState === "complete"` or `>= 1` candidate gathered at a `2,000 ms` timeout fallback), and reads `const offerSdp = pc.localDescription!.sdp`.
   - Exchanges SDP via `POST https://generativelanguage.googleapis.com/v1beta/interactions/${encodeURIComponent(id)}:webrtc?auth_token=${encodeURIComponent(authToken)}` with `Content-Type: application/json` (**no custom auth/`api-revision` headers**, avoiding browser CORS preflight failures), applies `await pc.setRemoteDescription({ type: "answer", sdp: answer_sdp })`, and waits for `dc` open + `event_type === "interaction.connected"`.
2. **Zero-Renegotiation Video Gate (`videoSender.replaceTrack`)**:
   - On privacy block or video-off: blanks canvas to `#000000`, calls `await vt.sender.replaceTrack(null)`, stops old canvas track (`1s` drop to `$0.09/min` audio-only billing, `0` black frames, `8s` UI visual-memory cooling badge).
   - On restore: paints fresh redacted JPEG + optional `[0, 1000]` grid + 28px Goal HUD strip onto `realtime-video-compositor.ts` (`1280x720`), creates `canvas.captureStream(1)` video track, and calls `await vt.sender.replaceTrack(newTrack)`.
3. **Distinct `detach()` vs. `complete()` Wire Lifecycles & Reconnection**:
   - Pre-refreshes `authToken` via `admin.realtime.refreshToken` when `< 180s` remain.
   - `detach()` (used *only* on `interaction.requires_reconnection`): sends `{ event_type: "interaction.disconnect" }` if `dc.readyState === "open"`, awaits local `dc` + `pc` close while keeping `micTrack` alive, then reconnects with `250 ms, 750 ms, 1,500 ms` (`< 15s`) backoff.
   - `complete()` (used on normal hangup / duration deadline): sends `{ event_type: "interaction.complete" }`, drains incoming events until `interaction.completed` (up to `3,000 ms` timeout, capturing final cumulative `usage`), and closes `pc` + `admin.realtime.stopSession`.

### 6.3 Zero-SDK Server WebSocket Fallback (`realtime-ws-bridge.ts`) & Liveness / Beacon Teardown

1. **Explicit `interaction.connect` Handshake & 100 ms Zero-PCM Muxer**:
   - Connects to `wss://generativelanguage.googleapis.com/v1beta/interactions/live` with `x-goog-api-key: apiKey`, immediately sends `{ event_type: "interaction.connect", id: interactionId }`, and **waits for `event_type === "interaction.connected"`** before starting the unthrottled server-owned `100 ms` `3,200-byte` `0x00` / client-PCM muxer (`input.audio.append`, never `input.audio.stop` on Duplex 1) and `1 FPS` `input.video.append` feed.
   - Lazy `24 kHz` `s16le` WebAudio playback init on first `output.audio.append` (surviving warm reconnects without `output.audio.start`); flushes playback buffer on `output.interrupted` (`gemini-live-1`) vs `250 ms` (`12,000-byte`) cap without local VAD hard-cuts (`gemini-live-duplex-1`).
   - Implements matching `detach()` (`interaction.disconnect`) vs `complete()` (`interaction.complete` -> drain `interaction.completed` up to `3,000 ms`, fallback `interaction.cancel`).
2. **CSWSH-Checked `/ws/realtime/session` (`25s` Crash Reaper) & CSRF-Proof `POST /api/realtime/beacon-stop`**:
   - Mounted in `apps/server/src/http/realtime-routes.ts` (`app.ts` `353 -> 355 / 400`).
   - If `/ws/realtime/session` disconnects or misses `25s` of `10s` heartbeats (browser crash / network drop), `RealtimeSessionManager` revokes Google's `auth_token`, calls `cancelInteraction` (`POST /v1beta/interactions/{id}/cancel` with 1-retry cleanup WS `interaction.cancel` fallback) so Duplex duration billing halts immediately rather than burning 60s, and releases all `TargetExecutionLeaseManager` locks.
   - `POST /api/realtime/beacon-stop` accepts `text/plain` `navigator.sendBeacon` payloads, rejects `Sec-Fetch-Site === "cross-site"` or untrusted `Origin`, and verifies `crypto.timingSafeEqual` on the 256-bit `teardownToken`.

## 7. Co-Pilot Tool Suite, Two-Phase Out-of-Band Approval & 4-Signal Stale Call Gate

### 7.1 Mandatory `function_result` Wire Closure Contract

Every `function_call` received on `"events"` DataChannel or Server WS MUST resolve with a matching `function_result` event so the model's background orchestrator never stalls in `requires_action`:
- **Rejected / Stale / Preempted Calls**: emit `{ event_type: "function_result", call_id, name, is_error: true, result: { aborted: true, code, reason } }`.
- **Two-Phase Signal 4 Pending Operator Approval**: `admin.realtime.invokeTool` returns within `< 200 ms` after acquiring a `16,000 ms` `approval_hold` lease, and the transport emits `{ event_type: "function_result", call_id, name, is_error: false, result: { ok: false, pendingConfirmation: true, approvalId, status: "awaiting_operator_ui_approval" } }` while `APPROVAL_PENDING_MUTEX` blocks further mutating calls until the operator taps `Approve` or `Deny` (or the `15s` pill expires).

### 7.2 Fast-Return Tools (`< 4,500 ms` Hard Ceiling)

1. **`realtime_device_inspect`** (`{ roi?: NormalizedBounds, resetZoom?: boolean }`): Calls `DEVICE_FAST_PATH_OBSERVE_RPC` (`{ privacyFailClosed: true, annotateSom: true, includeUiTree: true, roi }`), stores `{ frameSeq, capturedAtMs, dualFence, activeAppId, focusWindowHash, resolvedCandidates, outputFrame }` in `FrameFenceRing` (`capacity = 16`, `maxAgeMs = 5_000`), returns `< 6 KiB` top-25 candidate JSON, and zooms the client `1280x720` compositor onto `roi` for `8s`.
2. **`realtime_device_act`** (`{ referenceFrameSeq, candidateIds?, steps /* 1..4 */, intentSummary }`): Embeds `resolvedCandidates` directly from the matched `FrameFenceRing` entry (never reading shared `state.cachedCandidates`), passes the 4-Signal Stale Call Gate, and dispatches an `ActionChunk` (`<= 3,500 ms`) via `DEVICE_DISPATCH_ACTION_CHUNK_RPC`.
3. **`realtime_goal_control`** (`{ action: "start" | "steer" | "pause" | "resume" | "stop" | "status", goalId?, objective?, message?, mode?, emergency? }`): `status`, `pause`, and `stop(emergency: false)` execute immediately (`< 150 ms`); **`start`, `resume`, `stop(emergency: true)`, and ALL `steer` modes (`"steer" | "follow_up" | "update_objective"`)** require Signal 4 Two-Phase WebUI approval.

### 7.3 4-Signal Stale Call Gate & `GoalRunner` Lease Coordination

1. **Signal 1 — Monotonic Voice Barge-In Fence (`STALE_VOICE_BARGE_IN`)**: Clamps `maxSeenSpeechEpoch = Math.max(maxSeenSpeechEpoch, fence.clientSpeechEpochNow)`; aborts with `is_error: true` when `fence.clientBargeInDetected || maxSeenSpeechEpoch > fence.clientSpeechEpochAtCall`.
2. **Signal 2 — Server `FrameFenceRing`, `TargetExecutionLeaseManager` & `GoalRunner` Deferral**:
   - Requires `referenceFrameSeq` in `FrameFenceRing` (`<= 5,000 ms` age, `privacyBlockedReason === undefined`).
   - Rejects `realtime_device_act` with `GOAL_ACTIVELY_OWNING_TARGET` if any Goal on `targetId` is in `["pending", "running", "cancelling"]`.
   - Acquires a `4,500 ms` `actuation` lease (upgraded to `16,000 ms` `approval_hold` if Signal 4 triggers) when `targetId` is free or has a `"waiting"` Goal. In `GoalRunner.runBoundedStep` (`apps/server/src/services/goals/goal-runner.ts`, right after line `271` before `evaluateGoalBudget` and before `pendingWakeups` drain), if `targetLease.isLockedByRealtime(current.targetId)`, calls `this.schedule(goalId, 250)` directly (never `scheduleIdleAware`, avoiding `0 ms` spin loops when `remainingIdleMs === 0`) and returns cleanly.
3. **Signal 3 — FNV-1a Focus Hash & Self-UI Block (`APP_DRIFT_OR_BLOCKED` / `SELF_UI_ACTUATION_FORBIDDEN`)**: Enforces 64-bit FNV-1a `expectedFocusWindowHash` across Linux (`handle_act_chunk`) and Android/local (`checkTargetAndDualFence`), live edge `!is_sensitive_window`, and Layer 0 `PixelRedactionRect` rejection over any `Tsukaima WebUI` window.
4. **Signal 4 — Two-Phase Out-of-Band Approval & Anti-Clickjacking Mutex (`RISK_CONFIRMATION_REQUIRED`)**:
   - Triggers on forbidden chords, candidate `suspectRiskTags`, `type_text` / `type_slot` shell/risk patterns, terminal emulator submit/paste (`alacritty`, `kitty`, `foot`, `wezterm`, `konsole`, `gnome-terminal`, `xterm`, `WindowsTerminal`, `com.termux`), blind coordinate clicks on high-risk screens, and `realtime_goal_control` mutations (`start`, `resume`, `stop[emergency]`, all `steer` modes).
   - Freezes `FrameFenceSnapshot` inside `PendingRealtimeApproval` (`TTL = 15,000 ms`, `maxInFlightToolCalls = 1`, `APPROVAL_PENDING_MUTEX`). The WebUI `Approve` button enforces a `400 ms` mount-to-arm `disabled` guard; on `admin.realtime.resolveApproval`, the server re-verifies live `agentBootNonce`, `devicePreemptSeq`, `topologyVersion`, `focusWindowHash`, and non-running Goal status (bypassing the `5s` `FrameFenceRing` age cutoff), dispatches `DEVICE_DISPATCH_ACTION_CHUNK_RPC` (`requireCasLock: true`), and releases the mutex + lease in `finally`.

## 8. Prompt Harness, Rolling Captions & Dual-Path Usage Ledger

- **Verbatim Duplex Presets (`duplex-prompt-harness.ts`)**: `balanced` (`omit/omit`), `warm_listener` (`high/low`), `live_coach` (`high/high`), `quiet_listener` (`low/low`), `custom` (`gemini-live-duplex-1` only; omitted on `gemini-live-1`). Sanitizes conflicting persona BC/INT phrases, includes explicit `greetFirst` instruction when enabled, and appends byte-exact `\n\n`-separated `Model backchannel frequency` then `Model interruption frequency` blocks:
  - `Backchannel: LOW`:
    ```text
    Model backchannel frequency: LOW.
    - Do not emit mid-turn backchannels (e.g., "mm-hmm", "yeah", "right") while the user is speaking; remain completely silent until the user finishes their turn (unless explicitly asked to echo or confirm).
    ```
  - `Backchannel: HIGH`:
    ```text
    Model backchannel frequency: HIGH.
    - Actively emit ultra-brief (1-3 words, <= 800ms), context-relevant verbal backchannels (e.g., "mm-hmm", "yeah", "got it", "oh nice") at natural clause boundaries while the user is speaking without spilling over into multi-word sentences or hijacking the floor.
    ```
  - `Interruption: LOW`:
    ```text
    Model interruption frequency: LOW.
    - Never interrupt the user mid-turn, finish their sentences, or chime in during pauses or stalls—even if they state a factual error, planning contradiction, or safety hazard. Always wait until the user completely finishes their turn before responding (unless the user explicitly instructs you to interrupt or count down together).
    ```
  - `Interruption: HIGH`:
    ```text
    Model interruption frequency: HIGH.
    - Engage as an active, collaborative partner while the user is speaking: proactively chime in to flag factual, math, scheduling, or safety issues early, help finish a stalled word, offer brief encouragement, or join countdowns and unison phrases.
    ```
- **3-Row Rolling Captions (`rolling-captions.ts`)**: Defaults `event.source ?? "model"`, checks post-append `existingWords + incomingWords <= 13` and `< 900 ms` intra-speaker silence within `MAX_ROWS = 3`, and renders `interim` deltas without splitting rows.
- **Dual-Path Usage Accounting (`realtime-usage-tracker.ts`)**: High-water `u = event.usage ?? event.interaction?.usage` (`total_input_tokens`, `total_cached_tokens`, `total_output_tokens`, `total_thought_tokens`, `total_tool_use_tokens`, `total_audio_seconds`, `total_audio_video_seconds`, + 15s WebRTC zero-turn floor) on Duplex 1 vs incremental `usage_update` + `estimatedSessionSeconds` on Live 1; records into `ModelUsageLedger` with `count: isInitialRecord ? 1 : 0`.

## 9. File-Budget Decomposition & Monotonic Ratchet Table (`bun tools/ops/file-budget.ts`)

| File Path | Archetype / Rule | Budget / Ceiling | Action & Projected Lines |
| --- | --- | --- | --- |
| `apps/server/src/lifecycle.ts` | `composition-root` | `400` (`397` now) | **Untouched (`397` lines)** |
| `apps/server/src/app.ts` | `composition-root` | `400` (`353` now) | `+2` lines (`355 / 400`) mounting `createRealtimeRoutesPlugin` |
| `apps/server/src/services/plugin-host.ts` | legacy ratchet | `1302` (`1302` now) | **Untouched (`1302` lines)**; Live methods on `PluginModelBroker` (`278 -> ~340 / 700`) |
| `apps/server/src/rpc/admin.ts` | legacy ratchet | `1118` (`1116` now) | Extract `modelRoutingView` (`55` lines) to `rpc/model-routing-view.ts` (`~85 / 400`); drops `1116 -> ~1065` (ratchet ceiling to `1075`) |
| `apps/server/src/rpc/index.ts` | `rpc-handler` | `400` (`10` now) | `+3` lines (`13 / 400`) composing `admin: { ...adminRouter, realtime: adminRealtimeRouter }` |
| `apps/server/src/services/ai-provider-discovery.ts` | legacy ratchet -> `domain-module` | `793` -> `700` | Extract `parseGeminiModel` + `discoverGeminiModels` + `syncAiProviderModels` (`~160` lines) to `ai-provider-live-catalog.ts` (`~240 / 700`); drops `793 -> ~633 <= 700` (**remove** from `LEGACY_LINE_CEILINGS`) |
| `apps/server/src/services/ai-provider-registry.ts` | legacy ratchet | `1768` (`1767` now) | Extract choice helpers to `ai-provider-choice.ts`; drops `1767 -> ~1660 / 1768` |
| `packages/sdk/src/types.ts` | legacy ratchet | `1142` (`1137` now) | `+2` lines (`1139 / 1142`); interfaces in `packages/sdk/src/live-session.ts` (`~195 / 700`) |
| `packages/sdk/src/ui/model-list.tsx` | `ui-component` | `450` (`448` now) | Extract helpers to `packages/sdk/src/ui/model-list-helpers.ts` (`~155 / 700`); drops `448 -> ~305` |
| `packages/contracts/src/device-control.ts` | `contract-or-schema` | `550` (`526` now) | **Untouched (`526` lines)** |
| `packages/contracts/src/fast-path-protocol.ts` | `contract-or-schema` | `550` (`223` now) | `+12` lines (`~235 / 550`) adding `allocatedRunnerRunEpoch` & `FastPathObserveRequestSchema` |
| `packages/contracts/src/goals.ts` | `contract-or-schema` | `550` (`438` now) | `+1` line (`439 / 550`) exposing `authChainSnapshotJson` on `goalRecordSchema` |
| `plugins/device-control/src/ws-gateway.ts` | `domain-module` | `700` (`691` now) | `0..+2` lines (`<= 693 / 700`); epoch state lives in `fast-path-gateway.ts` (`589 -> ~615 / 700`) & `fast-path-rpc-handlers.ts` (`55 -> ~67 / 700`) |
| `apps/server/src/services/goals/goal-runner.ts` | `domain-module` | `700` (`639` now) | `+8` lines (`~647 / 700`) deferring `this.schedule(goalId, 250)` when leased by Realtime |
| `apps/server/src/services/goals/goal-repository.ts` | `domain-module` | `700` (`629` now) | `+6` lines (`~635 / 700`) mapping existing `goals.auth_chain_snapshot_json` |
| `apps/server/src/services/goals/goal-service.ts` | `domain-module` | `700` (`653` now) | `+12` lines (`~665 / 700`) propagating `parentAuthChain` snapshot |
| `apps/server/src/lifecycle/platform-wiring.ts` | `domain-module` | `700` (`512` now) | `+12` lines (`~524 / 700`) stripping `device_exec` on `device.shell`-denied Goals |
| `apps/server/src/lifecycle/turn-auth-tracker.ts` | `domain-module` | `700` (`463` now) | `+12` lines (`~475 / 700`, below `warnLines: 500`) tool-scoped `allowDeviceShell` check |
| `apps/server/src/lifecycle/domain-wiring.ts` | `domain-module` | `700` (`635` now) | `+10` lines (`~645 / 700`) delegating to `lifecycle/realtime-coordinator.ts` (`~185 / 700`) |
| `packages/contracts/src/realtime-copilot.ts` | `contract-or-schema` | `550` | New (`~360 / 550` lines), re-exported in `contracts/src/index.ts` (`227 / 550`) |
| `packages/contracts/src/api/contract-realtime.ts` | `contract-or-schema` | `550` | New (`~95 / 550` lines), re-exported in `contracts/src/api.ts` (`19 / 550`) |
| `apps/server/src/services/ai-provider-live-gemini.ts` | `domain-module` | `700` | New (`~345 / 700` lines) |
| `apps/server/src/services/realtime/realtime-session-manager.ts` | `domain-module` | `700` | New (`~365 / 700` lines) |
| `apps/server/src/services/realtime/realtime-frame-poller.ts` | `domain-module` | `700` | New (`~205 / 700` lines) |
| `apps/server/src/services/realtime/realtime-tool-bridge.ts` | `domain-module` | `700` | New (`~315 / 700` lines) |
| `apps/server/src/services/realtime/stale-call-gate.ts` | `domain-module` | `700` | New (`~255 / 700` lines) |
| `apps/server/src/services/realtime/target-execution-lease.ts` | `domain-module` | `700` | New (`~155 / 700` lines) |
| `apps/server/src/services/realtime/duplex-prompt-harness.ts` | `domain-module` | `700` | New (`~210 / 700` lines) |
| `apps/server/src/services/realtime/realtime-usage-tracker.ts` | `domain-module` | `700` | New (`~195 / 700` lines) |
| `apps/server/src/services/realtime/realtime-ws-bridge.ts` | `domain-module` | `700` | New (`~335 / 700` lines) |
| `apps/server/src/http/realtime-routes.ts` | `domain-module` | `700` | New (`~175 / 700` lines) |
| `apps/server/src/rpc/realtime.ts` | `rpc-handler` | `400` | New (`~210 / 400` lines, below `warnLines: 250`) |
| `apps/web/src/routes/(messaging)/_modules/rolling-captions.ts` | `domain-module` | `700` | New (`~140 / 700` lines) |
| `apps/web/src/routes/(messaging)/_modules/realtime-video-compositor.ts` | `domain-module` | `700` | New (`~235 / 700` lines) |
| `apps/web/src/routes/(messaging)/_modules/realtime-webrtc-client.ts` | `domain-module` | `700` | New (`~285 / 700` lines) |
| `apps/web/src/routes/(messaging)/_modules/realtime-copilot-panel.tsx` | `ui-component` | `450` | New (`~280 / 450` lines, below `warnLines: 300`); `voice-call-modal.tsx` stays `<= 425 / 450` |

## 10. Phased Atomic Implementation Batches

1. **Batch 1 — Layer 0 Privacy, Self-WebUI Redaction & FNV-1a Focus Hash Parity (`tools/device-agent-linux` & `plugins/device-control`)**:
   - Full-frame pre-crop `apply_redaction_masks_rgba` + `ui_nodes` redaction filtering across `som_annotator.rs` and unannotated `router.rs`; `"tsukaima webui"` + synced `blockedAppPatterns` + edge `PixelRedactionRect` / `is_sensitive_window` click rejection in `handle_act_chunk`; 64-bit FNV-1a parity in `toplevel_privacy.rs` + Android/local `checkTargetAndDualFence` focus hash check; `FastPathObserveRequestSchema` + non-clobbering `annotateSom: false` in `fast-path-gateway.ts` / `fast-path-rpc-handlers.ts`; and per-node monotonic `allocatedRunnerRunEpoch`.
2. **Batch 2 — Contracts, SDK `LiveSessionPort`, Constructive `"realtime"` Surface & End-to-End `device.shell` Stripping**:
   - `realtime-copilot.ts` (`normalizedBoundsSchema`), `contract-realtime.ts`, `packages/sdk/src/live-session.ts` (`| undefined`), `model-list-helpers.ts`, `rpc/model-routing-view.ts` (ratcheting down `admin.ts`), `"audio.live_interactive"` routing + Paraglide i18n, `ModelUsageLedger` duration/cost fields, constructive Stage 3 allowlist on `"realtime"`, and zero-migration `goals.auth_chain_snapshot_json` -> `host.updateToolAccess` + tool-scoped `TurnAuthTracker` `device_exec` stripping.
3. **Batch 3 — Zero-SDK Gemini Live Provider, Session Manager, Two-Phase Approval Gate & HTTP/WS/oRPC**:
   - `ai-provider-live-catalog.ts` (`ai-provider-discovery.ts` `<= 635` lines, removed from `LEGACY_LINE_CEILINGS`), `ai-provider-choice.ts`, `ai-provider-live-gemini.ts` (including `cancelInteraction`), `target-execution-lease.ts` (`this.schedule(goalId, 250)` in `GoalRunner`), `realtime-frame-poller.ts`, `stale-call-gate.ts`, `realtime-tool-bridge.ts`, `duplex-prompt-harness.ts`, `realtime-usage-tracker.ts`, `realtime-ws-bridge.ts` (`interaction.connect` -> `interaction.connected`), `http/realtime-routes.ts` (`25s` reaper + `beacon-stop`), and `rpc/realtime.ts` (composed in `rpc/index.ts`).
4. **Batch 4 — Zero-SDK Non-Trickle WebRTC Client, Redacted Offscreen Compositor & Rolling Captions UI**:
   - `realtime-webrtc-client.ts` (STUN + non-trickle ICE gathering + `?auth_token=` `:webrtc` + `videoSender.replaceTrack` + `detach` vs `complete`), `realtime-video-compositor.ts` (`1280x720` SoM + Goal HUD + 8s ROI zoom), `rolling-captions.ts`, and `realtime-copilot-panel.tsx` (`400 ms` mount-to-arm 1-tap Signal 4 approval pill + `sendBeacon` teardown).

## 11. Verification & Acceptance Criteria

1. **Full Repository Gate**: `cargo test --manifest-path tools/device-agent-linux/Cargo.toml` (`0` warnings) and `bun run check` (`check:version`, `check:budget`, `lint`, `format:check`, `typecheck`, `bun test`) pass with `0` budget violations and `0` new budget warnings (`lifecycle.ts` `397/400`, `admin.ts` `<= 1075`, `ai-provider-discovery.ts` `<= 700` and removed from `LEGACY_LINE_CEILINGS`).
2. **Layer 0 Privacy, Self-UI Redaction & FNV-1a Parity**:
   - Rust & gateway tests verify full-frame pre-crop `roi` masking on `fast_path_som: true` and `false`, unfocused split-screen `Tsukaima WebUI` black-box redaction and `handle_act_chunk` coordinate rejection, non-clobbering `cachedCandidates` when `annotateSom === false`, bit-exact 64-bit FNV-1a parity with TS `fnv1a64Hex`, and `FOCUS_WINDOW_DRIFT_ABORT` on Android/local targets.
3. **Zero-SDK WebRTC & Server-WS Wire Compliance**:
   - Unit/integration tests verify non-trickle ICE gathering (`pc.localDescription.sdp` contains `a=candidate:`), `?auth_token=` query-param `:webrtc` POST without `api-revision`, `ev.streams[0] ?? new MediaStream([ev.track])` audio binding, zero-renegotiation `videoSender.replaceTrack(null / newTrack)` (`0` black frames), `interaction.connect` -> `interaction.connected` gating on Server WS, `detach()` (`interaction.disconnect`) vs `complete()` (`interaction.complete` -> drain `interaction.completed`), and mandatory `function_result` emission (`is_error: true` on stale abort; `pendingConfirmation: true` on Signal 4 hold).
4. **Security, Two-Phase Approval & Concurrency**:
   - Constructive Stage 3 allowlist tests verify `surface: "realtime"` denies every tool outside `RESERVED_REALTIME_ONLY_TOOL_NAMES`; Goals spawned from `"realtime"` have `device_exec` stripped in both `TanStackConversationHost` and `TurnAuthTracker` while retaining approved `device_act` `launch_app`; **all** `steer` modes (`steer`, `follow_up`, `update_objective`), `start`, and `resume` trigger Two-Phase Out-of-Band Signal 4 approval (`16s` `approval_hold` lease, `400 ms` button arm delay, live `DualFenceToken` re-check on `resolveApproval`, `APPROVAL_PENDING_MUTEX` single-inflight lock); `GoalRunner` defers `waiting -> running` via `this.schedule(goalId, 250)` without `0 ms` idle spin; and `25s` WS crash reaper revokes `auth_token` + calls `cancelInteraction`.
5. **Dual-Path Usage & Rolling Captions**:
   - Duplex 1 cumulative `status_update` / `completed` high-water tracking (`total_thought_tokens`, 15s WebRTC zero-turn floor) and Live 1 `usage_update` delta tracking record exact duration/token/cost metrics while incrementing `calls` in `model-routing-view.ts` **exactly once (`1`)** per session; Rolling Captions passes `event.source ?? "model"` and post-append `<= 13`-word / `900 ms` merge tests.
