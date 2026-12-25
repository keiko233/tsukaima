# Computer Use 3.0 Specification — Reactive Motor Control, Modality Gating & Continuous Input Safety

- **ADR**: [ADR 0018](../adrs/0018-computer-use-3-0-reactive-motor-control-and-modality-gating.md)
- **Baseline**: Builds on [Computer Use 2.0 (ADR 0017)](./computer-use-2-0.md) without breaking existing schemas or tests.

## 1. Pillar 1 — 4-Mode Surface State Machine & GUI-Bypass Firewall

### 1.1 Modes (`packages/contracts/src/surface-control-mode.ts`)
| Mode | Primary Channel | `device_exec` | Quiescence / Cadence | Typical Targets |
| --- | --- | --- | --- | --- |
| `cli_batch` | `device_exec` | Allowed (with sieve) | N/A | File ops, git, builds, logs, package installs |
| `gui_transactional` | `device_a11y` / `device_act` / `device_ground_and_act` | Allowed (with sieve) | `waitForUiQuiescence` + `FrameDeltaGate` (1 FPS) | Browsers, editors, OS settings, static forms |
| `realtime_canvas` | `MotorTimelineChunk` + `ReflexRuleEngine` | **Hard-Denied** | Quiescence bypassed; `5 Hz` (`200 ms`) wall-clock cadence | Mobile/PC games, Unity/Unreal/Cocos/SDL/WebGL canvases |
| `hybrid_exec_then_gui_reload` | `device_exec` -> forced GUI reload | Allowed (with sieve) | Reload + re-verify before next GUI step | Bulk edits to open LibreOffice/VSCode/GIMP docs |

### 1.2 Transition & Exit Guards (`apps/server/src/services/goals/surface-control-mode.ts`)
- Bilingual CN/EN deterministic intent classifier (covers Chinese/English game, touch, keyboard-hold, and CLI cues).
- **Sticky `realtime_canvas` guard**: Exiting `realtime_canvas` into `cli_batch` or `hybrid_exec_then_gui_reload` requires:
  1. Zero held inputs (`heldInputCount === 0`, watchdog flushed),
  2. Cooldown elapsed (`>= 2,000 ms` since last mode transition) to prevent mode thrashing,
  3. Explicit policy allowance (`allowExecUnlock === true` or foreground app exited).
