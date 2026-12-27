# ADR 0020: Computer Use 4.0 — Live Protocol Wiring, Fast-Actuator Lane, Tool Integration & Visual Servoing

- Status: Accepted (PR 1 of 4 implementing Live protocol fix, deterministic `gemini-live-1` Goal routing, and session pooling)
- Date: 2026-12-28
- Literature Basis:
  - **Google Live Interactions API** ([Live Interactions](https://aistudio.google.com/docs/live-api/live-interactions), [`gemini-live-1`](https://aistudio.google.com/docs/models/gemini-live-1), [Full-Duplex Mode](https://aistudio.google.com/docs/live-api/duplex)): Defines `output.transcript.{start,delta,stop}` (`transcription_type: "interim" | "final"`, `source: "model" | "user"`), `interaction.status_update` (`status: "idle"` + cumulative usage), same-`interaction.id` reconnection on `interaction.requires_reconnection`, and the model split between `gemini-live-1` (discrete text `input` turns + deterministic multi-step tool calling) and `gemini-live-duplex-1` (continuous overlapping voice dialogue).
  - **FlashCUA** (CMU L3 Lab, Aggarwal & Welleck, Dec 2026, [blog](https://cmu-l3.github.io/blog/2026/flashcua/)), **QwenDive** ([repo](https://github.com/SSS-Sunshine/QwenDive)), & **MiniSkydive** (`arXiv:2612.35593`): Direct-coordinate, zero-thinking fast-actuator lanes cut per-action latency substantially when decoupled from higher-level planning.
  - **TORSI / Live-Clock** (`arXiv:2610.20665`, Oct 2026), **AutoPILOT** (`arXiv:2611.28202`, Nov 2026), **Game-TARS** (`arXiv:2510.23691`, Oct 2025), & **VideoGameBench** (`arXiv:2505.18134`, May 2025): Establish live-clock Action Age penalties, bounded closed-loop local control, runtime-enforced modality/action gating, and the necessity of atomic continuous drag primitives on dynamic canvases.
  - **Visual Servo Control Part I: Basic Approaches** (Chaumette & Hutchinson, IEEE Robotics & Automation Magazine, 2006) & **Deep Image Homography Estimation** (DeTone et al., `arXiv:1606.03798`): Ground closed-loop visual servoing and planar homography estimation for tracking targets under dynamic camera perspective shifts.
- Related:
  - [ADR 0017: Computer Use 2.0 — Cloud-First Gemini Live Full-Duplex & Hybrid Grounding](./0017-computer-use-2-0-cloud-duplex-and-hybrid-grounding.md)
  - [ADR 0018: Computer Use 3.0 v2 — Zero-Hardcoding Reactive Motor Control, Modality Lattice & Cross-Plane Safety](./0018-computer-use-3-0-reactive-motor-control-and-modality-gating.md)
  - [Computer Use 4.0 Specification](../specs/computer-use-4-0.md)
  - [Literature-Grounded Design Guidelines](../architecture/literature-grounded-design.md)

## Context

Computer Use 2.0 (ADR 0017) and Computer Use 3.0 v2 (ADR 0018) introduced `LiveDeviceSessionPool`, `FrameDeltaGate`, modality gating, reflex rules, and low-latency Android touch drivers. Production traces of Live Device Goals and subsequent architecture audits uncovered four end-to-end wiring gaps:

1. **Live Interactions protocol drift & cold-start churn**: Production `gemini-live-*` streams emit `output.transcript.start`, `output.transcript.delta` (`transcription_type: "interim" | "final"`), `output.transcript.stop`, model/user `step.*` events, and `interaction.status_update` (`status: "idle"` + usage fields). Previously, Goal parsing only matched `output.transcript` and `interaction.completed`, causing `live_response_timeout` fallbacks. Meanwhile, Goals routed to `gemini-live-duplex-1` (intended for overlapping voice dialogue, lacking discrete mid-session text `input`), lacked same-`interaction.id` reconnection handling for `interaction.requires_reconnection`, re-sent identical static video frames every 1 FPS tick, and created a fresh session per step instead of reusing `LiveDeviceSessionPool`. On the WebRTC duplex client, `output.transcript.start` with `source: "user"` did not advance the barge-in speech epoch when `output.interrupted` was omitted.
2. **Slow planner-in-the-loop actuation**: Routine single-step visual actions still pay full reasoning-token latency instead of delegating to a zero-thinking direct-coordinate fast actuator coupled to the CU 3.0 modality FSM and reflex engine.
3. **Unwired precision grounding & Android touch transport**: `device_ground_and_act`, `exec-mode-gate` / cross-step taint checks, and persistent `AndroidTouchRouter` ADB wiring remain partially disconnected from the active Goal tool surface.
4. **Open-loop dragging under perspective shift**: Planar drags break when a viewport pans, zooms, or tilts mid-gesture without closed-loop homography tracking and template re-acquisition.

## Decision

Deliver **Computer Use 4.0** across four focused, independently verifiable PRs while preserving every Tsukaima invariant (single-file SQLite WAL, zero hardcoding, narrow structural ports, and `file-budget.ts` compliance):

1. **PR 1 — Live Protocol Fix, `gemini-live-1` Goal Routing & Session Pool Wiring** (this ADR):
   - Fix `live-device-goal-protocol.ts` to parse `output.transcript.delta` (ignoring `interim`), model-scoped `step.delta`, `output.transcript.stop` settle triggers, `interaction.status_update` (`status: "idle"`), and cumulative/thought token usage; expand `MUTATING_DEVICE_TOOLS` for `device_ground_and_act` and `device_servo_drag`.
   - Route autonomous Device Goals to `gemini-live-1` (`actionReliabilityMode: "deterministic_agent"`, `thinkingLevel: "low"`) when listed in the provider's `audio.live_interactive` catalog, with graceful fallback to the resolved model (`duplex_collab`) when absent.
   - Extend `RealtimeWsBridge` with `sendTextInput`, `setTurnHandlers`, bounded same-`interaction.id` reconnection on `interaction.requires_reconnection` (dirtying video frames and flushing `#pendingResults`), and `FrameDeltaGate`-backed duplicate static video frame suppression.
   - Wrap `LiveDeviceSessionPool` in `GoalLiveSessionPool`, wire it into `LifecycleGoalCoordinator` and `runLiveDeviceGoalTurn`, evict on non-`"running"` transitions, and shut down on coordinator stop.
   - Advance `noteClientSpeech()` in `TsukaimaLiveWebRtcClient` on `output.transcript.start` when `source === "user"`.
2. **PR 2 — Zero-Thinking Direct-Coordinate Fast-Actuator Lane & CU 3.0 FSM/Reflex Wiring**:
   - Introduce a zero-thinking direct-coordinate Fast-Actuator execution lane (informed by FlashCUA, QwenDive, and MiniSkydive) wired to the CU 3.0 `SurfaceControlMode` FSM, `ActionAgeGate`, and `ReflexRuleEngine` (informed by TORSI, AutoPILOT, and Game-TARS).
3. **PR 3 — `device_ground_and_act` Registration, `exec-mode-gate`/Taint Wiring & `AndroidTouchRouter` ADB Wiring**:
   - Register `device_ground_and_act` on the Goal tool surface, enforce `exec-mode-gate` and monotonic cross-step taint fences across mutating tools, and wire `AndroidTouchRouter` over persistent ADB-forwarded sockets.
4. **PR 4 — Visual-Servoed Split-Drag for Dynamic Camera Perspective Shifts**:
   - Implement closed-loop RANSAC homography + Sobel-ZNCC visual-servoed split-drag (`device_servo_drag`), informed by Chaumette & Hutchinson (2006), DeTone et al. (`arXiv:1606.03798`), and VideoGameBench (`arXiv:2505.18134`).

## Consequences

- Autonomous Device Goals complete cleanly on real Gemini Live event sequences, avoid `live_response_timeout`, suppress idle video frame waste, survive periodic server leg drains via same-`interaction.id` reconnect, and reuse warm `gemini-live-1` sessions across consecutive turns.
- Existing single-turn unit tests without a `sessionPool` retain full backward compatibility.
- PRs 2–4 build cleanly on the stabilized Live transport and pre-registered mutating tool names (`device_ground_and_act`, `device_servo_drag`).
