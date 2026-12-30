//! Unified XDG Desktop Portal RemoteDesktop + ScreenCast capture backend
//! (pure Rust `ashpd` enabled by default; optional `pipewire-native` C acceleration,
//! zero-C-dep `gst-launch-1.0 pipewiresrc` pump, and adaptive `grim` wlroots fallback).

use crate::a11y::active_window::detect_active_app;
use crate::capture::ring_buffer::{FrameRingBuffer, PixelFormat, RawFrame};
use crate::capture::CaptureBackend;
use crate::protocol::control::{now_ms, now_us, ActiveApp, Resolution};
use crate::storage::portal_token::PortalTokenStore;
use anyhow::{anyhow, Context, Result};
use bytes::Bytes;
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[cfg(feature = "wayland-portal")]
pub struct UnifiedRemoteDesktopHandle {
    pub remote_desktop: ashpd::desktop::remote_desktop::RemoteDesktop,
    pub session: ashpd::desktop::Session<ashpd::desktop::remote_desktop::RemoteDesktop>,
    pub stream_node_id: u32,
    pub resolution: Resolution,
}

#[cfg(feature = "wayland-portal")]
pub struct WaylandPortalCapture {
    ring: Arc<FrameRingBuffer>,
    resolution: Resolution,
    target_fps: Arc<AtomicU32>,
    stop_flag: Arc<AtomicBool>,
    backend_label: &'static str,
    _token_store: Option<PortalTokenStore>,
    /// Keeps the ScreenCast-only session alive when `connect()` is used without RemoteDesktop input.
    _screencast_session:
        Option<ashpd::desktop::Session<ashpd::desktop::screencast::Screencast>>,
}

#[cfg(feature = "wayland-portal")]
impl WaylandPortalCapture {
    /// Initializes a unified XDG `RemoteDesktop` + `ScreenCast` portal session
    /// (single OS consent dialog). XDG Desktop Portal forbids persistence on
    /// RemoteDesktop sessions, so this path always uses `PersistMode::DoNot`
    /// and does not read or write a `restore_token`.
    /// opens the PipeWire remote FD, starts the background frame pump, and returns
    /// both `WaylandPortalCapture` and a `UnifiedRemoteDesktopHandle` for `WaylandPortalInput`.
    pub async fn connect_unified(
        token_store: PortalTokenStore,
    ) -> Result<(Self, UnifiedRemoteDesktopHandle)> {
        use ashpd::desktop::remote_desktop::{
            DeviceType, RemoteDesktop, SelectDevicesOptions, StartOptions,
        };
        use ashpd::desktop::screencast::{
            CursorMode, OpenPipeWireRemoteOptions, Screencast, SelectSourcesOptions, SourceType,
        };
        use ashpd::desktop::{CreateSessionOptions, PersistMode};

        let rd = RemoteDesktop::new().await.context("failed to connect to RemoteDesktop portal")?;
        let sc = Screencast::new().await.context("failed to connect to ScreenCast portal")?;
        let session = rd
            .create_session(CreateSessionOptions::default())
            .await
            .context("failed to create RemoteDesktop session")?;

        rd.select_devices(
            &session,
            SelectDevicesOptions::default()
                .set_devices(DeviceType::KEYBOARD | DeviceType::POINTER)
                .set_persist_mode(PersistMode::DoNot),
        )
        .await
        .context("RemoteDesktop::select_devices failed")?;

        sc.select_sources(
            &session,
            SelectSourcesOptions::default()
                .set_cursor_mode(CursorMode::EMBEDDED)
                .set_sources(SourceType::MONITOR)
                .set_multiple(false)
                .set_persist_mode(PersistMode::DoNot),
        )
        .await
        .context("Screencast::select_sources failed")?;

        let response = rd
            .start(&session, None, StartOptions::default())
            .await
            .context("RemoteDesktop::start failed")?
            .response()
            .context("RemoteDesktop::start response failed")?;

        let stream = response
            .streams()
            .first()
            .ok_or_else(|| anyhow!("XDG Portal returned no ScreenCast streams"))?;
        let node_id = stream.pipe_wire_node_id();
        let (width, height) = stream
            .size()
            .map(|(w, h)| (w.max(1) as u32, h.max(1) as u32))
            .unwrap_or((1920, 1080));
        let resolution = Resolution { width, height };

        let pw_fd = sc
            .open_pipe_wire_remote(&session, OpenPipeWireRemoteOptions::default())
            .await
            .context("Screencast::open_pipe_wire_remote failed")?;

        let ring = Arc::new(FrameRingBuffer::new());
        let target_fps = Arc::new(AtomicU32::new(30));
        let stop_flag = Arc::new(AtomicBool::new(false));

        let backend_label = start_pipewire_frame_pump(
            pw_fd,
            node_id,
            resolution,
            Arc::clone(&ring),
            Arc::clone(&target_fps),
            Arc::clone(&stop_flag),
        )?;

        let capture = Self {
            ring,
            resolution,
            target_fps,
            stop_flag,
            backend_label,
            _token_store: Some(token_store),
            _screencast_session: None,
        };

        let rd_handle = UnifiedRemoteDesktopHandle {
            remote_desktop: rd,
            session,
            stream_node_id: node_id,
            resolution,
        };

        Ok((capture, rd_handle))
    }