- **GUI-Bypass Static Sieve (`plugins/device-control/src/safety/gui-bypass-sieve.ts`)**: Normalizes shell quoting/concatenation (`"i""nput"`, `\` escapes) and blocks shell-routed GUI/touch/capture bypasses (`xdotool`, `ydotool`, `wtype`, `dotool`, `wmctrl`, `pyautogui`, `pynput`, `evdev`, `/dev/uinput`, `adb shell input`, `adb shell sendevent`, `adb shell monkey`, `adb exec-out screencap`, `gnome-screenshot`, `scrot`, `grim`, `base64 -d | sh` payloads targeting input tools). Primary security boundary remains OS UID/group isolation of `/dev/uinput` and ADB broker scoping.

## 2. Pillar 2 — 30 Hz `MotorTimelineChunk` & Continuous Input

### 2.1 Timeline Contract (`packages/contracts/src/motor-timeline.ts`)
- `sliceMs`: `33` (default `30 Hz`) or `16` (`60 Hz`), total duration `<= 2,000 ms`.
- `maxSimultaneousKeys`: up to `8` concurrent keys per slice (supports `W+Shift+Space+Ctrl+Attack+Ability`).
- `socdPolicy`: `"last_input_wins"` (default) | `"neutral"` | `"reject"` for opposing pairs (`A+D`, `W+S`, `Left+Right`, `Up+Down`).
- `mouseRel`: `{ dx, dy, wheelX?, wheelY? }` clamped to `[-4096, 4096]` integer counts. On RTC async chunk handoff (`cut_at_seq`), overlapping relative deltas are **never summed**; remaining slices of Chunk `N` are discarded at `t_cut` and absolute held keys/buttons/pointers are diffed (`state_diff`) against Chunk `N+1`.
- `pointers[]`: First-class multi-touch channel with `phase: "down" | "move" | "up" | "cancel"`, normalized `xNorm`/`yNorm` in `[0, 1]`, and partitioned `pointerId` pools:
  - `100..115`: VLM `MotorTimelineChunk` pointers.
  - `200..215`: Local `ReflexRuleEngine` pointers (cannot hijack an active operator drag).
- `epoch`: `{ displayId, logicalW, logicalH, videoW, videoH, rotation, contentRect }` + `expectedWindowId` / `expectedAppPackage`.

### 2.2 Linux Native Agent (`tools/device-agent-linux/src/input/uinput_evdev.rs`)
- Registers `REL_X` and `REL_Y` alongside `REL_WHEEL`/`REL_HWHEEL` on `Tsukaima Virtual Input`.
- Exposes clamped relative mouse delta emission (`emit_relative_pointer`) and `Drop` safety calling `release_all_keys()` on teardown.

## 3. Pillar 3 — Persistent Android Touch Bridge, Monotonic `ActionAgeGate` & `ReflexRuleEngine`

- **Persistent Touch Transports (`tools/device-node/src/drivers/`)**:
  - `scrcpy-control-codec.ts`: Pure-TS 32-byte binary `SC_CONTROL_MSG_TYPE_INJECT_TOUCH_EVENT` encoder (`action`, `pointerId: bigint`, `x`, `y`, `videoW`, `videoH`, `pressure: u16`, `actionButton`, `buttons`). Always emits `ACTION_DOWN`/`ACTION_MOVE`/`ACTION_UP`/`ACTION_CANCEL` (letting `scrcpy-server` compute pointer indices).
  - `maatouch-protocol.ts`: Pure-TS `d/m/u/c/r` serializer + contact-slot allocator + panic `r` reset.
  - `android-touch-router.ts`: Probes `scrcpy-control` -> `MaaTouch` -> explicit degraded-mode notification (refuses silent `adb shell` multi-touch fallback in `realtime_canvas`); emits `ACTION_CANCEL` for all active pointers immediately on rotation/epoch mismatch or transport drop.
- **Monotonic `ActionAgeGate` (`apps/server/src/services/realtime/action-age-gate.ts`)**: Computes `age = deviceNowMonoMs - obsMonoMs` on a single monotonic clock (immune to NTP wall-clock skew), rejecting negative/forged future timestamps (`age < 0`) and stale slices (`age > maxAgeMs`).
- **Declarative `ReflexRuleEngine` (`apps/server/src/services/goals/reflex-rule-engine.ts`)**:
  - Strictly declarative JSON rules (`packages/contracts/src/reflex-rules.ts`): normalized ROI, metric (`luma_mean`, `rgb_distance`, `frame_delta`), `hysteresisFrames`, `cooldownMs`, `maxFires`, `ttlMs`, `priority`, `chunkInteraction` (`overlay_isolated_pointer | preempt_and_abort_chunk | suppress_keys`), bounded micro-sequence (`<= 3` steps).
  - **Global Dim/Overlay Veto**: Before any reflex fires, verifies `outsideRoiDelta <= maxBackgroundDelta` and `globalLumaDrop <= maxGlobalLumaDrop`. If a sudden dimmed pixel-only modal (IAP/gacha/delete-save) appears over the ROI, aborts with `0` taps and escalates to cloud review.
  - **Oscillation Circuit Breaker**: Trips if rules ping-pong or produce zero post-fire visual delta across consecutive triggers.

## 4. Pillar 4 — Continuous Input Safety & 4-Space Coordinate Ledger

- **`InputLeaseWatchdog` (`apps/server/src/services/realtime/input-lease-watchdog.ts`)**:
  - Separates **heartbeat liveness** (`heartbeatTimeoutMs`, default `1,500 ms`, hard cap `2,000 ms`, renewed by chunks or `keepalive`) from **per-input max hold** (`maxHoldMs`, default `10,000 ms`).
  - Tracks live combined modifier + key state across chunk boundaries, rejecting destructive chords (`alt+f4`, `super+q`, `ctrl+w`, `ctrl+q`, `ctrl+shift+q`, `ctrl+shift+w`, `super+l`, `ctrl+alt+del`, `ctrl+alt+backspace`, `ctrl+alt+f1..f12`, `sysrq`).
  - Atomically releases all keys, mouse buttons, and Android `pointerId`s on lease expiry, focus loss, IAP/modal veto, or disconnect.
- **4-Space Coordinate Transform Ledger (`apps/server/src/services/realtime/coord-transform-ledger.ts`)**:
  - Single `f64` affine composition across `model_norm [0,1000] -> content_rect (excluding letterbox/notch) -> logical_viewport -> physical_device` with single final rounding.
  - Fail-closed on `NaN`, `Infinity`, or out-of-bounds (`< 0` or `> 1000` — never clamps to screen corners).
  - Enforces `<= 1.0 px` round-trip invertibility per display epoch.
