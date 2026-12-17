# Tsukaima Native Linux Device Agent (`tsukaima-device-agent`)

High-performance native Rust device-control agent for Linux desktops implementing the **Tsukaima `TSKB` v1 binary wire protocol** (protocol v2) alongside the JSON WebSocket control plane.

## Key Capabilities

- **Zero-C-Dependency Default Release Build**: Pure-Rust Linux desktop backends (`ashpd`, `x11rb`, `evdev`, `zbus`) are enabled **by default**, so `cargo build --release` works on any Linux desktop out of the box with **zero C system development headers**.
- **Unified Wayland Portal & X11 Auto-Detection (`--backend auto`)**:
  - **Wayland (`$WAYLAND_DISPLAY`)**: Unified `org.freedesktop.portal.RemoteDesktop` + `ScreenCast` session (single OS consent dialog; XDG Desktop Portal forbids persisting `RemoteDesktop` sessions, so it uses `PersistMode::DoNot`), PipeWire capture via `gst-launch-1.0 pipewiresrc` (with optional `pipewire-native` C acceleration and adaptive `grim` wlroots fallback for Hyprland/Sway), RemoteDesktop D-Bus input (`NotifyPointer*` / `NotifyKeyboard*` for KDE Plasma 6 & GNOME Wayland, with optional `wayland-eis` `reis` acceleration), and Hyprland/Sway compositor IPC active-window detection.
  - **X11 (`$DISPLAY`)**: Adaptive background `get_image` capture pump (2 FPS idle, 30–60 FPS while streaming), `_NET_ACTIVE_WINDOW` / `_NET_WM_NAME` / `WM_CLASS` / `_NET_WM_PID` metadata, persistent XTest input with keyboard mapping, and `query_pointer` drift detection for `human.intervened`.
  - **`/dev/uinput` (`evdev`)**: Persistent `VirtualDevice` (`FAST_INPUT`, ASCII `type_text`, `hotkey`, `release_all_keys`) plus background physical `/dev/input/event*` monitor for `human.intervened`.
  - **AT-SPI2 (`zbus`)**: Bounded `org.a11y.Bus` traversal normalized to `[0..1000]` with `#ref` labels and graceful degradation if desktop accessibility is disabled.
- **Zero-Base64 Binary Observation (`TSKB 0x02 OBSERVE_BINARY`)**: Sends raw PNG/JPEG frame bytes directly over WebSocket binary frames with a 24-byte Big-Endian header + JSON metadata block.
- **Low-Latency Video Streaming (`TSKB 0x01 VIDEO_CHUNK` / `0x04 PREVIEW_IMAGE`)**:
  - Advertises `"video.stream"` capability in `node.hello` for automatic WebCodecs negotiation.
  - Automatic FFmpeg hardware encoder probe (`h264_vaapi` / `h264_nvenc` / `libx264`, `hevc_vaapi` / `hevc_nvenc` / `libx265`) with `bf=0`, `repeat-headers`, Annex-B NALU splitting, inline SPS/PPS on IDR keyframes, and dynamic H.264 SPS RFC 6381 `avc1.XXYYZZ` codec string parsing.
  - Delta frames carry `meta_len = 0` (24-byte wire overhead only).
  - Zero-dependency `image`-crate JPEG fallback for `codec: "jpeg"`.
- **Sub-Millisecond Fast Input (`TSKB 0x03 FAST_INPUT`) & Safe Emergency Stop**: Decodes 16-byte Big-Endian pointer/wheel/key packets, tracks held keys, and calls `release_all_keys()` on `emergency_stop`.
- **Edge Watcher Engine**: Local evaluation of `frame_delta`, `roi_luma`, `text_match`, and `ui_selector` watchers.

---

## Build Flags & Feature Matrix

Default release build (**zero C dev headers required**; includes pure-Rust Wayland Portal, X11, `/dev/uinput`, AT-SPI2, FFmpeg H.264/HEVC encoder, JPEG fallback, watcher engine, and shell executor):

```bash
cargo build --release --manifest-path tools/device-agent-linux/Cargo.toml
```

Feature matrix:

| Feature Flag | Enabled by Default | System Dev Headers | Capabilities |
| :--- | :---: | :--- | :--- |
| `wayland-portal` (`native-wayland`) | **Yes** | None (pure Rust `ashpd`) | Unified XDG RemoteDesktop + ScreenCast Portal, GStreamer `pipewiresrc` / `grim` pump, D-Bus RemoteDesktop input |
| `x11` (`native-x11`) | **Yes** | None (pure Rust `x11rb`) | Adaptive X11 capture pump, XTest input, pointer-drift `human.intervened`, `_NET_ACTIVE_WINDOW` / `WM_CLASS` / `_NET_WM_PID` |
| `uinput` (`native-uinput`) | **Yes** | None (pure Rust `evdev`) | Persistent `/dev/uinput` VirtualDevice + physical `/dev/input/event*` human-input monitor |
| `atspi` (`native-atspi`) | **Yes** | None (pure Rust `zbus`) | AT-SPI2 accessibility bus traversal & UI actions |
| `pipewire-native` | No | `libpipewire-0.3-dev`, `libclang-dev` | Native `pipewire` C stream callback pushing BGRA frames without GStreamer |
| `wayland-eis` | No | `libei` / `reis` | Native libei (`reis`) EIS socket acceleration for Wayland RemoteDesktop |
| `full` | No | All optional C headers | Enables `pipewire-native` + `wayland-eis` on top of default pure-Rust backends |

Example build with optional native C acceleration:

```bash
cargo build --release --features full --manifest-path tools/device-agent-linux/Cargo.toml
```

---

## Video encoding (GPU acceleration)

H.264/HEVC streams are encoded by an `ffmpeg` subprocess. At first use the agent runs a tiny real test encode for each candidate and picks the first one that works, in this order:

1. **VA-API** (AMD via Mesa, Intel via `intel-media-driver`): every `/dev/dri/renderD*` node is tried, because hybrid machines often have the usable GPU on a node other than `renderD128`. Colour conversion (RGBA→NV12) and downscaling run on the GPU (`hwupload,scale_vaapi`); drivers that cannot take RGB surfaces fall back to CPU conversion automatically.
2. **NVENC** (NVIDIA proprietary driver with `/dev/nvidia0`).
3. **libx264 / libx265** (CPU).

The choice is logged at `info` level and shown by `tsukaima-device-agent doctor`. Override it with `TSUKAIMA_DEVICE_AGENT_ENCODER=auto|vaapi|nvenc|software`; forcing `vaapi` or `nvenc` fails the stream instead of silently using the CPU when that encoder is unusable.

When the WebUI asks for a smaller stream (`maxWidth`/`maxHeight`), the capture is scaled by ffmpeg while keeping the aspect ratio; it never upscales.

---

## Subcommands (`doctor`, `install-service`, `uninstall-service`)

### Environment Diagnostics (`doctor`)

Inspect Wayland/X11 session variables, XDG Desktop Portal D-Bus, GStreamer `pipewiresrc` / `grim`, the FFmpeg encoder that will actually be used (`h264_vaapi` / `h264_nvenc` / `libx264`), `/dev/uinput` write permissions, and AT-SPI2 availability:

```bash
tsukaima-device-agent doctor
```

### Systemd User Service (`install-service` / `uninstall-service`)

Install a systemd user unit at `~/.config/systemd/user/tsukaima-device-agent.service` (storing `TSUKAIMA_AUTH_TOKEN` in `~/.config/tsukaima-agent/env` with `0600` permissions):

```bash
tsukaima-device-agent install-service \
  --gateway-url wss://gateway.example.com/api/device-control/ws \
  --auth-token "$TSUKAIMA_AUTH_TOKEN" \
  --node-id linux-workstation

systemctl --user daemon-reload
systemctl --user enable --now tsukaima-device-agent.service
```

Remove the unit cleanly:

```bash
tsukaima-device-agent uninstall-service
```

---

## CLI Flags & Environment Variables

| Flag | Env Var | Default | Description |
| :--- | :--- | :--- | :--- |
| `--gateway-url <URL>` | `TSUKAIMA_GATEWAY_URL` | *(required to run agent)* | Tsukaima gateway WebSocket URL |
| `--auth-token <TOKEN>` | `TSUKAIMA_AUTH_TOKEN` | — | Bearer token sent in `Authorization: Bearer <token>` |
| `--allow-query-token-fallback` | `TSUKAIMA_ALLOW_QUERY_TOKEN_FALLBACK` | `false` | Also append `?access_token=<token>` for proxies that strip `Authorization` |
| `--insecure-skip-tls-verify` | `TSUKAIMA_INSECURE_SKIP_TLS_VERIFY` | `false` | Skip certificate verification for `wss://` gateways with self-signed certificates (still encrypted, server not authenticated) |
| `--node-id <ID>` | `TSUKAIMA_NODE_ID` | `linux-desktop` | Stable node identifier |
| `--node-name <NAME>` | `TSUKAIMA_NODE_NAME` | `<node-id>` | Display name reported in `node.hello` |
| `--target-id <ID>` | `TSUKAIMA_TARGET_ID` | `linux:display:0` | Target ID advertised to the gateway |
| `--backend <MODE>` | `TSUKAIMA_BACKEND` | `auto` | `auto`, `mock`, `wayland`, `x11`, or `uinput` |
| `--allow-shell-exec` | `TSUKAIMA_ALLOW_SHELL_EXEC` | `false` | Allow `exec` host shell commands (output clipped to 32,000 chars) |
| `--scale-factor <FLOAT>` | `TSUKAIMA_SCALE_FACTOR` | `1.0` | Fractional display scale factor for coordinate mapping |
| `--reconnect-delay-ms <MS>` | `TSUKAIMA_RECONNECT_DELAY_MS` | `3000` | Reconnect backoff in ms (`0` disables reconnect) |
| `--log-level <FILTER>` | `TSUKAIMA_LOG_LEVEL` | `info` | `tracing_subscriber` filter directive |

---

## Wayland Portal `restore_token` Behavior

When running on Wayland (`--backend auto` or `--backend wayland`), the agent opens a single unified `RemoteDesktop` + `ScreenCast` session with `PersistMode::DoNot`. XDG Desktop Portal rejects persistence (`PersistMode::ExplicitlyRevoked` / `restore_token`) for `RemoteDesktop` sessions, which previously caused `Screencast::select_sources` to fail and forced an X11/XWayland fallback.

The standalone ScreenCast-only path (`--backend uinput` when capture uses ScreenCast without input) still persists its opaque `restore_token` atomically (mode `0600`) to:

```text
~/.local/share/tsukaima-agent/portal-token.json
```

(or `$XDG_DATA_HOME/tsukaima-agent/portal-token.json` when `XDG_DATA_HOME` is set). On subsequent restarts, the stored `restore_token` is supplied to `select_sources` so GNOME Shell, KDE Plasma 6, and wlroots portals re-authorize ScreenCast silently without prompting again. Delete the file to force a fresh consent prompt.
