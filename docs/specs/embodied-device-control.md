# Embodied Device and Game Control specification

## Context and goal

Tsukaima already supports chat channels (`onebot-napcat`), delegated coding workspaces (`acp` and
native Pi workspaces), multimodal inspection (`media-understanding`), procedural instructions
(`skills`), and structured file-native knowledge (`Scoped Memory VFS`). What it lacks is a
domain-agnostic **embodied execution plane** capable of operating:

1. **Desktop operating systems** (Linux X11/Wayland with `AT-SPI2` and `xdotool`/`ydotool`/`uinput`,
   plus pluggable Windows UIA and macOS Accessibility drivers).
2. **Mobile operating systems** (Android devices and emulators via `ADB`, `uiautomator`, and
   `scrcpy`-compatible low-latency frame capture).
3. **Heterogeneous 2D and 3D games** (strategy/tactical UIs such as *Arknights*, card/turn-based
   games, and real-time 15–30 Hz action loops backed by local Vision-Language-Action models such as
   `GameScaling-0.8B/2B` or `NitroGen`).

Hard-coding game-specific OCR templates or platform-specific ADB commands inside the server process
would couple the host to display servers, leak hardware privileges into the chat runtime, and force
code changes for every new app or game. Instead, this specification splits device control into:

- **Shared Protocol Contracts (`packages/contracts/src/device-control.ts`)**: A Universal
  Capability Hardware Abstraction Layer (HAL), normalized `[0, 1000]` viewport coordinate space,
  micro-macro action steps with UI assertions, edge watcher rules, local action-policy loop configuration (compat alias: autopilot; long-running orchestration lives in [goal-execution-surface.md](goal-execution-surface.md)), and
  bidirectional WebSocket JSON-RPC envelopes.
- **Built-in Control-Plane Plugin (`plugins/device-control`)**: An authenticated reverse-WebSocket
  gateway inside `@tsukaima/server` that manages remote or local edge nodes, enforces target app
  allowlists/blocklists and human-yield guardrails, stores annotated Set-of-Mark (SoM) frames in
  `MediaStore`, exposes five chat tools (`device_list`, `device_observe`, `device_act`,
  `device_watch`, `device_policy` (compat alias: `device_autopilot`)), injects active device/watcher status into `<turn-context>`,
  and provides a bilingual (`en` / `zh-cn`) WebUI control panel with an emergency kill-switch.
- **Cross-Platform Edge Daemon (`tools/device-node`)**: A standalone Bun daemon running on the
  user's desktop, gaming rig, or Android host that dials into `plugins/device-control`, discovers
  OS/mobile/window targets, runs zero-token edge watchers, and executes either discrete UI
  micro-macros or 15–30 Hz local VLA inference loops with 10 ms Human-First Yield.
- **Domain Adaptation via `skills` + `Scoped Memory VFS`**: Zero-code `SKILL.md` playbooks and
  `/shared/devices/*` or `/shared/games/*` VFS documents carry app/game semantics without touching
  plugin TypeScript code.

## Architecture boundaries

```text
+-----------------------------------------------------------------------------------+
| @tsukaima/server                                                                  |
|  - Turn Context (<turn-context> section "device-control")                         |
|  - Scoped Memory VFS (mem_tree / mem_read / mem_patch) + Skills (SKILL.md)        |
|  - plugins/device-control                                                         |
|     * Single-Port Host Ingress (/ws/plugins/device-control/node + Better Auth tsk_m_* tokens)      |
|     * Policy Fence (allowedApps, blockedAppPatterns, admin gates, human cooldown) |
|     * SoM Annotator + MediaStore ingestion (context.media.store)                  |
|     * Tools: device_list, device_observe, device_act, device_watch,               |
|              device_autopilot                                                     |
|     * WebUI Admin Panel (en / zh-cn, live nodes, watchers, emergency kill-switch) |
+-----------------------------------------+-----------------------------------------+
                                          | Authenticated Reverse WebSocket (JSON)
                                          v
+-----------------------------------------------------------------------------------+
| tools/device-node (Edge Daemon on Linux / Windows / macOS / Android Host)         |
|  - Node Session Client (auto-reconnect, capability advertisement, event push)     |
|  - Mode A: Micro-Macro Executor (targetRef -> bounds center, wait_ui, assert_text)|
|  - Mode B: Zero-Token Edge Watcher Loop (text_match, ui_selector, frame_delta)    |
|  - Mode C: Local VLA Autopilot Loop (15-30 Hz HTTP OpenAI VLM / NitroGen adapter) |
|  - Drivers:                                                                       |
|     * linux-desktop (X11/Wayland windowing, AT-SPI2 tree, pointer/kbd, yield)     |
|     * android-adb (adb devices, uiautomator XML -> #ref tree, screencap, intents) |
|     * mock-driver (deterministic CI / integration test harness)                   |
+-----------------------------------------------------------------------------------+
```

