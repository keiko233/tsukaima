# Computer Use 4.0 Specification — Live Wiring, Fast-Actuator Lane & Visual Servoing

- Status: Accepted (PRs 1–4 Implemented)
- Date: 2026-12-28
- ADR: [ADR 0020](../adrs/0020-computer-use-4-0-live-wiring-fast-actuator-and-visual-servoing.md)
- Rollout: `PR 1` → `PR 2` → `PR 3` → `PR 4`
- Literature Basis:
  - Google Live Interactions API: [Live Interactions](https://aistudio.google.com/docs/live-api/live-interactions), [`gemini-live-1`](https://aistudio.google.com/docs/models/gemini-live-1), [Full-Duplex Mode](https://aistudio.google.com/docs/live-api/duplex)
  - FlashCUA ([CMU L3 Lab, Dec 2026](https://cmu-l3.github.io/blog/2026/flashcua/)), QwenDive ([GitHub](https://github.com/SSS-Sunshine/QwenDive)), MiniSkydive (`arXiv:2612.35593`)
  - TORSI / Live-Clock (`arXiv:2610.20665`), AutoPILOT (`arXiv:2611.28202`), Game-TARS (`arXiv:2510.23691`), VideoGameBench (`arXiv:2505.18134`)
  - Chaumette & Hutchinson, *Visual Servo Control Part I: Basic Approaches* (IEEE RAM, 2006); DeTone et al., *Deep Image Homography Estimation* (`arXiv:1606.03798`)

## 1. PR 1 — Live Protocol Fix, `gemini-live-1` Routing & Session Pool Wiring

### 1.1 Event Parsing & Deterministic Routing (`apps/server/src/services/goals/live-device-goal-protocol.ts`)
- `MUTATING_DEVICE_TOOLS`: includes `device_ground_and_act`, `device-control.ground_and_act`, `device_servo_drag`, and `device-control.servo_drag` so Realtime target lease locking covers PR 3 and PR 4 tools up front.
- `extractModelTextFromEvent`:
  - Rejects `source`/`role` `"user" | "input"` and any event type containing `"input"`.
  - Handles `output.transcript.delta` and `output.transcription.delta`: ignores `transcription_type === "interim"` (case-insensitive) to avoid duplicated partial text; extracts `text ?? delta ?? transcript ?? transcription`.
  - Handles `step.delta` strictly when `source`/`role` is `"model" | "assistant"`, extracting `delta ?? text` while ignoring echoed user/video `step.*` events.
- `isModelTranscriptStopEvent`: matches non-user `output.transcript.stop` / `output.transcription.stop` so `runLiveDeviceGoalTurn` schedules prompt verdict settle when a verdict prefix or executed tool calls exist with zero active calls.
- `isTurnCompleteEvent`: additionally returns `true` for `interaction.status_update` with `status === "idle"` (trimmed, case-insensitive).
- `readTokenTotals`: additionally reads usage from `interaction.status_update` (`event.usage` or top-level cumulative fields), accepting `total_input_tokens` / `input_tokens` and `total_output_tokens` / `output_tokens` (`+ thought_tokens` when `total_output_tokens` is absent).
- `resolveDeterministicGoalLiveModel`: when the resolved model is `gemini-live-duplex-1`, inspects `broker.listModels({ capability: MODEL_CAPABILITIES.liveInteractive, providerId })`. If `gemini-live-1` is listed, selects it with `actionReliabilityMode: "deterministic_agent"` and `thinkingLevel: "low"`; otherwise keeps the resolved model with `duplex_collab` (or `deterministic_agent` if already `gemini-live-1`).
- `createInteractionWithQuotaFallback`: sets `actionReliabilityMode: modelId === GEMINI_LIVE_1_MODEL ? "deterministic_agent" : "duplex_collab"` (and `thinkingLevel: "low"` for `gemini-live-1`).

### 1.2 `RealtimeWsBridge` (`apps/server/src/services/realtime/realtime-ws-bridge.ts`, `realtime-ws-wire.ts`)
- `sendTextInput(text)`: sends `{ event_type: "input", content: [{ type: "text", text }] }` on an active connected socket for warm multi-turn reuse on `gemini-live-1`.
- `setTurnHandlers(handlers)`: atomically replaces per-turn `onClose`, `onError`, `onEvent`, `onFunctionCall`, `onOutputAudio`, and `onOutputInterrupted` callbacks across pooled Goal steps (and clears them on idle release).
- `suppressDuplicateVideoFrames` + `FrameDeltaGate`: suppresses identical unchanged base64 video frames after sending on the current socket leg, immediately pushes changed frames on the next 1 FPS tick, and marks the current frame dirty across reconnects so it re-sends after `interaction.connected`.
- `interaction.requires_reconnection`: performs bounded automatic WebSocket reconnection (default max 2 attempts) against the **same `interactionId`** via `{ event_type: "interaction.connect", id: interactionId }`, ignores stale close/error/message events from drained socket legs via generation fencing, marks the video frame dirty, flushes queued `#pendingResults`, and fires terminal `onClose` only if all reconnect attempts fail.

### 1.3 `GoalLiveSessionPool` & Lifecycle Integration (`apps/server/src/services/goals/live-device-goal-pool.ts`, `live-device-goal-turn.ts`, `apps/server/src/lifecycle/goal-coordinator.ts`)
- Wraps `LiveDeviceSessionPool` keyed by `(ownerKind: "goal", ownerId: goal.id, targetId: goal.targetId)` with canonical SHA-256 `preambleHash` matching over `{ actionReliabilityMode, enableVideo, modelId, providerId, systemInstruction, tools }`.
- Reuses warm `gemini-live-1` sockets across consecutive turns of the same Goal: binds current turn handlers, pushes latest initial frame, sends turn prompt via `sendTextInput`, and releases the lease on normal completion without calling `complete()` or `cancelLiveInteraction`.
- Marks sessions unhealthy and evicts on fatal socket/protocol errors, abort, or failed `sendTextInput`; evicts all pooled entries for a Goal whenever it transitions out of `"running"` and calls `shutdown()` in `LifecycleGoalCoordinator.stop()`.
- Preserves legacy single-turn lifecycle whenever `sessionPool` is omitted or on `gemini-live-duplex-1`.

### 1.4 WebRTC Duplex Speech Epoch (`apps/web/src/routes/(messaging)/_modules/realtime-webrtc-client.ts`, `realtime-webrtc-wire.ts`)
- Pure wire parsing helpers extracted to `realtime-webrtc-wire.ts` to keep `realtime-webrtc-client.ts` well under file-budget soft warnings.
- `#handleEvent` calls `noteClientSpeech()` on `output.transcript.start` with `source === "user"` (case-insensitive) in addition to `output.interrupted`, ensuring barge-in detection works on `gemini-live-duplex-1`.

## 2. PR 2 — Zero-Thinking Direct-Coordinate Fast-Actuator Lane & CU 3.0 FSM/Reflex Wiring

- Implemented `packages/contracts/src/fast-actuator.ts`, `fast-actuator-compiler.ts`, `fast-actuator-lane.ts`, and `device-goal-cu3-bridge.ts` (FlashCUA, QwenDive, MiniSkydive) to emit bounded direct-coordinate fast-path actions without chain-of-thought reasoning overhead.
- Wired CU 3.0 `SurfaceControlModeFsm`, `RealtimeCadenceController`, and `ReflexRuleEngine` (TORSI, AutoPILOT, Game-TARS) into the active Device Goal execution loop via `DeviceGoalCu3Bridge`.

## 3. PR 3 — `device_ground_and_act` Registration, `exec-mode-gate`/Taint Wiring & `AndroidTouchRouter` ADB Wiring

- Registered `device_ground_and_act` (`device-control.ground_and_act`) on the device-control tool surface (`plugins/device-control/src/tools/ground-and-act-tools.ts`, `ground-and-act-ports.ts`) with full-resolution grounding and quiescence diffing.
- Wired `evaluateExecModeGate` and monotonic `CrossStepTaintFence` enforcement across mutating device tools (`device_act`, `device_ground_and_act`, `device_exec`).
- Extracted and wired `android-adb-touch-fastpath.ts` and `android-adb-touch-cli.ts` for persistent Android touch injection with fail-closed transport handling.

## 4. PR 4 — Visual-Servoed Split-Drag for Dynamic Camera Perspective Shifts

- Added contracts in `packages/contracts/src/visual-servo.ts` (`visualServoDragRequestSchema`, `visualServoDragResultSchema`, `visualServoHudBandsSchema`, `visualServoPostDropFlickSchema`, `visualServoTiltQuiescenceSchema`).
- Implemented pure-TypeScript 8-DOF planar homography (`plugins/device-control/src/homography-ransac.ts`) using Hartley-normalized DLT and deterministic `xorshift32` RANSAC consensus with least-squares inlier refit.
- Implemented `plugins/device-control/src/visual-servo-homography.ts` combining Sobel-gradient ZNCC (`0.72 * ZNCC_grad + 0.28 * ZNCC_luma`), static HUD band and held-pointer circular exclusion masks, cell-NMS Shi-Tomasi corners, coarse-to-fine matching, and Jacobian-warped local elevation-parallax refinement with a quadratic prior around the homography prediction (Chaumette & Hutchinson 2006; DeTone et al. `arXiv:1606.03798`; VideoGameBench `arXiv:2505.18134`).
- Registered `device_servo_drag` (`device-control.servo_drag`) in `plugins/device-control/src/tools/visual-servo-tools.ts` with protected split-drag lifecycle (`down` → `engagePoint` → tilt quiescence polling → visual servo → smooth `move` → dwell → `up` → optional `postDropFlick`), fail-closed safe release at `start` on tracking loss or human yield, and unconditional dead-man's-switch release in `finally`.

## 5. Acceptance Criteria (PRs 1–4)

1. Real-world `output.audio.append` + `output.transcript.{start,delta,stop}` (`interim` ignored, `final` accumulated) + `step.*` (user echo ignored) + `interaction.status_update` (`status: "idle"`) sequence completes without `live_response_timeout`.
2. Autonomous Device Goals with `sessionPool` route from `gemini-live-duplex-1` policy to enabled `gemini-live-1` (`deterministic_agent`, `thinkingLevel: "low"`) and gracefully fall back when absent.
3. Consecutive Goal turns reuse one warm `gemini-live-1` interaction (`createLiveInteraction` called once; Turn 2 uses `{ event_type: "input" }`) and eviction cancels cleanly.
4. `RealtimeWsBridge` reconnects transparently on `interaction.requires_reconnection` using the same `interactionId` and suppresses duplicate static video frames.
5. `TsukaimaLiveWebRtcClient` advances `clientSpeechEpochNow` and sets `clientBargeInDetected` on `output.transcript.start` with `source: "user"` during an in-flight tool call.
6. Zero-thinking fast-actuator lane and `DeviceGoalCu3Bridge` route mode, cadence, and reflex evaluations per `(goalId, targetId)`.
7. `device_ground_and_act` is registered with `exec-mode-gate` and monotonic `CrossStepTaintFence` enforcement across mutating device tools, and Android touch fast-path fails closed when transport is absent.
8. `device_servo_drag` recovers true tilted + translucent-highlight + elevated-parallax targets within `<= 12` normalized `[0, 1000]` units in `< 50 ms`, executes the full closed-loop motor sequence including optional `postDropFlick`, and releases safely at `start` on tracking loss or mid-hold abort/error.
9. `bun run check:budget` passes with 0 violations and `<= 175` soft warnings.