    /// Initializes a ScreenCast-only XDG Portal session (useful when input is handled by uinput).
    pub async fn connect(token_store: PortalTokenStore) -> Result<Self> {
        use crate::storage::portal_token::StoredPortalToken;
        use ashpd::desktop::screencast::{
            CursorMode, OpenPipeWireRemoteOptions, Screencast, SelectSourcesOptions, SourceType,
            StartCastOptions,
        };
        use ashpd::desktop::{CreateSessionOptions, PersistMode};

        let saved_token = token_store
            .load()
            .ok()
            .flatten()
            .map(|t| t.restore_token);

        let proxy = Screencast::new().await?;
        let session = proxy.create_session(CreateSessionOptions::default()).await?;
        proxy
            .select_sources(
                &session,
                SelectSourcesOptions::default()
                    .set_cursor_mode(CursorMode::EMBEDDED)
                    .set_sources(SourceType::MONITOR)
                    .set_multiple(false)
                    .set_restore_token(saved_token.as_deref())
                    .set_persist_mode(PersistMode::ExplicitlyRevoked),
            )
            .await?;

        let response = proxy
            .start(&session, None, StartCastOptions::default())
            .await?
            .response()?;
        if let Some(new_token) = response.restore_token() {
            let _ = token_store.save(&StoredPortalToken {
                restore_token: new_token.to_string(),
                saved_at_ms: now_ms(),
                compositor: std::env::var("XDG_CURRENT_DESKTOP").ok(),
            });
        }

        let stream = response
            .streams()
            .first()
            .ok_or_else(|| anyhow!("XDG ScreenCast portal returned no streams"))?;
        let node_id = stream.pipe_wire_node_id();
        let (width, height) = stream
            .size()
            .map(|(w, h)| (w.max(1) as u32, h.max(1) as u32))
            .unwrap_or((1920, 1080));
        let resolution = Resolution { width, height };

        let pw_fd = proxy.open_pipe_wire_remote(&session, OpenPipeWireRemoteOptions::default()).await?;

        let ring = Arc::new(FrameRingBuffer::new());
        let target_fps = Arc::new(AtomicU32::new(30));
        let stop_flag = Arc::new(AtomicBool::new(false));

        let backend_label = start_pipewire_frame_pump(
            pw_fd,
            node_id,
            resolution,
            Arc::clone(&ring),
            Arc::clone(&target_fps),
            Arc::clone(&stop_flag),
        )?;

        Ok(Self {
            ring,
            resolution,
            target_fps,
            stop_flag,
            backend_label,
            _token_store: Some(token_store),
            _screencast_session: Some(session),
        })
    }