## Universal Capability HAL and coordinate space

### Capability flags

Every target advertised by an edge node declares a non-empty subset of capabilities:

- `frame.capture`: Returns a PNG or JPEG viewport frame with pixel dimensions.
- `ui.tree`: Returns structured accessibility / UI hierarchy nodes (`AT-SPI2` on Linux,
  `uiautomator` XML on Android) pruned to visible or interactive elements with stable per-snapshot
  `#ref` identifiers (`#1`, `#2`, ...).
- `pointer`: Desktop cursor actions (`move`, `click`, `double_click`, `right_click`, `down`, `up`,
  `drag`, `scroll`).
- `touch`: Mobile/tablet touch gestures (`tap`, `long_press`, `swipe`, `pinch`).
- `keyboard`: Key press/hold (`press`, `down`, `up`, `hotkey`) and IME-safe Unicode/CJK text
  injection (`type_text` via clipboard or ADB broadcast fallback).
- `gamepad`: Virtual controller state (`buttons`, `leftStick`, `rightStick`, `triggers`, `holdMs`).
- `system`: OS-level navigation and window management (`focus_window`, `launch_app`, `back`,
  `home`, `recents`, `clipboard_set`).
- `autopilot`: Edge-local closed-loop VLA execution without cloud LLM round-trips per frame.

### Normalized `[0, 1000]` coordinates and `#ref` targeting

All model-facing coordinates use a resolution-independent `[0, 1000] x [0, 1000]` floating-point or
integer grid (`(0, 0)` top-left, `(1000, 1000)` bottom-right):

$$x_{\text{px}} = \operatorname{round}\!\left(\frac{x_{\text{norm}}}{1000} \cdot W\right), \qquad y_{\text{px}} = \operatorname{round}\!\left(\frac{y_{\text{norm}}}{1000} \cdot H\right)$$

When an observation includes `uiNodes`, pointer and touch steps may omit `(x, y)` and pass
`targetRef: "#12"` instead; the driver or host resolves `#12` to the center of its normalized
`bounds` from the latest snapshot on that target.

## Three-tier execution routing

1. **Mode A — Discrete GUI & Tactical Micro-Macros (`device_observe` + `device_act`)**:
   - Used for OS desktop workflows, mobile apps, menus, and turn-based/pausable strategy games.
   - `device_act` accepts a batch of `steps` (`1..32`), executing them sequentially on the edge
     node with `wait_ui` and `assert_text` guards. If any assertion or action fails—or if physical
     human input is detected when `yieldOnHumanInput` is enabled—execution aborts immediately at
     that step and returns the exact `completedSteps` count and failure reason.
2. **Mode B — Zero-Token Edge Watchers (`device_watch`)**:
   - Used for co-op monitoring, build/download completion, battle victory/warning banners, or HP/cost
     thresholds without polling a cloud VLM.
   - Evaluates `text_match`, `ui_selector`, `frame_delta`, or `roi_luma` locally at `200ms..60s`
     intervals and pushes `watcher.triggered` events to `plugins/device-control`, which queues them
     into a bounded ring buffer surfaced in `<turn-context>` (and optionally submits a background
     turn when configured).
