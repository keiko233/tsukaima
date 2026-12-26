# ADR 0018: Computer Use 3.0 v2 — Zero-Hardcoding Reactive Motor Control, Modality Lattice & Cross-Plane Safety

- Status: Accepted (v2.1 — Zero-Hardcoding, Anti-Replay & Cross-Plane Hardened)
- Date: 2026-12-25
- Literature Basis:
  - **Lumine** (`arXiv:2511.08892`, Nov 2025): `5 Hz` (`200 ms`) observation cadence paired with 6 consecutive `33 ms` action slices (`30 Hz` effective key rate), simultaneous chord representation with auto-release of omitted keys, and smoothly interpolated relative mouse deltas `(dx, dy, wheel)`.
  - **Real-Time Chunking (RTC)** (`arXiv:2506.07339`, Jun 2025) & **VLASH** (`arXiv:2512.01031`, Dec 2025): async receding-horizon chunk handoff eliminating stop-and-go pauses (`2.03x` speedup, `17.4x` lower reaction latency); differential relative deltas must cut cleanly at handoff (`cut_at_seq`) rather than summing overlapping impulses.
  - **AutoPILOT / AFK-Bench** (`arXiv:2611.28202v1`, Nov 2026): live-clock penalty drops from `-41.2 pp` to `-2.9 pp` on GameWorld when delegating tight closed-loop reactions to bounded local controllers with scene-change abort (`>= 50%` delta held 3 frames), `<= 2.0 s` action caps, and `0.25 s` wake polling.
  - **TORSI / Live Clock** (`arXiv:2610.20665`, Oct 2026) & **Realtime-Bench** (`arXiv:2610.22155v4`, Nov 2026): formalizes Action Age `A_i = t_apply - t_obs`; frontier slow models suffer severe latency inversion under live clocks (`1.51` vs `13.51`), requiring monotonic local age gating.
  - **Game-TARS** (`arXiv:2510.23691`, Oct 2025): Native Sparse ReAct skips chain-of-thought on steady-state ticks; documents Action Space Violation under habit priors, proving prompt-only tool restrictions fail without deterministic runtime gating.
  - **HybridCUA** (`https://zjureal.com/HybridCUA/`, 2026), **WeaveBench** (`arXiv:2606.09426v3`, Jul 2026), & **HybridSpec-CUA** (`arXiv:2612.00870v1`, Dec 2026): unguarded shell exposure drops OSWorld accuracy `-2.5` to `-11.5 pp` (`-20.4 pp` on smaller models); GPT-5.5 routed `521` GUI actions through shell utilities (E5.4 CLI bypass of GUI); deterministic mode gating recovers accuracy without brittle keyword heuristics.
  - **VideoGameBench** (`arXiv:2505.18134v3`, May 2026): frontier VLMs score `0%–10%` on continuous `Mouse Dragging` without atomic continuous drag/path primitives.
  - **OSGuard v2** (`arXiv:2606.15034v2`, Oct 2026): frontier VLM action guardrails leave `33.3%` unsafe completions (`0.69` unsafe recall), proving deterministic OS/schema safety gates are mandatory for irreversible, destructive, or financial states.
  - **scrcpy Control Protocol** (`Genymobile/scrcpy` `InjectTouchEvent` / `#5542` / `#6669`) & **MaaTouch**: persistent socket touch injection achieves `5–10 ms` latency with true multi-touch `pointerId` tracking vs `100–300 ms` per `adb shell input` JVM spawn.
- Related:
  - [ADR 0017: Computer Use 2.0 — Cloud-First Gemini Live Full-Duplex & Hybrid Grounding](./0017-computer-use-2-0-cloud-duplex-and-hybrid-grounding.md)
  - [Computer Use 3.0 v2 Specification](../specs/computer-use-3-0.md)
  - [Literature-Grounded Design Guidelines](../architecture/literature-grounded-design.md)

## Context

Computer Use 2.0 (ADR 0017) established full-duplex grounding and hybrid routing, but interactive real-time canvases, continuous 3D/2D motor control, and Linux+Waydroid cross-plane sessions expose five structural gaps:

1. **Zero-hardcoding modality gating**: Hardcoded game/publisher lists, app-name regexes, or natural-language objective keyword regexes violate Tsukaima's Harness-First architecture, fail on unseen applications and non-English prompts, and are trivially bypassed.
2. **No continuous keyboard chords or relative mouse deltas**: Existing transactional actions lack simultaneous key-chord holding, dedicated `REL_X`/`REL_Y` relative pointer virtual devices, and monotonic receding-horizon chunk handoff (`cut_at_seq`).
3. **High-latency single-finger Android injection**: Spawning `adb shell input` per tap incurs `100–300 ms` latency and cannot express multi-touch slots or guaranteed `ACTION_CANCEL` recovery.
4. **No deterministic local reflex loop**: Waiting for cloud VLM round-trips on tight reactive windows causes severe live-clock latency inversion (`A_i = t_apply - t_obs`).
5. **Linux + Waydroid cross-plane split-brain**: Treating `linux:<host>` and `android:<waydroid>` as unrelated targets enables cross-plane shell bypass, host-preemption gaps, LXC `FROZEN` event bursts, `screencap` stalls, and fractional-scale coordinate drift.

## Decision

Adopt a **4-PR, zero-hardcoding Computer Use 3.0 v2 architecture** built on five adversarial-verified invariants:

1. **Monotonic Modality Lattice (`cli_batch < hybrid_work < gui_interactive < realtime_canvas`)**:
   - Effective mode is always `max(declaredMode, telemetryMode, latchedEpochMode)` with bounded per-epoch latch retention across transient ABA focus changes.
   - The LLM's `declaredMode` can only escalate (tighten); it can never downgrade below OS telemetry or an already-latched `surfaceEpoch`. Downgrade requires a verified OS `surfaceEpoch` transition (new foreground process with rich A11y and zero active motor leases) or a single-use nonce-bound signed external human/harness downgrade token.
2. **Application-Agnostic Telemetry with Negative OS Vetoers & Rendering Blindspot Triplet**:
   - Zero app names, package lists, or natural-language keyword regexes (enforced by static CI audit `zero-hardcoding-audit.test.ts`).
   - Negative vetoers prevent false locks on passive full-screen video/audio players (`CATEGORY_VIDEO`/`CATEGORY_AUDIO`, or passive `USAGE_MEDIA` without input-visual causality) and full-screen terminals (foreground PID owns `/dev/pts/*` PTY without `zwp_pointer_constraints_v1` pointer lock), while preserving real sideloaded/WebGL games via pointer lock or input-visual causality (`delta_post_input - delta_baseline` with `deltaA11yNodes === 0`).
   - Opaque graphics surfaces (`SurfaceView`/`TextureView`/EGL/Vulkan) + A11y blindspot (`coverage >= 10%`, `interactiveNodes <= 2`) + any corroborating signal (`USAGE_GAME`, `IMMERSIVE_STICKY`, pointer lock, or input-triggered visual delta) latch `realtime_canvas` even without `CATEGORY_GAME`; static frames never auto-downgrade a latched epoch.
3. **Capability-Handle-Only `exec-mode-gate` & Fail-Closed `PlaneCapabilities` Handshake**:
   - `exec-mode-gate` inspects only `(effectiveMode, planeId, requestedCapabilityHandle, capabilities, boundPlaneModes)` — never command strings — and fails closed whenever bound peer modes or kernel/nftables isolation are missing.
   - Missing PR 3 touch transport returns `CAPABILITY_UNAVAILABLE` (never silently falls back to `adb shell input`); detected Waydroid without PR 4 binding enters `unbound_restricted` (fail-closed on cross-plane `device_exec`).
4. **Continuous Motor Runtime & Deterministic Reflex Loop**:
   - `ActionAgeGate`, `InputLeaseWatchdog` (with poison-resilient Rust `Drop` dead-man's-switch and dedicated relative virtual mouse), 4-space `CoordTransformLedger`, `MotorTimelinePlayer` (`cut_at_seq` with automatic cut-pointer cancellation, SOCD, `100..115` pointer pool), and `ReflexRuleEngine` (`200..215` pointer pool, anchored Global Dim/Overlay veto resistant to slow-ramp fade poisoning, `allowFinancialOrDestructive === false`).
5. **Dual-Target + `HybridPlaneCoordinator` for Linux + Waydroid**:
   - Shared monotonic `preemptionEpoch` + `leaseEpoch` fence enforcing active guest lease ownership, `CrossPlaneGate` (host focus + modal occlusion + LXC `THAWED` + guest allowlist + UTF-8 FNV-1a `GeometryStamp` hash), fail-closed `multi_windows=true` rejection, and `ScreencapCircuitBreaker` (bounded AMD `amdgpu.ids` PNG+`IHDR` stripping + `> 250 ms` / future-skew freshness gate).

## Consequences

- **PR 1 → (PR 2 ∥ PR 3) → PR 4** can be reviewed and merged incrementally without intermediate security regressions or touching frozen legacy files (`device-control.ts`, `fast-path-contracts.ts`, `android-adb.ts`).
- All new modules stay strictly under `tools/ops/file-budget.ts` soft warning thresholds (zero new warnings).
