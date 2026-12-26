# Computer Use 3.0 v2 Specification (Zero-Hardcoding & Cross-Plane)

- Status: Accepted (v2.1 Hardened)
- ADR: [ADR 0018](../adrs/0018-computer-use-3-0-reactive-motor-control-and-modality-gating.md)
- Rollout DAG: `PR 1` -> (`PR 2` || `PR 3`) -> `PR 4`

## 1. Zero-Hardcoding Contract

No module in the Computer Use 3.0 v2 stack may contain:
- Hardcoded game titles, publisher/package identifiers, or application name allow/denylists.
- Natural-language objective keyword regexes for routing or modality classification.
- Shell command string regexes for `device_exec` gating.

Compliance is enforced continuously by `plugins/device-control/src/safety/zero-hardcoding-audit.test.ts` (comment-stripped, string-concatenation-folded static + directory discovery audit).

## 2. PR 1 — Contracts & Pure-Memory Motor Runtime

### 2.1 Contracts (`packages/contracts/src/`)
- `surface-control-mode.ts`:
  - `SurfaceControlModeSchema`: `"cli_batch" | "hybrid_work" | "gui_interactive" | "realtime_canvas"` with monotonic rank `0 < 1 < 2 < 3`.
  - Mandatory non-empty `surfaceEpoch`, `planeId`, `modeSource`, and safe integer monotonic counters (`<= Number.MAX_SAFE_INTEGER`).
  - `SignedDowngradeTokenSchema`: single-use `nonce`, `issuedAtMonoMs <= expiresAtMonoMs`, `planeId`, `surfaceEpoch`, `targetMode`, and `signatureHex`.
  - `SurfaceTelemetrySnapshotSchema`: pure OS/runtime telemetry (Android `androidAppCategory`, `audioUsage`, `hasRawGraphicsSurface`, `isImmersiveSticky`; Linux `isFullscreen`, `hasPointerLock`, `foregroundOwnsPty`; shared `a11yInteractiveNodeCount`, `opaqueSurfaceCoverageRatio`, `frameDeltaRatio`, `baselineFrameDeltaRatio`, `postInputFrameDeltaRatio`, `deltaA11yNodesAfterInput`).
- `motor-timeline.ts`:
  - `MotorTimelineChunkSchema`: `sliceMs` (`16..100`, default `33`), monotonic `dtOffsetMs`, total chunk duration `<= 2000 ms`, up to 8 simultaneous keys (`keysDown`), optional `mouseRel: { dx, dy, wheel }`, partitioned touch pointer pool `100..115`, `RoutablePointerActionSchema` (`100..115 | 200..215`), `socdPolicy` (`last_input_wins | neutral | first_input_wins`), and `mergeMode: "cut_at_seq"`.
- `reflex-rules.ts`:
  - `ReflexRuleSchema`: partitioned reflex pointer pool `200..215`, `reflexTapToPointerActions`, `allowFinancialOrDestructive: z.literal(false)`, `hysteresisFrames` (default `2`), ROI `[0,1]^2`, and `GlobalDimOverlayVetoConfigSchema`.
- `coord-ledger.ts`:
  - `CoordLedgerEpochSchema`: 4-space coordinate mapping (`video`, `logical`, `device`, `contentRect`), `rotation: 0 | 90 | 180 | 270`, `scaleFactor` (`0.5..4.0`), and shared `rotateNormalizedPoint` / `unrotateNormalizedPoint`.
- `plane-capabilities.ts`:
  - `PlaneCapabilitiesSchema`: `hasRealtimeTouchTransport`, `hasRelativePointerTransport`, `hasWaydroidBinding`, `hasKernelExecIsolation`, `hasNftablesWaydroidIsolation`, `waydroidDetected`, and `resolvePlaneBindingStatus` (`standalone | bound | unbound_restricted`).

### 2.2 Pure-Memory Runtime (`apps/server/src/services/realtime/`)
- `action-age-gate.ts`: monotonic `A_i = nowMonoMs - obsMonoMs` gate rejecting stale chunks and future clock skew.
- `input-lease-watchdog.ts`: tracks active keys/buttons/pointers with dead-man's-switch TTL and immediate reverse-order release on focus loss or preemption.
- `coord-transform-ledger.ts`: normalized `[0,1]^2` <-> video (including `videoToNormalized` letterbox inverse)/logical/device transforms with `<= 1 px` roundtrip bound across `1.0x–2.0x` fractional scales and `0/90/180/270` rotations.
- `motor-timeline-player.ts`: receding-horizon `cut_at_seq` handoff with automatic cut-pointer cancellation and button-release diffing, `planeId` verification, SOCD resolution, omitted-key auto-release, and fail-closed `CAPABILITY_UNAVAILABLE` when transport capabilities are absent.

