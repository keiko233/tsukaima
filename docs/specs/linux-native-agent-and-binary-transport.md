# Linux Native Device Agent and Binary Transport specification

## 1. Context, problem statement, and current bottlenecks

The [Embodied Device and Game Control specification](embodied-device-control.md) established Tsukaima's
Capability HAL, single-port reverse-WebSocket gateway (`plugins/device-control/src/ws-gateway.ts`),
cross-platform Bun edge daemon (`tools/device-node`), and in-process Built-in Host Linux SSH bridge
(`plugins/device-control/src/host-ssh-manager.ts`). While that architecture works zero-config for
discrete LLM tool turns (`device_observe`, `device_act`, `device_a11y`), interactive WebUI takeover
and high-frequency Linux desktop/game operation expose four structural bottlenecks:

1. **Per-frame subprocess and SSH fork overhead (`host-ssh-manager.ts`, `linux-capture.ts`)**:
   - Each capture spawns a remote shell pipeline (`grim`, `wayshot`, `weston-screenshooter`,
     `spectacle`, `maim`, `import`, or `ffmpeg -f x11grab`) over an SSH `ControlMaster` channel,
     allocating a fresh compositor/X11 client, encoding a full PNG to stdout, and tearing down the
     process. Even on a local LAN, per-frame latency sits at 120–450 ms, capping sustained preview
     rates at 2–5 FPS.
   - Input injection (`linux-input.ts`) and accessibility probing (`linux-a11y-bridge.ts`) similarly
     spawn `xdotool`, `ydotool`, `wtype`, or Python `gi.repository.Atspi` helper processes per call,
     causing cold-start jitter and losing persistent portal/libei sessions between steps.
2. **JSON + Base64 wire amplification (`ws-gateway.ts`)**:
   - The node-to-host WebSocket (`/ws/plugins/device-control/node`) currently carries only UTF-8 JSON
     envelopes (`deviceNodeEnvelopeSchema`). Every screenshot in `node.result` is Base64-encoded
     (+33% byte expansion), serialized into a single JSON string, and parsed back into JS heap
     strings before `Buffer.from(..., "base64")` recovers raw bytes. At 1080p, a single PNG frame
     consumes 1.5–4 MB of transient JSON strings and triggers GC pauses under sustained polling.
3. **Pull-driven polling and full-frame PNG rasterization (`frame-hub.ts`, `live-console-ingress.ts`)**:
   - `DeviceFrameHub` coalesces concurrent `acquireFrame()` calls, yet the WebUI console
     (`/ws/plugins/device-control/console`) still drives capture with a `setInterval` pull timer.
     Every tick waits for an end-to-end `observe` RPC round-trip, optionally decodes and downscales
     PNG in pure TypeScript (`som-renderer.ts`), and pushes an independent full image rather than
     inter-frame delta video chunks.
4. **No physical input telemetry or persistent Wayland Portal consent**:
   - Short-lived CLI screenshotters cannot hold an XDG Desktop Portal `ScreenCast` PipeWire stream or
     a `RemoteDesktop` / `libei` input session across frames, nor can they observe physical `evdev`
     pointer/keyboard motion continuously to enforce sub-10 ms Human-First Yield.

This specification introduces **Protocol v2** with the **`TSKB` v1 binary transport** over the
existing single-port reverse WebSocket, paired with a standalone **Rust Linux Native Agent**
(`tools/device-agent-linux`) and a **WebCodecs live console** in `plugins/device-control`.

## 2. Control-plane vs. Media-plane architecture

Both planes multiplex over the **same single-port Elysia WebSocket endpoints** already registered
through `@tsukaima/sdk` `context.ingress`—no extra TCP/UDP ports, TURN relays, or sidecar HTTP
servers are required:

