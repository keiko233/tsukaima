# Computer Use 2.0 (Cloud-First Full-Duplex & Hybrid Grounding) specification

- Status: Accepted
- Date: 2026-12-25
- ADR: [ADR 0017](../adrs/0017-computer-use-2-0-cloud-duplex-and-hybrid-grounding.md)
- Literature Basis: OpenAI Skydive (`Dec 2026`), Gemini Live API & Computer Use (`2026`), Agent S3 (`arXiv:2510.02250`), CoAct-1 (`arXiv:2508.03923`), UFO 2 (`arXiv:2504.14603`), DiMo-GUI (`arXiv:2507.00008`), ScreenSpot-Pro / ScreenSeekeR (`arXiv:2504.07981`), MobiMux (`arXiv:2612.37049`), BacktrackAgent (`arXiv:2505.20660`), Visual Token Pruning (`arXiv:2603.26041`), StepJack (`arXiv:2608.06477`), VPI-Bench (`arXiv:2506.02456`), AWM (`arXiv:2409.07429`).

## Context and goal

`tsukaima`'s `device-control` plugin is actually performing desktop and mobile **computer use**. The goal of Computer Use 2.0 is to approach OpenAI Skydive's real-time responsiveness and reliability using a **cloud-first** stack:

1. **Primary real-time brain**: Gemini Live full-duplex (`gemini-live-duplex-1` for attended voice/screen collaboration; `gemini-live-1` for persistent multi-step Goal turns) over persistent WebSocket sessions with frame-delta suppression.
2. **Precision grounding & standard multimodal LLM fallback**: Native full-resolution cloud grounding (`device_ground_and_act`) backed by Gemini Computer Use (`[0, 999]` + `safety_decision`) when configured, or any generic multimodal LLM using training-free 2-stage coarse-to-fine ROI crop zoom (`decomposed-grounding.ts`).
3. **Flattened hybrid execution**: Prefer deterministic APIs/CLI/A11y over raw pixel clicks, verify post-action state transitions with adaptive quiescence and perceptual hashing, and enforce cross-step taint fences against multi-step indirect prompt injection.

## Architecture boundaries

```text
+-------------------------------------------------------------------------+
|  Primary: Gemini Live Full-Duplex (768x768 @ 1 FPS, Persistent Pool)    |
|  Fallback: Standard Multimodal LLM (Full-Res / Auto-ROI 2-Stage Zoom)   |
+------------------------------------+------------------------------------+
                                     | Shared Flat Hybrid Action Policy
                                     v
+-------------------------------------------------------------------------+
| Tier 0: MCP / App APIs                                                  |
| Tier 1: device_exec (POSIX Shell + CoAct-1 GUI Reload Rule)             |
| Tier 2: device_a11y (#ref / selector) & Keyboard Hotkeys                |
| Tier 3: device_ground_and_act (Full-Res Cloud Grounder) / device_act    |
+------------------------------------+------------------------------------+
                                     |
        +----------------------------+----------------------------+
        v                                                         v
+-------------------------------+                       +-----------------+
| Cross-Step Taint Fence        |                       | Adaptive UI     |
| (StepJack / VPI-Bench /       |                       | Quiescence      |
|  Gemini safety_decision)      |                       | (80ms x 2,      |
+-------------------------------+                       |  <=2500ms +     |
                                                        |  A11y Diff)     |
                                                        +--------+--------+
                                                                 |
                                                                 v
                                                        +-----------------+
                                                        | Masked dHash +  |
                                                        | ROI Verifier +  |
                                                        | BacktrackAgent  |
                                                        | Reflector + AWM |
                                                        +-----------------+
```

## 1. Persistent Live Session Pool & Frame-Delta Gate

- **`apps/server/src/services/realtime/live-session-pool.ts`**:
  - Keyed by `(ownerKind: "goal" | "copilot", ownerId, targetId)`.
  - Computes canonical SHA-256 `preambleHash` over `{ modelId, providerId, systemInstruction, tools }`. Reuses the warm session whenever `preambleHash` matches so upstream prefix cache stays hot.
  - Captures `SessionResumptionUpdate` handles and performs bounded reconnect backoff (`250ms`, `750ms`, `1500ms`; max 3 attempts) before gracefully falling back to standard multimodal LLM.
  - Tracks per-provider quota cooldown (`60,000ms` default) and reaps idle (`45,000ms`) or expired (`900,000ms`) sessions.
- **`apps/server/src/services/realtime/frame-delta-gate.ts`**:
  - Evaluates whether a newly captured frame should be pushed over the 1 FPS Live stream.
  - Triggers immediately on: `initial`, `reconnect`, `privacy_restore`, `action_triggered`, `a11y_focus_change`, global perceptual `dHash` Hamming distance `>= 4`, or active ROI `dHash` Hamming distance `>= 2`.
  - Suppresses redundant static-screen frames to eliminate idle video token burn.

## 2. Flattened Hybrid Action Policy & Cloud Precision Grounding

