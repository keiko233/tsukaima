//! X11 XTest persistent input backend
//! (enabled with `--features x11` / `--features native-x11`).

use crate::input::coords::InputCoordinateMapper;
use crate::protocol::binary::{FastInputAction, FastInputPayload};
use anyhow::Result;

#[cfg(feature = "x11")]
pub struct X11XTestInput {
    conn: x11rb::rust_connection::RustConnection,
    root: u32,
    mapper: InputCoordinateMapper,
}

#[cfg(feature = "x11")]
impl X11XTestInput {
    pub fn connect(mapper: InputCoordinateMapper) -> Result<Self> {
        use x11rb::connection::Connection;
        let (conn, screen_num) = x11rb::connect(None)?;
        let root = conn.setup().roots[screen_num].root;
        Ok(Self { conn, root, mapper })
    }

    pub fn inject(&self, action: FastInputAction, payload: FastInputPayload) -> Result<()> {
        use x11rb::connection::Connection;
        use x11rb::protocol::xtest::ConnectionExt;

        let (px, py) = self
            .mapper
            .normalized_to_physical(payload.normalized_x(), payload.normalized_y());
        match action {
            FastInputAction::PointerMove => {
                self.conn.xtest_fake_input(6, 0, 0, self.root, px as i16, py as i16, 0)?;
            }
            FastInputAction::PointerDown => {
                let btn = payload.code.clamp(1, 5) as u8;
                self.conn.xtest_fake_input(4, btn, 0, self.root, px as i16, py as i16, 0)?;
            }
            FastInputAction::PointerUp => {
                let btn = payload.code.clamp(1, 5) as u8;
                self.conn.xtest_fake_input(5, btn, 0, self.root, px as i16, py as i16, 0)?;
            }
            FastInputAction::Wheel => {
                let btn = if payload.delta_y < 0 { 4u8 } else { 5u8 };
                self.conn.xtest_fake_input(4, btn, 0, self.root, px as i16, py as i16, 0)?;
                self.conn.xtest_fake_input(5, btn, 0, self.root, px as i16, py as i16, 0)?;
            }
            FastInputAction::KeyDown => {
                // X11 keycodes are evdev keycode + 8
                let keycode = (payload.code.saturating_add(8)).min(255) as u8;
                self.conn.xtest_fake_input(2, keycode, 0, self.root, 0, 0, 0)?;
            }
            FastInputAction::KeyUp => {
                let keycode = (payload.code.saturating_add(8)).min(255) as u8;
                self.conn.xtest_fake_input(3, keycode, 0, self.root, 0, 0, 0)?;
            }
        }
        self.conn.flush()?;
        Ok(())
    }
}

#[cfg(not(feature = "x11"))]
pub struct X11XTestInput;

#[cfg(not(feature = "x11"))]
impl X11XTestInput {
    pub fn connect(_mapper: InputCoordinateMapper) -> Result<Self> {
        anyhow::bail!("x11-xtest input backend is not compiled in; rebuild with `--features native-x11`")
    }

    pub fn inject(&self, _action: FastInputAction, _payload: FastInputPayload) -> Result<()> {
        unreachable!()
    }
}