```text
+-------------------------------------------------------------------------------------+
| WebUI Admin Console (apps/web + plugins/device-control/src/ui-takeover-*.tsx)       |
|  - Control plane (WS text JSON): console.subscribe / console.stream / console.tree  |
|  - Media plane   (WS binary TSKB): VIDEO_CHUNK -> WebCodecs VideoDecoder -> <canvas>|
|                                    PREVIEW_IMAGE -> <img>/<canvas> fallback         |
|                                    FAST_INPUT (client -> server, 16-byte BE)        |
|  - Vector SoM Overlay (ui-som-overlay.tsx): SVG [0..1000] grid + #ref badges        |
+------------------------------------------+------------------------------------------+
                                           | WS /ws/plugins/device-control/console
                                           | (Admin Bearer session, Text + Binary)
                                           v
+-------------------------------------------------------------------------------------+
| @tsukaima/server -> plugins/device-control                                          |
|  - ws-gateway.ts: Protocol v1/v2 session registry, stream slot table, binary router |
|  - frame-hub.ts:  Latest-frame cache, subscriber refcount, zero-copy TSKB fanout    |
|  - live-console-ingress.ts: WebCodecs/JPEG/polling mode negotiation, fast-input fwd |
|  - policy-fence.ts: App allowlist/blocklist, admin gates, human-yield lease         |
+------------------------------------------+------------------------------------------+
                                           | WS /ws/plugins/device-control/node
                                           | (Scoped tsk_m_* token, Text + Binary)
                                           v
+-------------------------------------------------------------------------------------+
| tools/device-agent-linux (Rust Native Edge Agent)                                   |
|  - Control plane (JSON): node.hello (v2), host.command (observe/act/exec/stream.*)  |
|  - Media plane   (TSKB): PipeWire/X11-SHM -> VA-API/NVENC/x264 Annex-B -> VIDEO_CHUNK|
|                          On-demand PNG/JPEG -> OBSERVE_BINARY / PREVIEW_IMAGE       |
|                          FAST_INPUT -> reis (libei) / /dev/uinput (<5 ms injection) |
|  - Persistent Subsystems: standalone ScreenCast restore_token, zbus AT-SPI2 cache,  |
|                           physical evdev human-yield monitor, guarded local shell   |
+-------------------------------------------------------------------------------------+
```

**Plane separation invariants**:

- **Control plane (WebSocket Text frames, UTF-8 JSON)** carries low-rate, schema-validated RPCs:
  `node.hello`, `host.welcome`, `node.heartbeat`, `host.ping`, `host.command` (`observe`, `act`,
  `exec`, `watch.upsert`, `watch.remove`, `action_policy`, `autopilot`, `emergency_stop`,
  `stream.start`, `stream.stop`, `stream.keyframe`), `node.result`, and `node.event`.
- **Media & fast-input plane (WebSocket Binary frames, `TSKB` v1)** carries high-rate opaque
  payloads (`VIDEO_CHUNK`, `OBSERVE_BINARY`, `FAST_INPUT`, `PREVIEW_IMAGE`) with zero Base64
  encoding and zero JSON parsing on the hot path between keyframes.

## 3. Protocol v2 capability negotiation and backward compatibility

Protocol v2 is strictly additive over Protocol v1 so existing JS `tools/device-node` daemons,
Built-in Host ADB (`nodeId: "host-adb"`), and Built-in Host SSH (`nodeId: "host-ssh:<hostId>"`)
continue operating without modification.

### 3.1 Handshake fields (`packages/contracts/src/device-control-protocol.ts`)

1. **`node.hello` additions (all optional)**:
   - `protocolVersion?: 1 | 2` (defaults to `1` when omitted).
   - `binaryFrames?: boolean` (`true` when the node can send/receive `TSKB` v1 binary WS frames).
   - `videoCodecs?: ("h264" | "hevc" | "jpeg")[]` (ordered preference list of encoder codecs
     available on the node; max 8 entries).
2. **`host.welcome` additions (all optional)**:
   - `protocolVersion?: 1 | 2` (negotiated effective version: `min(node.protocolVersion ?? 1, 2)`).
   - `binaryFrames?: boolean` (`true` only when both host and node advertise `binaryFrames: true`).