3. **Mode C — High-Frequency Local VLA Autopilot (`device_autopilot`)**:
   - Used for 15–30 Hz 3D locomotion, camera control, and real-time combat where 500–2,000 ms cloud
     LLM latency is unusable.
   - `tools/device-node` captures frames locally and queries an OpenAI-compatible vision endpoint
     (such as `llama-server` serving `GameScaling-0.8B/2B` GGUF or a local policy server) with the
     current `goal`, parses compact JSON action outputs, and dispatches inputs locally until
     `maxDurationMs` elapses, the goal finishes, human input intervenes, or `emergency_stop` fires.

## Safety fencing and Human-First Co-op guardrails

1. **Target App Allowlist & Sensitive App Blocklist (`policy-fence.ts`)**:
   - By default, `blockedAppPatterns` rejects actions when the active window or target package
     matches password managers (`1password`, `bitwarden`, `keepass`), payment/banking surfaces
     (`alipay`, `wallet`, `bank`, `checkout`), privilege escalation prompts (`polkit`, `sudo`,
     `gksudo`, `pkexec`), or raw root shells unless explicitly overridden by an administrator.
   - When `defaultAllowedApps` is non-empty, `device_act` and `device_autopilot` deny execution on
     any target whose `activeApp` does not match an allowed identifier.
2. **Human-First Yield (`yieldOnHumanInput`)**:
   - Edge drivers track unexpected physical cursor movement or physical keystrokes outside injected
     synthetic events. Upon human intervention, `device-node` immediately pauses active macros and
     autopilot loops, emits a `human.intervened` event, and enforces `yieldCooldownMs` (default
     `3,000 ms`) before autonomous actions may resume.
3. **Caller & Surface Authorization**:
   - All five model tools are scoped to `surface: "chat"` (never leaked into isolated coding
     sub-agents).
   - Non-admin callers in shared group chats cannot invoke `system` app-launch intents, start
     `device_autopilot`, or trigger `emergency_stop` across other sessions when `adminOnlyAct` is
     enabled (default `true` for group chats).
4. **Global Kill-Switch**:
   - Both `device_autopilot({ action: "emergency_stop" })` and WebUI RPC
     `device-control.emergencyStop` immediately broadcast `emergency_stop` to every connected edge
     node, releasing held keys/buttons/sticks, clearing watchers if requested, and halting loops.

## Acceptance criteria

1. `packages/contracts/src/device-control.ts` validates all coordinate bounds, capability flags,
   UI accessibility nodes, action step unions, watcher specs, autopilot commands, and WS envelopes
   with unit tests.
2. `plugins/device-control` registers as a built-in plugin mounted directly on Tsukaima's main
   server port via `@tsukaima/sdk` `context.ingress` (`/ws/plugins/device-control/node` and
   `/api/plugins/device-control/health`), authenticated through Better Auth scoped machine tokens
   (`ingress:device-control`) or admin Bearer sessions, with `MediaStore` SoM frame persistence,
   `<turn-context>` status/event hints, and bilingual (`en` / `zh-cn`) WebUI panel including
   one-click scoped token issuance/revocation.
3. `tools/device-node` connects over real WebSocket to `plugins/device-control`, implements modular
   `linux-desktop`, `android-adb` (including real `uiautomator` XML bounds -> `[0, 1000]` `#ref`
   tree parser), and `mock-driver` backends, edge watcher evaluation, and local VLA HTTP autopilot.
4. Starter skill playbooks (`docs/examples/skills/`) demonstrate desktop OS, Android `scrcpy`/`ADB`,
   and tactical/3D game operation paired with `Scoped Memory VFS`.
5. Every created or modified file stays strictly within `tools/ops/file-budget.ts` limits, and
   `bun run check` + `bun run check:secrets` pass with zero errors.

## Built-in Host ADB bridge and wireless pairing

When the Tsukaima server can reach Android targets directly (USB attachment, same-LAN Android 11+
Wireless Debugging, Tailscale/ZeroTier overlay, or co-located Waydroid/Redroid/MuMu containers),
`plugins/device-control` runs an in-process **Built-in Host ADB** session (`nodeId: "host-adb"`) so
no external `tools/device-node` daemon is required:

- **Persistent RSA Key Home (`<TSUKAIMA_DATA_DIR>/device-control/adb/.android`)**: Every `adb`
  invocation sets `HOME`, `ANDROID_SDK_HOME`, and `ADB_VENDOR_KEYS` to the persistent data volume so
  SPAKE2 wireless pairings survive Docker image upgrades and container recreations.
- **Admin Pairing, Discovery & Connection RPCs**:
  - `device-control.adb.status`: Probes `adb version`, persistent key presence, `adb devices -l`
    states (`device`, `unauthorized`, `offline`), and `adb mdns services` LAN discovery
    (`_adb-tls-pairing._tcp` and `_adb-tls-connect._tcp`).
  - `device-control.adb.pair`: Validates strict `host:port` and 6-digit pairing codes (rejecting
    shell metacharacters and leading CLI flags), runs `adb pair` via `Bun.spawn` argv arrays, and
    optionally chains `adb connect`.
  - `device-control.adb.connect` / `device-control.adb.disconnect`: Connects or disconnects TCP/IP
    ADB endpoints, persisting remembered endpoints in `storage.global` (`adb.savedEndpoints`) and
    automatically healing `offline` or dropped endpoints on server startup and periodic background
    polls (`hostAdbPollIntervalMs`).

## Built-in Host Linux SSH & embedded Waydroid dual-plane bridge

In addition to Android direct connect, `plugins/device-control` runs an in-process **Built-in Host
Linux SSH** manager (`HostSshManager`, mounting `nodeId: "host-ssh:<hostId>"`) so Tsukaima can
actively connect to remote Linux desktops, homelab servers, and embedded Waydroid containers over
standard OpenSSH (`sshd` port 22) without pre-installing any remote `device-node` daemon:

- **Persistent Ed25519 Keys & OpenSSH Multiplexing (`<TSUKAIMA_DATA_DIR>/device-control/ssh`)**:
  `SshKeyManager` auto-provisions an unencrypted `id_ed25519` / `id_ed25519.pub` keypair (`0o700`
  directory, `0o600` private key) and `known_hosts` file in the persistent data volume.
  `SshCommandRunner` passes `-T` (8-bit clean binary stdout for PNG capture) and
  `ControlMaster=auto` with a short hashed `/tmp/tsk-ssh-<sha256-16>` Unix domain socket so GUI
  observations, shell commands, and remote Waydroid ADB calls reuse one warm SSH connection.
- **Dual-Plane Target Mounting (Linux Host + Remote Waydroid / ADB)**:
  - **Linux Plane (`linux:<hostId>`)**: `LinuxDesktopDriver` probes remote `/run/user/$UID/wayland-*`
    and `/tmp/.X11-unix/X*` sockets automatically, parses `grim` PNG `IHDR` headers directly when
    `xdpyinfo`/`wlr-randr` are absent, and supports native Wayland `wtype`/`ydotool` keyboard and
    pointer fallbacks. On headless servers with no active compositor yet, `linux:<hostId>` mounts
    with `["shell", "system"]` capabilities and upgrades automatically to full GUI capabilities once
    a headless Wayland compositor (`weston --backend=headless-backend.so` or `cage`) starts.
  - **Guarded `device_exec` Chat Tool (`device-control.exec`)**: Executes POSIX shell commands,
    file/package administration, and container/Waydroid orchestration on `"shell"`-capable Linux
    targets, gated by `allowRemoteShell`, `adminOnlyAct`, surface isolation (`surface: "chat"`), and
    audit logging.
  - **Embedded Waydroid / Android Plane (`android:<hostId>:<serial>`)**: When `discoverWaydroid` is
    enabled, `HostSshManager` inspects `waydroid status` over the same `SshCommandRunner`, connects
    the remote host's `adb` to Waydroid's bridge IP (`192.168.240.112:5555`), and mounts discovered
    Waydroid/Redroid/USB Android instances as namespaced `android` targets with full `uiautomator`
    `#ref` accessibility trees, touch gestures, and zero-token `EdgeWatcherEngine` monitoring.
