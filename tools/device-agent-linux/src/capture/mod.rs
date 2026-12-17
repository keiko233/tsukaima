pub mod encoder;
pub mod ring_buffer;
pub mod som_annotator;
pub mod wayland_portal;
pub mod x11_shm;

use crate::capture::ring_buffer::{FrameRingBuffer, PixelFormat, RawFrame};
use crate::protocol::control::{now_ms, now_us, ActiveApp, Resolution};
use anyhow::Result;
use bytes::Bytes;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

/// Trait implemented by all screen capture backends (Mock, Wayland Portal/PipeWire, X11 MIT-SHM).
pub trait CaptureBackend: Send + Sync {
    fn backend_name(&self) -> &'static str;
    fn resolution(&self) -> Resolution;
    fn capture_frame(&self) -> Result<RawFrame>;
    fn active_app(&self) -> Option<ActiveApp> {
        None
    }
    /// Hint to adaptive background capture pumps (e.g. 2 FPS idle, 30–60 FPS during streaming).
    fn set_target_fps(&self, _fps: u32) {}
}

/// Deterministic synthetic capture backend (`--backend mock`) for CI and integration tests.
pub struct MockCaptureBackend {
    resolution: Resolution,
    ring: Arc<FrameRingBuffer>,
    frame_counter: AtomicU64,
    solid_override: std::sync::Mutex<Option<[u8; 4]>>,
}

impl MockCaptureBackend {
    pub fn new(width: u32, height: u32) -> Self {
        Self {
            resolution: Resolution { width, height },
            ring: Arc::new(FrameRingBuffer::new()),
            frame_counter: AtomicU64::new(0),
            solid_override: std::sync::Mutex::new(None),
        }
    }

    /// Forces subsequent captured frames to a solid RGBA color (useful for watcher tests).
    pub fn set_solid_rgba(&self, rgba: Option<[u8; 4]>) {
        if let Ok(mut guard) = self.solid_override.lock() {
            *guard = rgba;
        }
    }

    pub fn ring(&self) -> Arc<FrameRingBuffer> {
        Arc::clone(&self.ring)
    }
}

impl CaptureBackend for MockCaptureBackend {
    fn backend_name(&self) -> &'static str {
        "mock-synthetic"
    }

    fn resolution(&self) -> Resolution {
        self.resolution
    }

    fn capture_frame(&self) -> Result<RawFrame> {
        let idx = self.frame_counter.fetch_add(1, Ordering::Relaxed);
        let w = self.resolution.width;
        let h = self.resolution.height;
        let mut buf = vec![0u8; (w as usize) * (h as usize) * 4];

        let solid = self.solid_override.lock().ok().and_then(|g| *g);
        if let Some(px) = solid {
            for chunk in buf.as_chunks_mut::<4>().0 {
                chunk.copy_from_slice(&px);
            }
        } else {
            let shift = ((idx * 17) % 256) as u8;
            for y in 0..h {
                for x in 0..w {
                    let off = ((y * w + x) * 4) as usize;
                    buf[off] = (x as u8).wrapping_add(shift);
                    buf[off + 1] = (y as u8).wrapping_add(shift / 2);
                    buf[off + 2] = 0x80;
                    buf[off + 3] = 0xFF;
                }
            }
        }

        let frame = self.ring.push(
            w,
            h,
            PixelFormat::Rgba,
            Bytes::from(buf),
            now_ms(),
            now_us(),
        );
        Ok((*frame).clone())
    }

    fn active_app(&self) -> Option<ActiveApp> {
        Some(ActiveApp {
            app_id: Some("dev.tsukaima.mock".into()),
            title: Some("Tsukaima Mock Display".into()),
            pid: Some(std::process::id()),
            window_id: Some("mock-win-1".into()),
            ..Default::default()
        })
    }
}
