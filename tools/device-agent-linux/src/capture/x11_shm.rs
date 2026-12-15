//! X11 MIT-SHM / GetImage screen capture + `_NET_ACTIVE_WINDOW` metadata backend
//! (enabled with `--features x11` / `--features native-x11`).

use crate::capture::ring_buffer::{FrameRingBuffer, RawFrame};
use crate::protocol::control::{ActiveApp, Resolution};
use anyhow::Result;
use std::sync::Arc;

#[cfg(feature = "x11")]
pub struct X11CaptureBackend {
    conn: x11rb::rust_connection::RustConnection,
    root: u32,
    resolution: Resolution,
    ring: Arc<FrameRingBuffer>,
}

#[cfg(feature = "x11")]
impl X11CaptureBackend {
    pub fn connect() -> Result<Self> {
        use x11rb::connection::Connection;
        let (conn, screen_num) = x11rb::connect(None)?;
        let screen = &conn.setup().roots[screen_num];
        let resolution = Resolution {
            width: screen.width_in_pixels as u32,
            height: screen.height_in_pixels as u32,
        };
        Ok(Self {
            root: screen.root,
            conn,
            resolution,
            ring: Arc::new(FrameRingBuffer::new()),
        })
    }

    pub fn capture_once(&self) -> Result<RawFrame> {
        use crate::capture::ring_buffer::PixelFormat;
        use crate::protocol::control::{now_ms, now_us};
        use bytes::Bytes;
        use x11rb::protocol::xproto::{ConnectionExt, ImageFormat};

        let reply = self
            .conn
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

    pub fn active_app(&self) -> Option<ActiveApp> {
        use x11rb::protocol::xproto::{AtomEnum, ConnectionExt};
        let net_active = self
            .conn
            .intern_atom(false, b"_NET_ACTIVE_WINDOW")
            .ok()?
            .reply()
            .ok()?
            .atom;
        let prop = self
            .conn
            .get_property(false, self.root, net_active, AtomEnum::WINDOW, 0, 1)
            .ok()?
            .reply()
            .ok()?;
        let win = prop.value32()?.next()?;
        if win == 0 {
            return None;
        }
        let net_wm_name = self
            .conn
            .intern_atom(false, b"_NET_WM_NAME")
            .ok()?
            .reply()
            .ok()?
            .atom;
        let utf8 = self
            .conn
            .intern_atom(false, b"UTF8_STRING")
            .ok()?
            .reply()
            .ok()?
            .atom;
        let title = self
            .conn
            .get_property(false, win, net_wm_name, utf8, 0, 1024)
            .ok()
            .and_then(|c| c.reply().ok())
            .and_then(|r| String::from_utf8(r.value).ok())
            .filter(|s| !s.is_empty());

        Some(ActiveApp {
            window_id: Some(format!("0x{win:x}")),
            title,
            ..Default::default()
        })
    }

    pub fn resolution(&self) -> Resolution {
        self.resolution
    }

    pub fn ring(&self) -> Arc<FrameRingBuffer> {
        Arc::clone(&self.ring)
    }
}

#[cfg(not(feature = "x11"))]
pub struct X11CaptureBackend;

#[cfg(not(feature = "x11"))]
impl X11CaptureBackend {
    pub fn connect() -> Result<Self> {
        anyhow::bail!("x11 capture backend is not compiled in; rebuild with `--features native-x11`")
    }

    pub fn capture_once(&self) -> Result<RawFrame> {
        unreachable!()
    }

    pub fn active_app(&self) -> Option<ActiveApp> {
        None
    }

    pub fn resolution(&self) -> Resolution {
        unreachable!()
    }

    pub fn ring(&self) -> Arc<FrameRingBuffer> {
        unreachable!()
    }
}