- **Admin Management RPCs (`device-control.ssh.{status,connect,disconnect,waydroid}`)**:
  Expose public-key retrieval, strict endpoint/username validation, `storage.global`
  (`ssh.savedHosts`) auto-reconnect, and one-click headless Weston + Waydroid session startup.
## Multimodal tool vision, SoM coordinate overlay, and WebUI live takeover console

To ensure LLM agents directly perceive live device viewports and operators can inspect or manually take over remote Linux desktops, headless Wayland compositors, and embedded Waydroid screens from the WebUI without opening extra ports:

- **End-to-End Multimodal Tool Image Bridge (`packages/core/src/harness/tool-bridge.ts`)**:
  - `unwrapDurableToolResult` converts `ToolResult.images` and `{ type: "image", data, mimeType }` content blocks into TanStack AI `ContentPart[]` (`{ type: "text", content }` + `{ type: "image", source: { type: "data", mimeType, value } }`) so vision-capable chat models receive actual screenshots on `device_observe` and `device_act({ observeAfter: true })`.
  - `estimateChatMessageTokens` prices base64 media `ContentPart`s at a bounded `1_200` vision-token budget rather than raw `base64.length / 4` character counts, preventing premature context compaction.
  - `ingestObservationResult` tags stored frames with `{ conversationId, pluginId: "device-control", somAnnotated, targetId }`, and `plugins/media-understanding` permits `understand_media` fallback analysis on generated tool media scoped to the same `conversationId`.
- **Headless Wayland / X11 Capture & Session Re-Probe (`tools/device-node/src/drivers/linux-capture.ts`)**:
  - Wayland capture falls back across `grim -t png -`, `weston-screenshooter` (inside an isolated `mktemp -d` staging directory), `spectacle -b -n`, and `gnome-screenshot`.
  - X11 capture falls back across `maim`, ImageMagick `import -window root`, `scrot`, and single-frame `ffmpeg -f x11grab`.
  - `SshCommandRunner.manageWaydroid("start_headless")` prefers wlroots headless compositors (`cage` -> `sway`) before `weston --backend=headless-backend.so --debug` so `grim` works zero-config, and `LinuxDesktopDriver` automatically re-probes display sockets when a session transitions from `"headless"` to active Wayland/X11.
- **Zero-Native-Dependency Set-of-Mark Renderer & `DeviceFrameHub` (`plugins/device-control/src/{som-renderer,frame-hub}.ts`)**:
  - Pure TypeScript + `node:zlib` PNG RGBA codec downscales high-DPI captures (`maxWidth`, default `1280` for agent vision and `640` for WebUI thumbnails) and draws `[0..1000]` dashed 200-unit grid rulers plus emerald `#ref` accessibility bounding boxes and 5x7 glyph tags directly onto the image.
  - `DeviceFrameHub` coalesces concurrent `acquireFrame()` requests per target into a single upstream `observe()` flight, piggybacks on `gateway.onObservation` events emitted during agent tool turns, and caches per-resolution/SoM variants.
- **Single-Port Admin Preview & Interactive Takeover Ingress (`plugins/device-control/src/live-console-ingress.ts`)**:
  - `GET /api/plugins/device-control/frame` (`auth: { mode: "admin" }`, `Cache-Control: no-store, max-age=0`) serves downscaled live PNG thumbnails for `DeviceTargetCard`.
  - `WS /ws/plugins/device-control/console` (`auth: { mode: "admin" }`) streams binary frames (`[4-byte BE uint32 headerLen][UTF-8 JSON DevicePreviewFrameMeta][image bytes]`) and accepts `console.subscribe`, `console.refresh`, `console.takeover`, and `console.act` (with RPC fallbacks `device-control.preview.{frame,takeover,act}`).
  - Enabling **Interactive Takeover** in `DeviceTakeoverModal` acquires and renews a Human-First Yield lease (`humanYieldUntilMs`), automatically stopping active `device_autopilot` loops and causing concurrent AI `device_act` calls to yield cleanly with `human_input_yield_active` until the operator switches to View-Only or closes the modal.