    /// Adaptive `grim` fallback capture backend for wlroots compositors (Hyprland / Sway)
    /// when XDG Portal or GStreamer `pipewiresrc` is unavailable.
    pub fn connect_grim_fallback() -> Result<Self> {
        let initial = capture_grim_once()?;
        let resolution = initial.resolution();
        let ring = Arc::new(FrameRingBuffer::new());
        ring.push(
            initial.width,
            initial.height,
            initial.format,
            initial.data,
            initial.captured_at_ms,
            initial.captured_at_us,
        );
        let target_fps = Arc::new(AtomicU32::new(2));
        let stop_flag = Arc::new(AtomicBool::new(false));

        spawn_grim_pump(
            Arc::clone(&ring),
            Arc::clone(&target_fps),
            Arc::clone(&stop_flag),
        );

        Ok(Self {
            ring,
            resolution,
            target_fps,
            stop_flag,
            backend_label: "wayland-grim",
            _token_store: None,
            _screencast_session: None,
        })
    }

    pub fn ring(&self) -> Arc<FrameRingBuffer> {
        Arc::clone(&self.ring)
    }
}

#[cfg(feature = "wayland-portal")]
impl Drop for WaylandPortalCapture {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
    }
}

#[cfg(feature = "wayland-portal")]
impl CaptureBackend for WaylandPortalCapture {
    fn backend_name(&self) -> &'static str {
        self.backend_label
    }

    fn resolution(&self) -> Resolution {
        self.resolution
    }

    fn capture_frame(&self) -> Result<RawFrame> {
        if let Some(frame) = self.ring.latest() {
            return Ok(frame);
        }
        // Wait briefly for the background pump to produce its first frame.
        let deadline = Instant::now() + Duration::from_millis(1_500);
        while Instant::now() < deadline {
            if let Some(frame) = self.ring.latest() {
                return Ok(frame);
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        anyhow::bail!("no frame available yet from {}", self.backend_label)
    }

    fn active_app(&self) -> Option<ActiveApp> {
        detect_active_app()
    }

    fn set_target_fps(&self, fps: u32) {
        self.target_fps.store(fps.clamp(2, 60), Ordering::Relaxed);
    }
}

/// Starts the background PipeWire frame pump:
/// - `pipewire-native` feature: native `pipewire` stream callback pushing BGRA frames.
/// - Default (zero C deps): `gst-launch-1.0 pipewiresrc fd=<fd> path=<node_id> ... ! fdsink fd=1`,
///   falling back to adaptive `grim` if GStreamer is unavailable.
#[cfg(feature = "wayland-portal")]
fn start_pipewire_frame_pump(
    pw_fd: std::os::fd::OwnedFd,
    node_id: u32,
    resolution: Resolution,
    ring: Arc<FrameRingBuffer>,
    target_fps: Arc<AtomicU32>,
    stop_flag: Arc<AtomicBool>,
) -> Result<&'static str> {
    #[cfg(feature = "pipewire-native")]
    {
        spawn_native_pipewire_pump(pw_fd, node_id, resolution, ring, stop_flag);
        let _ = target_fps;
        return Ok("wayland-pipewire-native");
    }

    #[cfg(not(feature = "pipewire-native"))]
    {
        let has_gst_launch = Command::new("gst-launch-1.0")
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        let has_pipewire_src = has_gst_launch
            && Command::new("gst-inspect-1.0")
                .arg("pipewiresrc")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);

        if has_gst_launch && has_pipewire_src {
            start_gstreamer_pipewire_pump(
                pw_fd,
                node_id,
                resolution,
                ring,
                target_fps,
                stop_flag,
            )
            .context("failed to start gst-launch-1.0 pipewiresrc")?;
            Ok("wayland-portal-gst")
        } else {
            tracing::warn!(
                has_gst_launch,
                has_pipewire_src,
                "GStreamer pipewiresrc unavailable (gst-launch-1.0={has_gst_launch}, pipewiresrc={has_pipewire_src}); falling back to adaptive grim capture on wlroots"
            );
            drop(pw_fd);
            if Command::new("grim")
                .arg("-h")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok()
            {
                spawn_grim_pump(ring, target_fps, stop_flag);
                Ok("wayland-grim")
            } else {
                anyhow::bail!(
                    "neither GStreamer pipewiresrc (install gst-plugin-pipewire) nor grim is available for Wayland capture"
                )
            }
        }
    }
}