3. **Target capability flag (`packages/contracts/src/device-control.ts`)**:
   - Targets capable of push-based streaming include `"video.stream"` in `DEVICE_CAPABILITIES`
     alongside `"frame.capture"`.

### 3.2 Backward compatibility matrix

| Node implementation | `protocolVersion` | `binaryFrames` | `"video.stream"` | Gateway behavior |
| :------------------ | :---------------- | :------------- | :--------------- | :--------------- |
| Legacy `tools/device-node` (v1) | omitted (`1`) | omitted (`false`) | absent | JSON Base64 `observe` + legacy console polling |
| Built-in Host ADB / SSH | local mount (`1`) | `false` | absent | In-process `LocalNodeCommandHandler` + polling |
| Rust `device-agent-linux` (v2) | `2` | `true` | present | `OBSERVE_BINARY`, `VIDEO_CHUNK`/`PREVIEW_IMAGE`, `FAST_INPUT` |

When `binaryFrames` is `false` or omitted, `ws-gateway.ts` never sends `stream.*` commands or
`TSKB` binary frames to that node and resolves `console.subscribe` in `"polling"` mode.

## 4. `TSKB` v1 binary wire format

Defined canonically in `packages/contracts/src/device-control-binary.ts`. All multi-byte integers
are **big-endian (network byte order)**.

### 4.1 Fixed 24-byte header (`TSKB_HEADER_BYTES = 24`)

| Offset | Size | Type | Field | Description |
| :----- | :--- | :--- | :---- | :---------- |
| `0` | 4 | `u32 BE` | `magic` | ASCII `"TSKB"` (`0x54534b42`, `TSKB_MAGIC`). |
| `4` | 1 | `u8` | `version` | Wire format version (`1`, `TSKB_VERSION`). |
| `5` | 1 | `u8` | `kind` | Frame kind (`DeviceBinaryFrameKind`, `0x01..0x04`). |
| `6` | 2 | `u16 BE` | `flags` | High byte = `streamSlot` (`0..255`); low byte = kind-specific flags. |
| `8` | 4 | `u32 BE` | `seq` | Monotonic unsigned 32-bit sequence counter per stream/channel. |
| `12` | 8 | `u64 BE` | `timestampUs` | Capture or event timestamp in microseconds. |
| `20` | 4 | `u32 BE` | `metaLen` | Byte length of optional UTF-8 JSON metadata (`0..262144`). |
| `24` | `metaLen` | `[u8]` | `metaBytes` | Optional UTF-8 JSON metadata matching the frame kind schema. |
| `24 + metaLen` | rest | `[u8]` | `payload` | Raw binary payload (Annex-B NAL units, PNG/JPEG/WebP, or 16B input). |

**Validation bounds**:
- `TSKB_MAX_META_BYTES = 256 * 1024` (262,144 bytes).
- Decoders MUST reject any packet shorter than `24` bytes, with `magic !== 0x54534b42`, with
  `version !== 1`, with an unrecognized `kind`, with `metaLen > TSKB_MAX_META_BYTES`, or with
  `24 + metaLen > packet.byteLength`.

### 4.2 Frame kinds (`DeviceBinaryFrameKind`) and `flags` bit layout

`flags` packs `(streamSlot << 8) | lowFlags`, where `streamSlot` (`0..255`) provides O(1) array/map
routing on the gateway and browser without parsing JSON metadata on every packet.