## Semantic Accessibility Bridge, Fast Streaming Capture, and Vector-Decoupled SoM Console

To eliminate per-frame CLI/PNG bottlenecks, prevent fullscreen games from hanging `uiautomator`, and give LLM agents zero-screenshot semantic accessibility control across Android and Linux desktops:

- **Dedicated Semantic Accessibility Plane (`device_a11y` & `{ kind: "a11y" }` Micro-Macros)**:
  - Targets advertise the `"a11y"` capability alongside `"ui.tree"` and enrich `DeviceUiNode` with hierarchy `depth`, `contentDescription`, `resourceId`, `actions` (`click`, `long_click`, `focus`, `set_text`, `clear_text`, `scroll_forward`, `scroll_backward`, `expand`, `collapse`, `select`), and state flags (`checkable`, `checked`, `selected`, `editable`, `scrollable`, `password`, `focused`, `enabled`), automatically masking `password: true` values (`val="***"`).
  - `device_a11y` (`op: "tree" | "query" | "act"`) inspects or filters accessibility trees without capturing screenshots (`0` vision tokens) and executes semantic actions by `targetRef` (`#N`) or `DeviceUiSelector` (`role`, `textContains`, `resourceId`, `checked`, `editable`, `scrollable`).
  - On **Linux (`linux-a11y-bridge.ts`)**, `LinuxDesktopDriver.executeAccessibilityAction` invokes `Atspi.Action.do_action`, `Atspi.EditableText.set_text_contents`, and `Atspi.Component.grab_focus` directly over `AT-SPI2` in the background—operating GTK/Qt/Electron widgets **without moving or seizing the user's physical mouse cursor**, and discovers `gamescope` / `libei` (`LIBEI_SOCKET`) sessions automatically.
  - On **Android (`android-fast-bridge.ts`)**, `AndroidAdbDriver` extracts compressed hierarchies (`uiautomator dump --compressed /dev/tty`), implements atomic `ADB_CLEAR_TEXT` / keycombination clearing + Unicode/CJK `set_text`, container-scoped `scroll_forward` / `scroll_backward`, `notifications` / `quick_settings` statusbar actions, and dual-touch `pinch` gestures.
- **Pixel-Accurate ROI Luma / Frame-Delta Watchers & Adaptive Fast Capture (`image-surface.ts`)**:
  - `EdgeWatcherEngine` decodes frames into packed RGBA surfaces, crops normalized `condition.roi` regions in pixel space, and computes ITU-R BT.601 luma grids (`computeMeanLuma`, `computeLumaFrameDelta`) rather than sampling compressed PNG DEFLATE bytes.
  - `AndroidFastCaptureBridge` supports `RawWithGzip` (`screencap | gzip -1` -> pure-TS `RGBA_8888`/`BGRA_8888`/`RGB_565` decode) with automatic fallback to `screencap -p`, plus an adaptive fullscreen-game `uiautomator` timeout circuit-breaker so 3D/Unity games (*Arknights*, *Genshin*, *Star Rail*) never stall `fastCapture` streams.
  - `captureLinuxScreenshot` prefers low-latency streaming JPEG (`grim -t jpeg -q 82 -` / `maim --format=jpg`) during `fastCapture` while retaining lossless PNG for static observations.
- **Vector-Decoupled High-FPS WebUI Takeover Console (`ui-som-overlay.tsx`, `frame-hub.ts`)**:
  - `DeviceFrameHub` decouples high-rate frame streaming (`1 / 2 / 5 / 10 / 15 fps`, `bakeSom: false`) from `2.5s` TTL-cached accessibility snapshots, attaching structured `uiNodes` inside binary `DevicePreviewFrameMeta` envelopes without blocking on server-side PNG pixel re-encoding.
  - `DeviceSomVectorOverlay` renders a crisp `<svg>` `[0..1000]` grid and interactive `#ref` badges on the client, featuring a hover accessibility inspector (`role`, `label`, `resourceId`, `actions`) and one-click semantic `a11y` dispatch, while VLM `ToolResult.images` continue receiving baked SoM raster overlays.
