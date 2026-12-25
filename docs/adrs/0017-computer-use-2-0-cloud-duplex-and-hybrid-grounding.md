# ADR 0017: Computer Use 2.0 — Cloud-First Gemini Live Full-Duplex & Hybrid Grounding

- Status: Accepted
- Date: 2026-12-25
- Literature Basis:
  - OpenAI Skydive & GPT-6.1 Terra System Card (Dec 2026, `https://openai.com/index/meet-skydive/`, `https://deploymentsafety.openai.com/gpt-6-1-terra/skydive`): continuous live desktop video + streaming audio tokens + speculative initiation + human takeover & review pause (`17x-26x` faster action response, `>5x` faster OSWorld 2.1 completion).
  - Gemini Live API & Gemini Computer Use (`https://aistudio.google.com/docs/live-api`, `https://aistudio.google.com/docs/computer-use`, `https://docs.cloud.google.com/gemini/platform/models/gemini/3-8-live`): `gemini-live-duplex-1` full-duplex AV stream (`768x768 @ 1 FPS`), `SessionResumptionUpdate`, prefix-cache preservation, and native full-res `[0, 999]` Computer Use grounding with `safety_decision`.
  - Agent S3 (`arXiv:2510.02250`, Oct 2025): removing Manager-Worker hierarchy boosts OSWorld `+9.1%` (`-43.8%` LLM calls, `-52.1%` time); flat policy + native coding action reaches `62.6%` (`-52.3%` calls, `-62.4%` time).
  - CoAct-1 (`arXiv:2508.03923`, ICLR 2026): hybrid `GUI ∪ Code` (`60.76%` OSWorld, `10.15` avg steps) beats pure GUI (`50.68%`) and pure coding (`35.73%`), requiring an explicit cross-modal GUI reload rule after file/config mutations.
  - DiMo-GUI (`arXiv:2507.00008`, Sep 2025) & ScreenSpot-Pro / ScreenSeekeR (`arXiv:2504.07981`, Apr 2025): training-free dynamic iterative ROI zoom (`+254%` rel. on ScreenSpot-Pro) + text/icon modality decoupling for generic multimodal LLMs.
  - UFO 2 (`arXiv:2504.14603`, Apr 2025): UIA + visual detection fusion (`IoU > 10%`), API-first Puppeteer fallback, and speculative multi-action batching (`-51%` LLM calls).
  - MobiCLI / MobiMux (`arXiv:2612.37049`, Dec 2026): unified `A_GUI ∪ A_CLI ∪ A_skill` action space (`+16.4 pts` on general-purpose models).
  - BacktrackAgent (`arXiv:2505.20660`, May 2025): rule-based state-change check + semantic verifier + in-place reflector (`-5.32%` drop without verifier).
  - Visual Token Pruning Study (`arXiv:2603.26041`, Mar-Aug 2026): cross-step visual reuse cuts `31.5%` FLOPs at `-0.07%` accuracy; static-frame suppression avoids wasteful video token burn.
  - StepJack (`arXiv:2608.06477`, Aug 2026) & VPI-Bench (`arXiv:2506.02456`, Mar 2026): multi-step decomposed indirect prompt injection boosts ASR by `+31.2 pts` (`41.7% -> 72.9%`), proving single-step keyword fences are insufficient without cross-step taint tracking.
  - Agent Workflow Memory (AWM, `arXiv:2409.07429`, Sep 2024): per-app parameterized workflow templates (`+51.1%` rel. WebArena, `+8.9 to +14.0 pts` under shift).
- Related:
  - [ADR 0014: Full-Stack Agent Harness & Security Hardening](./0014-fullstack-agent-harness-and-security-hardening.md)
  - [ADR 0015: Full-Stack Build, Startup & Runtime Performance](./0015-fullstack-build-startup-and-runtime-performance.md)
  - [Computer Use 2.0 Specification](../specs/computer-use-2-0.md)
  - [Embodied Device Control Specification](../specs/embodied-device-control.md)
  - [Literature-Grounded Design Guidelines](../architecture/literature-grounded-design.md)

## Context

Empirical usage of `tsukaima`'s `device-control` stack revealed six structural bottlenecks separating it from real-time desktop computer-use systems such as OpenAI Skydive:

1. **Resolution mismatch on Gemini Live**: Gemini Live video streams operate at `768x768 @ 1 FPS`. Asking a Live model to predict raw coordinates on 1080p–4K desktops fails on small buttons, dense toolbars, and icon-only controls.
2. **Per-step Live cold starts**: `apps/server/src/services/goals/live-device-goal-turn.ts` creates a new Live interaction, performs a full WebSocket handshake, sends a single static frame, and closes the session on every Goal step—forfeiting prefix cache reuse, `SessionResumptionUpdate`, and continuous visual context.
3. **Orphaned grounding math & blind `grid_15x10` fallback**: `plugins/device-control/src/decomposed-grounding.ts` was never wired into execution, while `fast-path-grounding.ts` falls back to 150 static `grid_15x10` cell centers whenever AT-SPI2 / UIAutomator returns empty (e.g., lazy Electron/Chromium trees, Canvas, games).
4. **Heavy Manager-Worker hierarchy & GUI-only bias**: `device-goal-adapter.ts` relies on brittle `GOAL_FAST_SUBGOAL: <json>` delegation while excluding `device_exec` / MCP routing from the unified loop.
5. **Fixed 120ms settle lag & fragile stagnation checks**: `act-and-autopilot-tools.ts` defaults to `settleMs = 120` and hardcodes `includeUiTree: false` on `observeAfter: true`, while `computeObservationFingerprint` hashes raw base64 slices that flip on clock ticks or cursor blinks.
6. **Single-step keyword safety & keystroke text corruption**: `policy-fence.ts` only checks single-step regexes (vulnerable to StepJack multi-step indirect prompt injection), and `realtime-action-chunk.ts` forces `method: "keystroke"` for multi-line/CJK `type_text`.

## Decision

Adopt a **cloud-first, two-tier Computer Use 2.0 architecture** with **Gemini Live full-duplex (`gemini-live-duplex-1` / `gemini-live-1`) as primary real-time coordinator** and **standard multimodal LLMs as first-class fallback**, requiring zero local GPU sidecars:

1. **Persistent Live Session Pool & Frame-Delta Gate** (`apps/server/src/services/realtime/live-session-pool.ts`, `frame-delta-gate.ts`): Reuse warm Live WebSocket sessions across steps with canonical SHA-256 frozen preamble hashing, `SessionResumptionUpdate` reconnect handling, per-provider quota cooldown fallback, and perceptual dHash / ROI / A11y-focus frame-delta suppression.
2. **Flattened Hybrid Action Policy** (`apps/server/src/services/goals/hybrid-action-policy.ts`, `device-goal-adapter.ts`): Share one flat routing precedence across Gemini Live and multimodal LLM fallback: `Tier 0 MCP/API -> Tier 1 device_exec (+ CoAct-1 GUI reload rule) -> Tier 2 device_a11y / hotkeys -> Tier 3 device_ground_and_act / device_act`.
3. **Cloud Precision Grounding (`device_ground_and_act`) & Removal of `grid_15x10`** (`plugins/device-control/src/cloud-precision-grounding.ts`, `tools/ground-and-act-tools.ts`, `decomposed-grounding.ts`, `fast-path-grounding.ts`): Capture native full-res frames on demand; route to Gemini Computer Use (`[0, 999]` normalized coords + fail-closed `safety_decision`) when configured, or fall back to any generic multimodal LLM via 2-stage coarse-to-fine ROI crop zoom (`computeCoarseRoiZoomPlan`). Remove `grid_15x10` synthetic grid generation.
4. **Adaptive UI Quiescence & Atomic Clipboard Typing** (`plugins/device-control/src/ui-quiescence.ts`, `tools/act-and-autopilot-tools.ts`, `realtime-action-chunk.ts`): Replace fixed `120ms` waits with adaptive quiescence polling (`80ms` interval, `2` consecutive stable frames/A11y hashes, `2,500ms` cap), restore compact incremental `a11yDiff` on `observeAfter: true`, and route multi-line/CJK/long `type_text` through atomic clipboard paste.
5. **Closed-Loop Verification & BacktrackAgent Reflector** (`apps/server/src/services/goals/observation-fingerprint.ts`, `action-reflector.ts`, `plugins/device-control/src/post-action-verifier.ts`): Replace raw base64 hashing with status-bar-masked 64-bit perceptual dHash + volatile-text-stripped A11y digest, local click-ROI post-action verification, and bounded oscillation/no-effect reflection.
6. **Cross-Step Taint Fence & Per-App AWM Templates** (`plugins/device-control/src/cross-step-taint-fence.ts`, `policy-fence.ts`, `apps/server/src/services/memory/awm-workflow-templates.ts`): Propagate monotonic integrity taint from untrusted screens across steps (failing closed into Review Pause before privileged sinks or on Gemini `safety_decision: "require_confirmation"`), and store quarantined, coordinate-free per-app AWM workflow templates surfaced after `reuse >= 2`.

## Consequences

- **Zero new infrastructure**: Everything runs inside `tsukaima`'s existing TypeScript/Bun server, `plugins/device-control`, and SQLite WAL memory VFS—no local YOLO/VLM GPU daemon required.
- **File-budget compliance**: New logic is isolated into focused domain modules (`< 400` lines) and a new contract file (`packages/contracts/src/grounding-and-quiescence.ts`, `< 350` lines), reducing `device-goal-adapter.ts` below its `500`-line warning threshold and adding zero new `tools/ops/file-budget.ts` soft warnings.
- **Intentionally omitted**: Local GPU sidecars (OmniParser V2 / local UI-TARS / RankGround weights) and OS-level transparent desktop overlay rendering are deferred to a later native-client wave; `grid_15x10` remains temporarily deprecated in the historical Zod enum for log compatibility while all runtime generation is removed.