## 3. PR 2 — Zero-Hardcoding Telemetry FSM, Reflex Engine & Capability Gate

- `apps/server/src/services/goals/surface-control-mode.ts`:
  - Monotonic lattice `effectiveMode = max(declaredMode, telemetryMode, latchedEpochMode)` with bounded per-epoch latch map (`epochLatches`) surviving ABA focus transitions.
  - Strictly validates `planeId` invariance, monotonic `timestampMonoMs`, and single-use `nonce` + strict downward `targetMode` on signed downgrade tokens.
  - Negative OS vetoers (`CATEGORY_VIDEO`/`CATEGORY_AUDIO`/passive `USAGE_MEDIA`; Linux `/dev/pts/*` PTY without pointer lock) balanced with positive pointer-lock, blindspot triplet, and high-coverage opaque canvas input-visual causality (covering sideloaded `USAGE_MEDIA` games and browser WebGL canvases).
- `apps/server/src/services/goals/realtime-cadence-controller.ts`: `5 Hz` (`200 ms`) cadence, `ui-quiescence` bypass in `realtime_canvas`, sparse steady-state tick skipping.
- `apps/server/src/services/goals/reflex-rule-engine.ts`: bounded local ROI matcher, `planeId` isolation, per-frame `pointerId`/`key` collision prevention, future-timestamp rejection, scene-change abort (`>= 50%` delta held 3 frames) preserving luminance anchor, and upward-anchored Global Dim/Overlay veto resistant to slow-ramp EMA dimming.
- `plugins/device-control/src/safety/exec-mode-gate.ts`: capability-handle-only gate enforcing `planeId` match, `realtime_canvas` blocking, fail-closed peer `boundPlaneModes` requirement when `bound`, kernel/nftables isolation verification, and `unbound_restricted` fail-closed behavior.

## 4. PR 3 — Low-Latency Transport Layer

- `tools/device-node/src/drivers/scrcpy-control-codec.ts`: pure-TS 32-byte big-endian `INJECT_TOUCH_EVENT` codec with finite input validation, `>65535` proportional `uint16` scaling, and zeroed `UP`/`CANCEL` pressure.
- `tools/device-node/src/drivers/maatouch-protocol.ts`: pure-TS `d`/`m`/`u`/`c`/`r` encoder with finite validation (no built-in `w ms`).
- `tools/device-node/src/drivers/android-touch-router.ts`: serialized async-mutex persistent touch router supporting `0/90/180/270` rotation transforms, `100..115` + `200..215` pointer pools, fail-closed MaaTouch slot exhaustion, reverse-order `ACTION_CANCEL` sweep, and zero silent fallback to `adb shell input`.
- `tools/device-agent-linux/src/input/uinput_evdev.rs`: dedicated `"Tsukaima Virtual Relative Mouse"` `VirtualDevice` (`REL_X`/`REL_Y` isolated from `ABS_X`/`ABS_Y` for `libinput`/Wayland safety), explicit `POINTER_MOVE_REL_CODE` preserving scroll/wheel callers, `held_buttons` tracking, and poison-resilient `Drop` dead-man's-switch.

## 5. PR 4 — Linux + Waydroid Hybrid Plane Coordinator

- `packages/contracts/src/plane-binding.ts`: `PlaneBindingContractSchema`, `GeometryStampSchema`, `CrossPlaneGateInputSchema`, JSON-serializable `FrameEnvelopeSchema`, and UTF-8 FNV-1a `fnv1a64Hex` / `computeGeometryHash` bit-exact with Rust `toplevel_privacy::fnv1a64_hex`.
- `apps/server/src/services/realtime/hybrid-plane-coordinator.ts`: shared monotonic `preemptionEpoch` + `leaseEpoch` fence enforcing active guest lease ownership, LXC `THAWED -> FROZEN` queue drop + `needsCancelSweep` + post-thaw `ACTION_CANCEL`, fail-closed `multi_windows=true` rejection, explicit clipboard bridge.
- `apps/server/src/services/realtime/cross-plane-gate.ts`: dual-plane admission gate, clamped guest coordinate mapping, and `ERR_STALE_GEOMETRY` hash verification.
- `apps/server/src/services/realtime/screencap-circuit-breaker.ts`: bounded 64 KiB PNG+`IHDR` header stripping (AMD `amdgpu.ids` fix), `> 250 ms` / future-skew / duplicate `frameSeq` rejection, and `CAPTURE_DEGRADED` circuit breaker.