#[cfg(all(feature = "wayland-portal", not(feature = "pipewire-native")))]
fn start_gstreamer_pipewire_pump(
    pw_fd: std::os::fd::OwnedFd,
    node_id: u32,
    resolution: Resolution,
    ring: Arc<FrameRingBuffer>,
    target_fps: Arc<AtomicU32>,
    stop_flag: Arc<AtomicBool>,
) -> Result<()> {
    use std::os::fd::AsRawFd;
    use std::os::unix::process::CommandExt;

    let raw_fd = pw_fd.as_raw_fd();
    let w = resolution.width;
    let h = resolution.height;
    let frame_bytes = (w as usize) * (h as usize) * 4;

    let mut cmd = Command::new("gst-launch-1.0");
    cmd.args([
        "-q",
        "pipewiresrc",
        &format!("fd={raw_fd}"),
        &format!("path={node_id}"),
        "do-timestamp=true",
        "!",
        "videoconvert",
        "!",
        &format!("video/x-raw,format=BGRA,width={w},height={h}"),
        "!",
        "fdsink",
        "fd=1",
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::null());

    // Clear FD_CLOEXEC on the PipeWire FD in the child process so pipewiresrc can use it.
    unsafe {
        cmd.pre_exec(move || {
            extern "C" {
                fn fcntl(fd: i32, cmd: i32, ...) -> i32;
            }
            const F_GETFD: i32 = 1;
            const F_SETFD: i32 = 2;
            const FD_CLOEXEC: i32 = 1;
            let flags = fcntl(raw_fd, F_GETFD);
            if flags >= 0 {
                fcntl(raw_fd, F_SETFD, flags & !FD_CLOEXEC);
            }
            Ok(())
        });
    }

    let mut child = cmd
        .spawn()
        .context("failed to spawn gst-launch-1.0 pipewiresrc")?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| anyhow!("gst-launch-1.0 stdout pipe unavailable"))?;

    drop(pw_fd);

    let _ = std::thread::Builder::new()
        .name("tsukaima-gst-pw-pump".into())
        .spawn(move || {
            let mut buf = vec![0u8; frame_bytes];
            let mut received_any = false;
            while !stop_flag.load(Ordering::Relaxed) {
                if stdout.read_exact(&mut buf).is_err() {
                    break;
                }
                received_any = true;
                ring.push(
                    w,
                    h,
                    PixelFormat::Bgra,
                    Bytes::copy_from_slice(&buf),
                    now_ms(),
                    now_us(),
                );
            }

            let _ = child.kill();
            let _ = child.wait();

            if !received_any && !stop_flag.load(Ordering::Relaxed) {
                tracing::warn!("gst-launch-1.0 pipewiresrc produced no frames; falling back to grim");
                run_grim_loop(ring, target_fps, stop_flag);
            }
        });
    Ok(())
}

#[cfg(all(feature = "wayland-portal", feature = "pipewire-native"))]
fn spawn_native_pipewire_pump(
    pw_fd: std::os::fd::OwnedFd,
    node_id: u32,
    resolution: Resolution,
    ring: Arc<FrameRingBuffer>,
    stop_flag: Arc<AtomicBool>,
) {
    let _ = std::thread::Builder::new()
        .name("tsukaima-pw-native".into())
        .spawn(move || {
            pipewire::init();
            let Ok(mainloop) = pipewire::main_loop::MainLoop::new(None) else {
                tracing::error!("failed to create PipeWire MainLoop");
                return;
            };
            let Ok(context) = pipewire::context::Context::new(&mainloop) else {
                tracing::error!("failed to create PipeWire Context");
                return;
            };
            let Ok(core) = context.connect_fd(pw_fd, None) else {
                tracing::error!("failed to connect PipeWire core via portal FD");
                return;
            };
            let props = pipewire::properties::properties! {
                *pipewire::keys::MEDIA_TYPE => "Video",
                *pipewire::keys::MEDIA_CATEGORY => "Capture",
                *pipewire::keys::MEDIA_ROLE => "Screen",
            };
            let Ok(stream) = pipewire::stream::Stream::new(&core, "tsukaima-capture", props) else {
                tracing::error!("failed to create PipeWire video stream");
                return;
            };

            let w = resolution.width;
            let h = resolution.height;
            let ring_cb = Arc::clone(&ring);
            let stop_cb = Arc::clone(&stop_flag);
            let _listener = stream
                .add_local_listener_with_user_data(())
                .process(move |stream, _| {
                    if stop_cb.load(Ordering::Relaxed) {
                        return;
                    }
                    if let Some(mut buffer) = stream.dequeue_buffer() {
                        let datas = buffer.datas_mut();
                        if let Some(data) = datas.first_mut() {
                            if let Some(slice) = data.data() {
                                let expected = (w as usize) * (h as usize) * 4;
                                if slice.len() >= expected {
                                    ring_cb.push(
                                        w,
                                        h,
                                        PixelFormat::Bgra,
                                        Bytes::copy_from_slice(&slice[..expected]),
                                        now_ms(),
                                        now_us(),
                                    );
                                }
                            }
                        }
                    }
                })
                .register();

            let _ = stream.connect(
                pipewire::spa::utils::Direction::Input,
                Some(node_id),
                pipewire::stream::StreamFlags::AUTOCONNECT
                    | pipewire::stream::StreamFlags::MAP_BUFFERS,
                &mut [],
            );

            mainloop.run();
        });
}