- **`apps/server/src/services/goals/hybrid-action-policy.ts`**:
  - Replaces heavy `GOAL_FAST_SUBGOAL` JSON delegation in `device-goal-adapter.ts` with a shared flat policy imported by both Gemini Live and standard multimodal LLM fallback.
  - Encodes CoAct-1's **GUI Reload Rule**: when `device_exec` modifies files, configs, or services backing an open GUI window, explicitly reload/re-observe the GUI window before assuming visual state changed.
- **`plugins/device-control/src/cloud-precision-grounding.ts` & `tools/ground-and-act-tools.ts`**:
  - Exposes `device_ground_and_act({ targetDescription, coarseHint?, action, observeAfter?, includeA11yDiff?, minConfidence? })`.
  - Captures native full-resolution frame (`somGrid: false`) so Gemini Live's `768x768` video stream never bottlenecks precision clicks.
  - **Provider Path A (Gemini Computer Use)**: Normalizes `[0, 999]` coordinates to `[0, 1000]` / `[0, 10000]`. If `safety_decision === "require_confirmation"`, halts fail-closed without injecting input.
  - **Provider Path B (Generic Multimodal LLM Fallback)**: Runs training-free 2-stage coarse-to-fine ROI crop zoom via `computeCoarseRoiZoomPlan` and `projectTilePointToGlobal10k` in `plugins/device-control/src/decomposed-grounding.ts`.
- **Removal of `grid_15x10`**: `plugins/device-control/src/fast-path-grounding.ts` stops synthesizing 150 fake `grid_15x10` cell candidates; empty accessibility trees route directly to `device_ground_and_act`.

## 3. Adaptive UI Quiescence & Execution Hardening

- **`plugins/device-control/src/ui-quiescence.ts`**:
  - Replaces fixed `settleMs = 120` with adaptive polling (`pollIntervalMs = 80`, `requiredStableSamples = 2`, `maxWaitMs = 2_500`, `frameDiffThresholdRatio = 0.0025`).
  - Computes compact `computeUiTreeDiff(preNodes, postNodes)` capped at `40` entries per bucket (`added`, `removed`, `changed`, `unchangedCount`) and restores `includeUiTree: true` on `actTool` `observeAfter: true`.
- **Atomic Clipboard Typing (`apps/server/src/services/realtime/realtime-action-chunk.ts`)**:
  - `selectTypeSlotMethod(text)` routes multi-line (`\r`, `\n`, `\t`), non-ASCII/CJK, or long (`>= 48` chars) `type_text` steps through `method: "clipboard"` with a flat `220ms` duration estimate, preventing auto-indent/IME corruption and false duration rejections.

## 4. Closed-Loop Verification, Cross-Step Taint Security & AWM Templates

- **Status-Bar-Masked Fingerprint (`apps/server/src/services/goals/observation-fingerprint.ts`)**:
  - Computes 64-bit perceptual dHash excluding configurable top/bottom status chrome bands (`6%` top / `4%` bottom) plus volatile-text-stripped A11y digest (ignoring clock/battery/spinner noise).
- **Post-Action ROI Verifier (`plugins/device-control/src/post-action-verifier.ts`) & Reflector (`apps/server/src/services/goals/action-reflector.ts`)**:
  - Evaluates local ROI around the last `SomActionTrailPoint` (`verified_progress | no_visual_effect | unexpected_transition | occluded`).
  - Bounded action-outcome ring detects consecutive no-effect steps and 2-cycle oscillation loops (`t` matches `t-2`), issuing structured BacktrackAgent recovery directives (`zoom_roi`, `switch_to_a11y`, `press_back`, `escalate_needs_attention`).
- **Cross-Step Taint Fence (`plugins/device-control/src/cross-step-taint-fence.ts` & `policy-fence.ts`)**:
  - Tracks monotonic `minIntegrity` across steps within a `goalId`/`sessionId`. Viewing untrusted screen surfaces (`web_view`, `ocr_text`, `notification`, `external_clipboard`) clamps integrity to `untrusted_media_ocr_audio`.
  - Any subsequent privileged sink (`device_exec`, `launch_app`, destructive/financial/external-send/privilege-grant actions) or Gemini `safety_decision: "require_confirmation"` fails closed with `taint_review_required` or `safety_decision_paused` (Review Pause).
- **Per-App AWM Workflow Templates (`apps/server/src/services/memory/awm-workflow-templates.ts`)**:
  - Stores coordinate-free, secret-free parameterized workflow skeletons keyed by `(platform, appId, taskSignature)`, gated by untainted provenance and surfaced into Goal prompts only after `reuse >= 2` verified successes.

## Acceptance criteria

1. `bun tools/ops/file-budget.ts` passes with zero new soft warnings (`<= 166` baseline warnings) and zero hard failures.
2. New unit tests cover: contract schemas, persistent Live pool reuse & resumption, frame-delta gate, atomic clipboard selection, Gemini CU `[0,999]` + `safety_decision` pause, generic VLM 2-stage ROI zoom, `grid_15x10` removal, adaptive UI quiescence + A11y diff, masked observation fingerprint, BacktrackAgent reflector, StepJack cross-step taint fence, post-action ROI verifier, and AWM template gating.
3. All existing device-control, realtime, and goals tests remain green under `bun test`.
4. All commits are atomic, cleanly apply via `git am`, and follow Conventional Commits authored as `keiko233 <i@majokeiko.com>`.