| `kind` | Constant | Direction | `lowFlags` (bits `0..7`) | `metaBytes` schema | `payload` |
| :----- | :------- | :-------- | :----------------------- | :----------------- | :-------- |
| `0x01` | `VIDEO_CHUNK` | Node -> Host -> Console | bit `0`: `keyframe` (`1`=IDR, `0`=delta); bits `1..3`: `codec` (`0`=h264, `1`=hevc, `2`=jpeg) | `deviceVideoChunkMetaSchema` (required on keyframes / codec changes; optional `0` bytes on delta frames) | Annex-B H.264/HEVC access unit (SPS+PPS+IDR on keyframe) or JPEG bytes |
| `0x02` | `OBSERVE_BINARY` | Node -> Host | bits `0..2`: `mimeType` (`0`=image/png, `1`=image/jpeg, `2`=image/webp) | `deviceObserveBinaryMetaSchema` (required; correlates via `requestId`) | Raw encoded image bytes (may be empty if `frameUnavailableReason` is set) |
| `0x03` | `FAST_INPUT` | Console -> Host -> Node | bits `0..3`: `FastInputAction` (`0`=pointer_move, `1`=pointer_down, `2`=pointer_up, `3`=wheel, `4`=key_down, `5`=key_up) | Empty (`metaLen = 0`) | Fixed 16-byte `FastInputPayload` |
| `0x04` | `PREVIEW_IMAGE` | Node -> Host -> Console | bits `0..2`: `mimeType` (`0`=image/png, `1`=image/jpeg, `2`=image/webp) | `devicePreviewBinaryMetaSchema` | Raw JPEG/PNG/WebP preview frame bytes |

### 4.3 `FastInputPayload` layout (`FAST_INPUT_PAYLOAD_BYTES = 16`)

Used exclusively by `FAST_INPUT` (`0x03`) for low-latency interactive takeover pointer/keyboard
events (avoiding JSON serialization on high-rate mouse moves and wheel ticks):

| Offset | Size | Type | Field | Semantics |
| :----- | :--- | :--- | :---- | :-------- |
| `0` | 2 | `u16 BE` | `xTenths` | Normalized X coordinate in tenths (`0..10000` maps to `0.0..1000.0`). |
| `2` | 2 | `u16 BE` | `yTenths` | Normalized Y coordinate in tenths (`0..10000` maps to `0.0..1000.0`). |
| `4` | 2 | `u16 BE` | `code` | Pointer button index (`0`=left, `1`=middle, `2`=right) or Linux evdev/DOM keycode. |
| `6` | 2 | `u16 BE` | `modifiers` | Bitmask (`0x01`=Shift, `0x02`=Ctrl, `0x04`=Alt, `0x08`=Meta). |
| `8` | 4 | `i32 BE` | `deltaX` | Signed horizontal wheel/relative delta. |
| `12` | 4 | `i32 BE` | `deltaY` | Signed vertical wheel/relative delta. |

`encodeFastInputPayload` clamps `xTenths`/`yTenths` to `[0, 10000]`, `code`/`modifiers` to
`[0, 65535]`, and `deltaX`/`deltaY` to signed 32-bit integers. `decodeFastInputPayload` rejects
buffers whose length is not exactly `16` bytes or where `xTenths > 10000` or `yTenths > 10000`.

### 4.4 O(1) magic coexistence with legacy `encodeDeviceConsoleBinaryFrame`

Legacy console frames (`packages/contracts/src/device-control-preview.ts`) begin with a 4-byte
big-endian `headerLen` strictly bounded by `CONSOLE_HEADER_MAX_BYTES = 128 * 1024` (`0x00020000`).
Because `TSKB_MAGIC = 0x54534b42` (`1,414,744,898`) is strictly greater than `0x00020000`:

- `isTskbFrame(packet)` reads only the first 4 bytes (`view.getUint32(0, false) === 0x54534b42`):
  - Returns `false` for every valid legacy console frame in O(1) time.
  - Returns `true` for every `TSKB` v1 frame in O(1) time.
- `decodeDeviceConsoleBinaryFrame(tskbPacket)` reads `headerLen = 0x54534b42 > 131072` and returns
  `null` immediately without allocating or parsing JSON.

This guarantees both frame formats can safely share `/ws/plugins/device-control/console` during
rollout and mixed-target sessions.

