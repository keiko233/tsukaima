//! X11 screen capture + `_NET_ACTIVE_WINDOW` / `_NET_WM_NAME` / `WM_CLASS` / `_NET_WM_PID`
//! metadata backend (pure Rust `x11rb`, enabled by default).
//!
//! Runs a background capture thread pumping `get_image` frames into `FrameRingBuffer`
//! with adaptive cadence (`2` FPS idle, `30–60` FPS while streaming via `AtomicU32`).

use crate::capture::ring_buffer::{FrameRingBuffer, RawFrame};
use crate::capture::CaptureBackend;
use crate::protocol::control::{ActiveApp, Resolution};
use anyhow::Result;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[cfg(feature = "x11")]
pub struct X11CaptureBackend {
    conn: Mutex<x11rb::rust_connection::RustConnection>,
    root: u32,
    resolution: Resolution,
    ring: Arc<FrameRingBuffer>,
    target_fps: Arc<AtomicU32>,
    stop_flag: Arc<AtomicBool>,
}

#[cfg(feature = "x11")]
impl X11CaptureBackend {
    pub fn connect() -> Result<Self> {
        use crate::capture::ring_buffer::PixelFormat;
        use crate::protocol::control::{now_ms, now_us};
        use bytes::Bytes;
        use x11rb::connection::Connection;
        use x11rb::protocol::xproto::{ConnectionExt, ImageFormat};

        let (conn, screen_num) = x11rb::connect(None)?;
        let screen = &conn.setup().roots[screen_num];
        let root = screen.root;
        let resolution = Resolution {
            width: screen.width_in_pixels as u32,
            height: screen.height_in_pixels as u32,
        };
        let ring = Arc::new(FrameRingBuffer::new());
        let target_fps = Arc::new(AtomicU32::new(2));
        let stop_flag = Arc::new(AtomicBool::new(false));

        let ring_bg = Arc::clone(&ring);
        let fps_bg = Arc::clone(&target_fps);
        let stop_bg = Arc::clone(&stop_flag);
        let width = resolution.width;
        let height = resolution.height;

        // Spawn dedicated background capture thread with its own X11 connection.
        std::thread::Builder::new()
            .name("tsukaima-x11-capture".into())
            .spawn(move || {
                let Ok((bg_conn, bg_screen_num)) = x11rb::connect(None) else {
                    tracing::warn!("failed to open background X11 capture connection");
                    return;
                };
                let bg_root = bg_conn.setup().roots[bg_screen_num].root;
                while !stop_bg.load(Ordering::Relaxed) {
                    let started = Instant::now();
                    if let Ok(cookie) = bg_conn.get_image(
                        ImageFormat::Z_PIXMAP,
                        bg_root,
                        0,
                        0,
                        width as u16,
                        height as u16,
                        !0,
                    ) {
                        if let Ok(reply) = cookie.reply() {
                            let expected = (width as usize) * (height as usize) * 4;
                            if reply.data.len() >= expected {
                                ring_bg.push(
                                    width,
                                    height,
                                    PixelFormat::Bgra,
                                    Bytes::from(reply.data),
                                    now_ms(),
                                    now_us(),
                                );
                            }
                        }
                    }

                    let fps = fps_bg.load(Ordering::Relaxed).clamp(1, 60);
                    let period = Duration::from_millis((1000 / fps) as u64);
                    let elapsed = started.elapsed();
                    if elapsed < period {
                        std::thread::sleep(period - elapsed);
                    }
                }
            })?;

        Ok(Self {
            conn: Mutex::new(conn),
            root,
            resolution,
            ring,
            target_fps,
            stop_flag,
        })
    }

    pub fn capture_once(&self) -> Result<RawFrame> {
        use crate::capture::ring_buffer::PixelFormat;
        use crate::protocol::control::{now_ms, now_us};
        use bytes::Bytes;
        use x11rb::protocol::xproto::{ConnectionExt, ImageFormat};

        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("X11 capture connection mutex poisoned"))?;

        let reply = conn
            .get_image(
                ImageFormat::Z_PIXMAP,
                self.root,
                0,
                0,
                self.resolution.width as u16,
                self.resolution.height as u16,
                !0,
            )?
            .reply()?;

        let frame = self.ring.push(
            self.resolution.width,
            self.resolution.height,
            PixelFormat::Bgra,
            Bytes::from(reply.data),
            now_ms(),
            now_us(),
        );
        Ok((*frame).clone())
    }

    pub fn ring(&self) -> Arc<FrameRingBuffer> {
        Arc::clone(&self.ring)
    }

    pub fn target_fps(&self) -> u32 {
        self.target_fps.load(Ordering::Relaxed)
    }
}

#[cfg(feature = "x11")]
impl Drop for X11CaptureBackend {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
    }
}

#[cfg(feature = "x11")]
impl CaptureBackend for X11CaptureBackend {
    fn backend_name(&self) -> &'static str {
        "x11-shm"
    }

    fn resolution(&self) -> Resolution {
        self.resolution
    }

    fn capture_frame(&self) -> Result<RawFrame> {
        if let Some(latest) = self.ring.latest() {
            return Ok(latest);
        }
        self.capture_once()
    }

    fn active_app(&self) -> Option<ActiveApp> {
        let conn = self.conn.lock().ok()?;
        crate::a11y::active_window::query_x11_active_app(&conn, self.root)
    }

    fn set_target_fps(&self, fps: u32) {
        self.target_fps.store(fps.clamp(2, 60), Ordering::Relaxed);
    }
}

#[cfg(not(feature = "x11"))]
pub struct X11CaptureBackend;

#[cfg(not(feature = "x11"))]
impl X11CaptureBackend {
    pub fn connect() -> Result<Self> {
        anyhow::bail!("x11 capture backend is not compiled in; rebuild with `--features x11`")
    }

    pub fn capture_once(&self) -> Result<RawFrame> {
        unreachable!()
    }

    pub fn ring(&self) -> Arc<FrameRingBuffer> {
        unreachable!()
    }
}

#[cfg(not(feature = "x11"))]
impl CaptureBackend for X11CaptureBackend {
    fn backend_name(&self) -> &'static str {
        "x11-shm"
    }

    fn resolution(&self) -> Resolution {
        Resolution {
            width: 0,
            height: 0,
        }
    }

    fn capture_frame(&self) -> Result<RawFrame> {
        anyhow::bail!("x11 capture backend is not compiled in")
    }
}
