# ADR 0018: Computer Use 3.0 — Reactive Real-Time Motor Control, Modality Gating & Continuous Input Safety

- Status: Accepted
- Date: 2026-12-25
- Literature Basis:
  - **Lumine** (`arXiv:2511.08892`, Nov 2025): 5 Hz (`200 ms`) observation cadence paired with 6 consecutive `33 ms` action slices (`30 Hz` effective key rate), simultaneous chord representation with auto-release of omitted keys, and smoothly interpolated relative mouse deltas `(dx, dy, wheel)`.
  - **Real-Time Chunking (RTC)** (`arXiv:2506.07339`, Jun 2025) & **VLASH** (`arXiv:2512.01031`, Dec 2025): async receding-horizon chunk handoff eliminating stop-and-go pauses (`2.03x` speedup, `17.4x` lower reaction latency); differential relative deltas must cut cleanly at handoff (`cut_at_seq`) rather than summing overlapping impulses.
  - **AutoPILOT / AFK-Bench** (`arXiv:2611.28202v1`, Nov 2026): live-clock penalty drops from `-41.2 pp` to `-2.9 pp` on GameWorld when delegating tight closed-loop reactions to bounded local controllers with scene-change abort (`>= 50%` delta held 3 frames), `<= 2.0 s` action caps, and `0.25 s` wake polling.
  - **TORSI / Live Clock** (`arXiv:2610.20665`, Oct 2026) & **Realtime-Bench** (`arXiv:2610.22155v4`, Nov 2026): formalizes Action Age `A_i = t_apply - t_obs`; frontier slow models suffer severe latency inversion under live clocks (`1.51` vs `13.51`), requiring monotonic local age gating.
  - **Game-TARS** (`arXiv:2510.23691`, Oct 2025): Native Sparse ReAct skips chain-of-thought on steady-state ticks; documents Action Space Violation under habit priors, proving prompt-only tool restrictions fail without hard runtime gating.
  - **HybridCUA** (`https://zjureal.com/HybridCUA/`, 2026), **WeaveBench** (`arXiv:2606.09426v3`, Jul 2026), & **HybridSpec-CUA** (`arXiv:2612.00870v1`, Dec 2026): unguarded shell exposure drops OSWorld accuracy `-2.5` to `-11.5 pp` (`-20.4 pp` on smaller models); GPT-5.5 routed `521` GUI actions through `xdotool`/`pyautogui`/`wmctrl` via shell (E5.4 CLI bypass of GUI); 3-tier static irreversibility gating improves OSWorld 2.0 at `12.2%` token cost.
  - **VideoGameBench** (`arXiv:2505.18134v3`, May 2026): frontier VLMs score `0%–10%` on `Mouse Dragging` without atomic continuous drag/path primitives.
  - **OSGuard v2** (`arXiv:2606.15034v2`, Oct 2026): frontier VLM action guardrails leave `33.3%` unsafe completions (`0.69` unsafe recall), proving deterministic OS/schema safety gates are mandatory for irreversible, destructive, or financial states.
  - **scrcpy Control Protocol** (`Genymobile/scrcpy` `InjectTouchEvent` / `#6669` / `#2190`) & **MaaTouch**: persistent socket touch injection achieves `5–10 ms` latency with true multi-touch `pointerId` tracking vs `100–300 ms` per `adb shell input` JVM spawn.
- Related:
  - [ADR 0017: Computer Use 2.0 — Cloud-First Gemini Live Full-Duplex & Hybrid Grounding](./0017-computer-use-2-0-cloud-duplex-and-hybrid-grounding.md)
  - [Computer Use 3.0 Specification](../specs/computer-use-3-0.md)
  - [Literature-Grounded Design Guidelines](../architecture/literature-grounded-design.md)

## Context

Production usage of Computer Use 2.0 (ADR 0017) exposed five structural gaps on interactive games and dynamic canvases:

1. **CLI over-reliance & GUI bypass**: `hybrid-action-policy.ts` only emits prompt guidance, uses English-only regexes, and nudges stagnant turns toward `device_exec`. `exec-tools.ts` exposes remote shell unconditionally without blocking `xdotool`/`ydotool`/`adb shell input` bypasses.
2. **No continuous keyboard chords or relative mouse deltas**: `ActionStepSchema` and `realtime-action-chunk.ts` reject keyboard `down`/`up` and pointer `move`/`drag`/`path`; `uinput_evdev.rs` registers only `REL_WHEEL`/`REL_HWHEEL` (no `REL_X`/`REL_Y`).
3. **Rigid, uninterruptible touchscreen gestures**: `android-fast-bridge.ts` compiles every drag/path into `16–64` sequential `adb shell input touchscreen motionevent` JVM spawns (`3–5 s`, uninterruptible, no true multi-touch).
4. **Animated canvas quiescence deadlock**: `waitForUiQuiescence` polls up to `2,500 ms` waiting for static frames, and `FrameDeltaGate` caps at `1 FPS`, starving reactive gameplay.
5. **Continuous input safety & drift gaps**: No dead-man's-switch lease watchdog for held keys/pointers across server disconnects, no global dim/overlay veto against pixel-only IAP/destructive modals under local reflex rules, no mid-chunk focus-loss abort, and no fail-closed 4-space coordinate transform ledger.