## 5. Stream lifecycle state machine

Video and JPEG streaming is strictly **on-demand**: when zero WebUI console subscribers are attached
to a target, the edge agent performs **zero video encoding** and consumes zero GPU/CPU encoder
cycles.

### 5.1 State transitions

```text
  [IDLE]
    |  first console.subscribe (target supports "video.stream" and preferStream != "polling")
    |  gateway allocates streamSlot (0..255) + streamId, sends host.command("stream.start")
    v
  [STARTING] --(timeout / node error)--> [FALLBACK_POLLING] (console.stream { active: false, mode: "polling" })
    |  first VIDEO_CHUNK (keyframe=1) or PREVIEW_IMAGE received
    v
  [STREAMING] <--(console.request_keyframe / late joiner)--> send host.command("stream.keyframe")
    |  last console subscriber unsubscribes or disconnects (refcount reaches 0)
    |  gateway sends host.command("stream.stop"), releases streamSlot
    v
  [IDLE]
```

### 5.2 Subscriber refcounting, backpressure, and keyframe recovery

- **Refcounting**: `DeviceFrameHub` maintains a per-target `ActiveStreamState` (`streamId`,
  `streamSlot`, `codec`, `fps`, `maxWidth`, `subscribers: Set<ConsoleSocket>`).
  - First subscriber (`0 -> 1`): allocates an unused `streamSlot` (`0..255`), sends `stream.start`,
    and notifies the client with `console.stream` (`active: true`, `mode: "webcodecs"` or
    `"jpeg-stream"`, `streamId`, `streamSlot`, `codec`, `fps`).
  - Additional subscriber (`N -> N + 1`): reuses the active stream, sends `console.stream`, and
    immediately issues `stream.keyframe` (or replays the cached latest IDR chunk + metadata) so the
    new WebCodecs `VideoDecoder` can start decoding within one RTT without waiting for the periodic
    GOP boundary.
  - Last subscriber leaves (`1 -> 0`): starts a short grace timer (e.g. `1_500 ms` to absorb page
    refreshes) and then sends `stream.stop` and frees `streamSlot`.
- **Backpressure**:
  - Gateway-to-console fanout tracks per-socket buffered bytes. If a slow browser socket exceeds a
    high-water mark (e.g. `2 MB`), the gateway drops non-keyframe (`keyframe === 0`) `VIDEO_CHUNK`
    packets for that subscriber and marks `awaitingKeyframe = true`.
  - Once buffered bytes drain below the low-water mark, the gateway sends `stream.keyframe` and
    resumes forwarding starting at the next `keyframe === 1` chunk.
- **Keyframe recovery**:
  - If WebCodecs reports a decode error or sequence gap (`seq !== lastSeq + 1`), the client sends
    `{ type: "console.request_keyframe" }`, which the gateway rate-limits (at most once per 500 ms
    per stream) and forwards as `host.command("stream.keyframe")`.

## 6. Rust Linux Native Agent (`tools/device-agent-linux`) subsystems

`tools/device-agent-linux` is a single static-friendly Rust binary (`tokio` async runtime) targeting
Linux x86_64 and aarch64 desktops, laptops, and headless workstations.

1. **Wayland Capture (`ashpd` + PipeWire ScreenCast)**:
   - Uses an XDG Desktop Portal `ScreenCast` session (`ashpd`). The unified
     `RemoteDesktop + ScreenCast` path always uses `PersistMode::DoNot`, because XDG Desktop Portal
     1.22+ rejects persistence on `RemoteDesktop` sessions and otherwise fails `select_sources`.
     The standalone ScreenCast-only path keeps `PersistMode::ExplicitlyRevoked` and persists the
     opaque `restore_token` in `$XDG_DATA_HOME/tsukaima-agent/portal-token.json` (`0o600`
     permissions) so subsequent restarts restore the PipeWire node silently.
   - Consumes `DMA-BUF` / `MemFd` buffers directly from PipeWire into a latest-frame ring buffer.
