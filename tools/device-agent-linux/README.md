# Tsukaima Native Linux Device Agent (`tsukaima-device-agent`)

High-performance native Rust device-control agent for Linux desktops implementing the **Tsukaima `TSKB` v1 binary wire protocol** (protocol v2) alongside the JSON WebSocket control plane.

## Key Capabilities

- **Zero-Base64 Binary Observation (`TSKB 0x02 OBSERVE_BINARY`)**: Sends raw PNG/JPEG frame bytes directly over WebSocket binary frames with a 24-byte Big-Endian header + JSON metadata block.
- **Low-Latency Video Streaming (`TSKB 0x01 VIDEO_CHUNK` / `0x04 PREVIEW_IMAGE`)**:
  - Automatic FFmpeg hardware encoder probe (`h264_vaapi` / `h264_nvenc` / `libx264`, `hevc_vaapi` / `hevc_nvenc` / `libx265`) with `bf=0`, `repeat-headers`, Annex-B NALU splitting, inline SPS/PPS on IDR keyframes, and dynamic H.264 SPS RFC 6381 `avc1.XXYYZZ` codec string parsing.
  - Delta frames carry `meta_len = 0` (24-byte wire overhead only).
  - Zero-dependency `image`-crate JPEG fallback for `codec: "jpeg"`.
- **Sub-Millisecond Fast Input (`TSKB 0x03 FAST_INPUT`)**: Decodes 16-byte Big-Endian pointer/wheel/key packets and injects directly into the persistent input backend.
- **Edge Watcher Engine**: Local evaluation of `frame_delta`, `roi_luma`, `text_match`, and `ui_selector` watchers.
- **Feature-Gated Native Backends**: Compiles out-of-the-box on any Linux CI/sandbox without C system headers, and enables native Wayland Portal/PipeWire/libei, X11 MIT-SHM/XTest, `/dev/uinput`, and AT-SPI2 via Cargo features.

---

## Build Flags & Feature Matrix

Default build (works anywhere without `libpipewire-dev` or `libclang-dev`; includes FFmpeg H.264/HEVC encoder, JPEG fallback, mock backend, watcher engine, and shell executor):

```bash
cargo build --release --manifest-path tools/device-agent-linux/Cargo.toml
```

Native Linux desktop feature flags:

| Feature Flag | Alias | System Dependencies | Capabilities |
| :--- | :--- | :--- | :--- |
| `--features native-wayland` | `wayland-portal` | `libpipewire-0.3-dev`, `libclang-dev` | XDG ScreenCast + RemoteDesktop Portal (`ashpd`), PipeWire capture, `reis` (libei) persistent input |
| `--features native-x11` | `x11` | None (pure Rust `x11rb`) | MIT-SHM / GetImage capture, XTest input, `_NET_ACTIVE_WINDOW` |
| `--features native-uinput` | `uinput` | `/dev/uinput` permissions (`input` group) | Persistent `evdev` VirtualDevice + physical human-input monitor |
| `--features native-atspi` | `atspi` | D-Bus session bus (`zbus`) | Persistent AT-SPI2 accessibility tree cache |
| `--features full` | — | All of the above | Enables all native Wayland, X11, uinput, and AT-SPI2 backends |

Example full desktop release build:

```bash
cargo build --release --features full --manifest-path tools/device-agent-linux/Cargo.toml
```

---

## CLI Flags & Environment Variables

| Flag | Env Var | Default | Description |
| :--- | :--- | :--- | :--- |
| `--gateway-url <URL>` | `TSUKAIMA_GATEWAY_URL` | *(required)* | Tsukaima gateway WebSocket URL |
| `--auth-token <TOKEN>` | `TSUKAIMA_AUTH_TOKEN` | — | Bearer token sent in `Authorization: Bearer <token>` |
| `--allow-query-token-fallback` | `TSUKAIMA_ALLOW_QUERY_TOKEN_FALLBACK` | `false` | Also append `?access_token=<token>` for proxies that strip `Authorization` |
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

When running with `--backend wayland` (`--features native-wayland`), the agent requests `PersistMode::ExplicitlyRevoked` from `org.freedesktop.portal.ScreenCast` and persists the returned `restore_token` atomically (mode `0600`) to:

```text
~/.local/share/tsukaima-agent/portal-token.json
```

(or `$XDG_DATA_HOME/tsukaima-agent/portal-token.json` when `XDG_DATA_HOME` is set). On subsequent restarts, the stored `restore_token` is supplied to `select_sources` so GNOME Shell, KDE Plasma, and wlroots portals re-authorize the screen share silently without prompting again. Delete the file to force a fresh display-picker prompt.

---

## Systemd User Service Unit

Save as `~/.config/systemd/user/tsukaima-device-agent.service`:

```ini
[Unit]
Description=Tsukaima Native Linux Device Agent
After=graphical-session.target network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=%h/.local/bin/tsukaima-device-agent \
  --gateway-url wss://gateway.example.com/api/device-control/ws \
  --node-id linux-workstation \
  --backend auto
EnvironmentFile=-%h/.config/tsukaima-agent/env
Restart=on-failure
RestartSec=3

[Install]
WantedBy=graphical-session.target
```

Put `TSUKAIMA_AUTH_TOKEN=...` in `~/.config/tsukaima-agent/env` (`chmod 600`), then enable:

```bash
systemctl --user daemon-reload
systemctl --user enable --now tsukaima-device-agent.service
```