#[cfg(feature = "wayland-portal")]
fn spawn_grim_pump(
    ring: Arc<FrameRingBuffer>,
    target_fps: Arc<AtomicU32>,
    stop_flag: Arc<AtomicBool>,
) {
    let _ = std::thread::Builder::new()
        .name("tsukaima-grim-pump".into())
        .spawn(move || {
            run_grim_loop(ring, target_fps, stop_flag);
        });
}

#[cfg(feature = "wayland-portal")]
fn run_grim_loop(
    ring: Arc<FrameRingBuffer>,
    target_fps: Arc<AtomicU32>,
    stop_flag: Arc<AtomicBool>,
) {
    while !stop_flag.load(Ordering::Relaxed) {
        let started = Instant::now();
        if let Ok(frame) = capture_grim_once() {
            ring.push(
                frame.width,
                frame.height,
                frame.format,
                frame.data,
                frame.captured_at_ms,
                frame.captured_at_us,
            );
        }
        let fps = target_fps.load(Ordering::Relaxed).clamp(1, 30);
        let period = Duration::from_millis((1000 / fps) as u64);
        let elapsed = started.elapsed();
        if elapsed < period {
            std::thread::sleep(period - elapsed);
        }
    }
}

#[cfg(feature = "wayland-portal")]
fn capture_grim_once() -> Result<RawFrame> {
    let output = Command::new("grim")
        .args(["-t", "png", "-"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .context("failed to execute grim")?;
    if !output.status.success() {
        anyhow::bail!("grim exited with {}", output.status);
    }
    let img = image::load_from_memory_with_format(&output.stdout, image::ImageFormat::Png)
        .context("failed to decode grim PNG output")?
        .to_rgba8();
    let (width, height) = img.dimensions();
    Ok(RawFrame {
        width,
        height,
        format: PixelFormat::Rgba,
        data: Bytes::from(img.into_raw()),
        captured_at_ms: now_ms(),
        captured_at_us: now_us(),
        seq: 0,
    })
}

#[cfg(not(feature = "wayland-portal"))]
pub struct WaylandPortalCapture;

#[cfg(not(feature = "wayland-portal"))]
impl WaylandPortalCapture {
    pub async fn connect(_token_store: PortalTokenStore) -> Result<Self> {
        anyhow::bail!(
            "wayland-portal capture backend is not compiled in; rebuild with `--features wayland-portal`"
        )
    }

    pub fn ring(&self) -> Arc<FrameRingBuffer> {
        unreachable!()
    }
}

#[cfg(not(feature = "wayland-portal"))]
impl CaptureBackend for WaylandPortalCapture {
    fn backend_name(&self) -> &'static str {
        "wayland-portal"
    }

    fn resolution(&self) -> Resolution {
        Resolution {
            width: 0,
            height: 0,
        }
    }

    fn capture_frame(&self) -> Result<RawFrame> {
        anyhow::bail!("wayland-portal capture backend is not compiled in")
    }
}