2. **X11 Fallback (MIT-SHM)**:
   - When `WAYLAND_DISPLAY` is absent or the portal is unavailable (e.g. Xorg/i3/XFCE/Xvfb), opens a
     persistent `x11rb` connection using `MIT-SHM` (`shm_get_image`) into a reusable shared-memory
     segment, achieving sub-5 ms capture with zero process spawning.
3. **On-Demand Video Encoding (VA-API / NVENC / x264 Annex-B)**:
   - Encoder pipeline starts strictly on `stream.start` and tears down on `stream.stop`.
   - Probes hardware encoders in order: VA-API (`h264_vaapi` / `hevc_vaapi`) -> NVENC
     (`h264_nvenc` / `hevc_nvenc`) -> software `libx264` (`ultrafast`, `zerolatency` tune) ->
     TurboJPEG (`PREVIEW_IMAGE` fallback).
   - Emits Annex-B byte streams (`0x00 0x00 0x00 0x01` start codes) with inline SPS/PPS prepended
     before every IDR keyframe (`keyframe = 1`), and honors `stream.keyframe` on the very next
     captured frame.
   - Single-shot `observe` requests grab the latest compositor buffer without starting a video
     encoder, encode PNG/JPEG in-process, and transmit `OBSERVE_BINARY` (`0x02`) directly over the
     binary WebSocket.
4. **Persistent Input Injection (`reis` / `libei` + `/dev/uinput`)**:
   - On Wayland compositors supporting XDG `RemoteDesktop` Portal + EIS (KDE Plasma 6, GNOME
     Mutter, wlroots/gamescope), connects via `reis` (`libei`) and keeps the emulated pointer and
     keyboard devices open for the lifetime of the agent.
   - Falls back to a persistent `/dev/uinput` virtual pointer/keyboard device (or XTest on X11) when
     EIS is unavailable.
   - Handles both discrete `act` micro-macros and `FAST_INPUT` (`0x03`) binary packets with <5 ms
     dispatch latency.
5. **Physical Human-Intervention Detection**:
   - Monitors physical input devices (`/dev/input/event*` excluding the agent's own virtual uinput
     device, or compositor idle/pointer deltas) to detect real human mouse motion or key presses.
   - Immediately aborts in-flight `act` macros, suspends `action_policy`/`autopilot` loops, and
     emits `human.intervened` with the configured `yieldCooldownMs`.
6. **Persistent `zbus` AT-SPI2 Accessibility Cache**:
   - Maintains a persistent D-Bus connection (`zbus`) to `org.a11y.Bus`, subscribing to focus and
     window-activation signals and caching the active window's pruned interactive `#ref` tree in
     memory so `device_a11y` and `device_observe({ includeUiTree: true })` answer in milliseconds
     without spawning Python interpreters.
7. **Local EdgeWatcher Engine & Guarded Shell**:
   - Evaluates `text_match`, `ui_selector`, `frame_delta`, and `roi_luma` watchers locally against
     the live PipeWire/SHM buffer and AT-SPI2 cache without network round-trips.
   - Implements `exec` (`deviceExecRequestSchema`) locally only when `--allow-shell` is explicitly
     enabled on the agent CLI and `allowRemoteShell` is enabled on the host plugin.

## 7. WebUI WebCodecs player, SoM overlay layering, and fallback

The WebUI takeover modal (`plugins/device-control/src/ui-takeover-modal.tsx` and
`ui-takeover-session.tsx`) upgrades to a three-tier rendering pipeline while preserving the exact
vector overlay contract:

1. **Tier 1 — WebCodecs `VideoDecoder` (`mode: "webcodecs"`)**:
   - Selected when `window.isSecureContext && typeof VideoDecoder !== "undefined"`, target advertises
     `"video.stream"`, and `preferStream` is `"auto"`, `"h264"`, or `"hevc"`.
   - On `VIDEO_CHUNK` with `keyframe === true`, reads `deviceVideoChunkMetaSchema` from `metaBytes`
     (`codecString`, `width`, `height`), configures (or reconfigures on resolution change)
     `VideoDecoder` (`optimizeForLatency: true`, Annex-B description-less mode), decodes into a
     `VideoFrame`, draws immediately onto a `<canvas>` (`2d` or `bitmaprenderer` context), and calls
     `frame.close()` immediately to prevent GPU memory leaks.
2. **Tier 2 — Binary JPEG Stream (`mode: "jpeg-stream"`)**:
   - Automatically selected on non-HTTPS LAN origins where `VideoDecoder` is unavailable (not a
     secure context), or when the user selects `preferStream: "jpeg"`, or when the node only
     advertises `"jpeg"` in `videoCodecs`.
   - Decodes `PREVIEW_IMAGE` (`0x04`) payloads via `createImageBitmap(new Blob([payload], { type }))`
     and renders onto the same `<canvas>`.
3. **Tier 3 — Legacy Polling (`mode: "polling"`)**:
   - Used for Protocol v1 nodes (`tools/device-node`, Host ADB, Host SSH) or `preferStream: "polling"`.
   - Continues using `decodeDeviceConsoleBinaryFrame` seamlessly alongside `isTskbFrame`.
4. **Vector SoM Overlay Layering (`ui-som-overlay.tsx`)**:
   - `DeviceSomVectorOverlay` remains positioned `absolute inset-0 size-full` directly above the
     `<canvas>` inside the aspect-locked viewport container.
   - Accessibility trees arrive out-of-band on `console.tree` JSON messages at low frequency (0.5–2 Hz
     or on focus change), completely decoupled from the 30–60 FPS video canvas so SVG `#ref` badges
     never stall video decoding.
5. **Fast Input Path**:
   - When Interactive Takeover is active on a Protocol v2 target, pointer moves (coalesced via
     `requestAnimationFrame`), pointer down/up, wheel events, and key down/up are encoded with
     `encodeFastInputPayload` + `encodeTskbFrame(FAST_INPUT)` and sent directly as binary WS frames
     after the takeover lease is confirmed.

## 8. Security boundaries

- **Scoped Machine Tokens (`auth_machine_tokens`)**: `tools/device-agent-linux` authenticates to
  `/ws/plugins/device-control/node` exclusively via a revocable Better Auth machine token scoped to
  `ingress:device-control` (`tsk_m_*`). Tokens are passed via `Authorization: Bearer` header, never
  logged, and never stored in Git or world-readable files.
- **Dual-Gate Remote Shell (`allowRemoteShell`)**: `exec` commands require both host-side plugin
  config `allowRemoteShell: true` + admin caller authorization AND agent-side opt-in flag
  (`--allow-shell`). Both sides record audit entries for every execution.
- **Policy Fences & Human-First Yield (`policy-fence.ts`)**:
  - `FAST_INPUT` packets from the admin WebUI console require an active admin session AND an active
    takeover lease (`takeoverActive === true`), and still pass `evaluateTargetAppFence` against
    `blockedAppPatterns` (password managers, banking, polkit/sudo) before forwarding to the node.
  - Physical human input detected by the Rust agent immediately revokes AI execution regardless of
    network connectivity and notifies the gateway via `human.intervened`.
- **Portal Consent Persistence**: Only the standalone ScreenCast path stores `restore_token`
  user-privately (`0o600`), revocable at any time through desktop OS privacy settings (GNOME
  Settings / KDE System Settings) or by deleting the state file. The unified
  `RemoteDesktop + ScreenCast` path uses `PersistMode::DoNot` and never persists a token.

## 9. Split PR delivery plan, acceptance criteria, and test matrix

### 9.1 Phased PR plan