## Decision

Upgrade `tsukaima`'s Computer Use stack to **Computer Use 3.0** via four modular, file-budget-compliant pillars while preserving zero local GPU sidecars and full ADR 0017 backward compatibility:

1. **Hard Modality Gate & GUI-Bypass Sieve**: Introduce a 4-mode `SurfaceControlMode` FSM (`cli_batch`, `gui_transactional`, `realtime_canvas`, `hybrid_exec_then_gui_reload`) with deterministic bilingual CN/EN intent classification, input-quiescence + cooldown exit guards from `realtime_canvas`, hard denial of `device_exec` in `realtime_canvas`, and a de-obfuscating static GUI-bypass sieve in `exec-tools.ts` (documented alongside OS UID/group isolation as the primary boundary).
2. **30 Hz `MotorTimelineChunk` & `REL_X`/`REL_Y` Support**: Add standalone `MotorTimelineChunkSchema` supporting `33 ms` slices (`<= 2,000 ms`), up to `8` simultaneous keys with configurable SOCD resolution (`last_input_wins | neutral | reject`), `cut_at_seq` differential relative mouse `(dx, dy, wheel)` handoff (never summing overlapping deltas), first-class multi-touch `pointers[]` with partitioned `pointerId` pools (`100..115` chunks, `200..215` reflexes), and `REL_X`/`REL_Y` + `Drop` release-all in `tools/device-agent-linux/src/input/uinput_evdev.rs`.
3. **Persistent Android Touch Bridge, Monotonic `ActionAgeGate` & Declarative `ReflexRuleEngine`**: Add pure-TS `scrcpy-control` binary packet encoder + `MaaTouch` protocol client + `AndroidTouchRouter` (with `(displayId, logicalW/H, videoW/H, rotation)` epoch validation, `ACTION_CANCEL` on rotation/disconnect, and explicit degraded-mode notification instead of silent ADB fallback for multi-touch); add single-clock monotonic `ActionAgeGate`, `realtime_canvas` 5 Hz cadence bypassing `waitForUiQuiescence`, and declarative bounded `ReflexRuleEngine` with hysteresis, cooldown, `maxFires`, circuit-breaker oscillation detection, and **Global Dim/Overlay Veto** preventing blind clicks onto sudden pixel-only IAP/destructive modals.
4. **Dead-Man's-Switch `InputLeaseWatchdog`, Focus-Steal Abort & 4-Space Coordinate Ledger**: Separate heartbeat liveness (`<= 2,000 ms` TTL) from per-key `maxHoldMs` (`10,000 ms`), validate cross-chunk combined modifier chords (`alt+f4`, `ctrl+alt+f1..f12`, `super+l`, `ctrl+q`, etc.), abort and release all inputs on `expectedWindowId` focus loss, and enforce an invertible `f64` 4-space coordinate transform ledger (`<= 1.0 px` round-trip, fail-closed on OOB/`NaN`).

## Honest Engineering Boundary (Explicit Non-Goals)

- **Achievable**: Turn-based & real-time-with-pause tactical mobile games (e.g., Arknights drag-hold-flick + SP reflex), exploration/casual 3D PC games (Minecraft/Genshin movement + camera + `>= 250–300 ms` telegraph dodges), and hybrid productivity workflows.
- **Explicit Non-Goals (Out of Scope for Cloud-First Architecture)**: Competitive sub-`100 ms` rhythm games (osu!, Project Sekai master), kaizo/frame-perfect platformers (Celeste Farewell), and competitive twitch FPS/fighting games (`< 200 ms` startup parries or 1-frame links).

## Consequences

- **Zero new file-budget warnings**: Legacy contracts (`device-control.ts`, `fast-path-contracts.ts`) and `android-adb.ts` remain frozen (`Δ = 0`); all new contracts (`< 350` lines) and domain modules (`< 500` lines) live in dedicated sibling files.
- **Zero-dependency CI**: `scrcpy-control-codec.ts`, `maatouch-protocol.ts`, and `android-touch-router.ts` use injectable `ByteTransport` interfaces tested with byte-exact vectors without bundling external APKs/JARs.