- **PR 1 (this spec + binary transport contracts)**:
  - `docs/specs/linux-native-agent-and-binary-transport.md` & `docs/specs/README.md`.
  - `packages/contracts/src/device-control-binary.ts` (`TSKB` v1 codec, flag bit helpers,
    `FastInputPayload`, Zod schemas), minimal updates to `device-control.ts`,
    `device-control-protocol.ts`, `device-control-preview.ts`, `index.ts`, and unit tests.
- **PR 2 (Host Gateway & FrameHub binary transport + stream lifecycle)**:
  - `plugins/device-control/src/ws-gateway.ts`: Protocol v2 handshake negotiation, `OBSERVE_BINARY`
    correlation, `VIDEO_CHUNK`/`PREVIEW_IMAGE` routing, `FAST_INPUT` forwarding with policy fence.
  - `plugins/device-control/src/frame-hub.ts` & `live-console-ingress.ts`: stream slot allocation,
    subscriber refcounting, backpressure keyframe gating, `console.stream` &
    `console.request_keyframe` handling.
- **PR 3 (WebUI WebCodecs `<canvas>` player & fast-input takeover)**:
  - `plugins/device-control/src/ui-takeover-session.tsx` & `ui-takeover-modal.tsx`: `VideoDecoder`
    H.264/HEVC player, non-HTTPS `PREVIEW_IMAGE` fallback, `FAST_INPUT` binary pointer/key dispatch,
    stream codec/FPS selector, and `DeviceSomVectorOverlay` layering.
- **PR 4 (Rust Linux Native Agent `tools/device-agent-linux`)**:
  - Cargo workspace crate with PipeWire (`ashpd`) + X11 MIT-SHM capture, VA-API/NVENC/x264/JPEG
    encoder pipeline, `reis` (`libei`) + `/dev/uinput` input driver, `evdev` human-yield monitor,
    persistent `zbus` AT-SPI2 cache, local EdgeWatcher, and systemd user unit packaging.

### 9.2 Acceptance criteria and test matrix

| Area | Acceptance criterion | Verification test |
| :---- | :------------------- | :---------------- |
| Wire codec (PR 1) | `TSKB` v1 roundtrips all 4 kinds with/without `metaBytes`, rejects truncated/bad-magic/oversized packets, and clamps `FastInputPayload`. | `bun test packages/contracts/src/device-control-binary.test.ts` |
| Legacy coexistence (PR 1) | `isTskbFrame` returns `false` on `encodeDeviceConsoleBinaryFrame`; `decodeDeviceConsoleBinaryFrame` returns `null` on `TSKB` packets. | `bun test packages/contracts/src/device-control-binary.test.ts` |
| Protocol v2 schemas (PR 1) | `node.hello`, `host.welcome`, `stream.*`, `video.stream`, `console.subscribe` (60 FPS), `console.stream`, and `console.request_keyframe` validate cleanly under `exactOptionalPropertyTypes`. | `bun test packages/contracts/src/device-control*.test.ts` + `bun run typecheck` |
| Gateway & Stream lifecycle (PR 2) | Refcount `0 -> 1` starts stream, `1 -> 2` requests keyframe without duplicating encoder, `1 -> 0` stops stream; v1 nodes remain in `"polling"` mode. | `plugins/device-control` integration tests with mock v1 + v2 WS nodes |
| WebUI player (PR 3) | WebCodecs decodes Annex-B H.264 onto `<canvas>` beneath `DeviceSomVectorOverlay`; non-secure contexts auto-degrade to `"jpeg-stream"`. | WebUI unit tests + Playwright E2E takeover console suite |
| Rust agent (PR 4) | Compiles on Linux x86_64/aarch64, passes unit tests for TSKB wire parity with TypeScript, AT-SPI2 normalization, and mock capture/input loop. | `cargo test` + cross-language TSKB golden-vector test |
| Repo budgets & hygiene (All PRs) | All files stay within `tools/ops/file-budget.ts` limits; zero secrets or real hostnames committed. | `bun run check:budget` + `bun run check:secrets` |
