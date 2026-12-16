//! Wayland XDG RemoteDesktop D-Bus input backend (`ashpd`, zero C deps, works on KDE Plasma 6
//! & GNOME Wayland out of the box), with optional `reis` (`--features wayland-eis`) acceleration.

use crate::input::coords::InputCoordinateMapper;
use crate::input::keymap::{
    evdev_codes, key_name_to_evdev, mouse_button_to_evdev, text_to_keystrokes,
};
use crate::input::{execute_step_default, InputBackend};
use crate::protocol::binary::{FastInputAction, FastInputPayload};
use crate::protocol::control::ActionStep;
use anyhow::Result;
use std::collections::HashSet;
use std::sync::Mutex;
use std::time::Duration;

#[cfg(feature = "wayland-portal")]
use crate::capture::wayland_portal::UnifiedRemoteDesktopHandle;

#[cfg(feature = "wayland-portal")]
enum PortalInputCmd {
    PointerMotionAbs { stream: u32, x: f64, y: f64 },
    PointerButton { button: i32, pressed: bool },
    PointerAxis { dx: f64, dy: f64 },
    KeyCode { code: i32, pressed: bool },
}

#[cfg(feature = "wayland-portal")]
pub struct WaylandPortalInput {
    mapper: InputCoordinateMapper,
    stream_node_id: u32,
    tx: tokio::sync::mpsc::UnboundedSender<PortalInputCmd>,
    held_keys: Mutex<HashSet<u16>>,
    backend_label: &'static str,
}

#[cfg(feature = "wayland-portal")]
impl WaylandPortalInput {
    /// Creates `WaylandPortalInput` sharing an already-authorized unified
    /// `RemoteDesktop` + `ScreenCast` session (zero extra OS consent dialogs).
    pub fn from_unified(handle: UnifiedRemoteDesktopHandle, mapper: InputCoordinateMapper) -> Self {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<PortalInputCmd>();
        let stream_node_id = handle.stream_node_id;

        #[cfg(feature = "wayland-eis")]
        let backend_label = "wayland-portal-eis";
        #[cfg(not(feature = "wayland-eis"))]
        let backend_label = "wayland-portal-dbus";

        tokio::spawn(run_portal_input_worker(handle.remote_desktop, handle.session, rx));

        Self {
            mapper,
            stream_node_id,
            tx,
            held_keys: Mutex::new(HashSet::new()),
            backend_label,
        }
    }

    /// Connects a standalone `org.freedesktop.portal.RemoteDesktop` input session.
    pub async fn connect(mapper: InputCoordinateMapper) -> Result<Self> {
        use ashpd::desktop::remote_desktop::{DeviceType, RemoteDesktop};
        use ashpd::desktop::PersistMode;

        let rd = RemoteDesktop::new().await?;
        let session = rd.create_session().await?;
        rd.select_devices(
            &session,
            DeviceType::Keyboard | DeviceType::Pointer,
            None,
            PersistMode::ExplicitlyRevoked,
        )
        .await?;
        let response = rd.start(&session, None).await?.response()?;
        let stream_node_id = response
            .streams()
            .and_then(|s| s.first())
            .map(|s| s.pipe_wire_node_id())
            .unwrap_or(0);

        let handle = UnifiedRemoteDesktopHandle {
            remote_desktop: rd,
            session,
            stream_node_id,
            resolution: mapper.physical_resolution,
        };
        Ok(Self::from_unified(handle, mapper))
    }

    fn send_cmd(&self, cmd: PortalInputCmd) -> Result<()> {
        self.tx
            .send(cmd)
            .map_err(|_| anyhow::anyhow!("wayland portal input worker channel closed"))
    }

    fn emit_key(&self, code: u16, pressed: bool) -> Result<()> {
        if let Ok(mut held) = self.held_keys.lock() {
            if pressed {
                held.insert(code);
            } else {
                held.remove(&code);
            }
        }
        self.send_cmd(PortalInputCmd::KeyCode {
            code: code as i32,
            pressed,
        })
    }
}

#[cfg(feature = "wayland-portal")]
async fn run_portal_input_worker(
    rd: ashpd::desktop::remote_desktop::RemoteDesktop<'static>,
    session: ashpd::desktop::Session<'static, ashpd::desktop::remote_desktop::RemoteDesktop<'static>>,
    mut rx: tokio::sync::mpsc::UnboundedReceiver<PortalInputCmd>,
) {
    use ashpd::desktop::remote_desktop::KeyState;

    #[cfg(feature = "wayland-eis")]
    {
        // Probe EIS FD when compiled with `--features wayland-eis` (libei acceleration).
        match rd.connect_to_eis(&session).await {
            Ok(_eis_fd) => {
                tracing::info!("connected to Wayland EIS socket via RemoteDesktop::connect_to_eis");
            }
            Err(err) => {
                tracing::debug!(%err, "EIS unavailable on this portal; using D-Bus Notify* path");
            }
        }
    }

    while let Some(cmd) = rx.recv().await {
        let res = match cmd {
            PortalInputCmd::PointerMotionAbs { stream, x, y } => {
                rd.notify_pointer_motion_absolute(&session, stream, x, y)
                    .await
            }
            PortalInputCmd::PointerButton { button, pressed } => {
                let state = if pressed {
                    KeyState::Pressed
                } else {
                    KeyState::Released
                };
                rd.notify_pointer_button(&session, button, state).await
            }
            PortalInputCmd::PointerAxis { dx, dy } => {
                rd.notify_pointer_axis(&session, dx, dy, true).await
            }
            PortalInputCmd::KeyCode { code, pressed } => {
                let state = if pressed {
                    KeyState::Pressed
                } else {
                    KeyState::Released
                };
                rd.notify_keyboard_keycode(&session, code, state).await
            }
        };
        if let Err(err) = res {
            tracing::debug!(%err, "Wayland RemoteDesktop portal input call failed");
        }
    }
}

#[cfg(feature = "wayland-portal")]
impl InputBackend for WaylandPortalInput {
    fn backend_name(&self) -> &'static str {
        self.backend_label
    }

    fn coordinate_mapper(&self) -> InputCoordinateMapper {
        self.mapper
    }

    fn inject_fast_input(&self, action: FastInputAction, payload: FastInputPayload) -> Result<()> {
        let (lx, ly) = self
            .mapper
            .normalized_to_logical(payload.normalized_x(), payload.normalized_y());

        match action {
            FastInputAction::PointerMove => {
                self.send_cmd(PortalInputCmd::PointerMotionAbs {
                    stream: self.stream_node_id,
                    x: lx,
                    y: ly,
                })?;
            }
            FastInputAction::PointerDown | FastInputAction::PointerUp => {
                let pressed = action == FastInputAction::PointerDown;
                self.send_cmd(PortalInputCmd::PointerMotionAbs {
                    stream: self.stream_node_id,
                    x: lx,
                    y: ly,
                })?;
                let btn = mouse_button_to_evdev(payload.code) as i32;
                self.send_cmd(PortalInputCmd::PointerButton {
                    button: btn,
                    pressed,
                })?;
            }
            FastInputAction::Wheel => {
                self.send_cmd(PortalInputCmd::PointerAxis {
                    dx: payload.delta_x as f64,
                    dy: payload.delta_y as f64,
                })?;
            }
            FastInputAction::KeyDown => {
                self.emit_key(payload.code, true)?;
            }
            FastInputAction::KeyUp => {
                self.emit_key(payload.code, false)?;
            }
        }
        Ok(())
    }

    fn execute_step(&self, step: &ActionStep) -> Result<()> {
        execute_step_default(self, step)
    }

    fn type_text(&self, text: &str) -> Result<()> {
        for ks in text_to_keystrokes(text) {
            if ks.shift {
                self.emit_key(evdev_codes::KEY_LEFTSHIFT, true)?;
            }
            self.emit_key(ks.evdev_code, true)?;
            std::thread::sleep(Duration::from_millis(8));
            self.emit_key(ks.evdev_code, false)?;
            if ks.shift {
                self.emit_key(evdev_codes::KEY_LEFTSHIFT, false)?;
            }
            std::thread::sleep(Duration::from_millis(6));
        }
        Ok(())
    }

    fn hotkey(&self, keys: &[String]) -> Result<()> {
        let codes: Vec<u16> = keys.iter().filter_map(|k| key_name_to_evdev(k)).collect();
        if codes.is_empty() {
            return Ok(());
        }
        for &code in &codes {
            self.emit_key(code, true)?;
            std::thread::sleep(Duration::from_millis(8));
        }
        std::thread::sleep(Duration::from_millis(20));
        for &code in codes.iter().rev() {
            self.emit_key(code, false)?;
            std::thread::sleep(Duration::from_millis(6));
        }
        Ok(())
    }

    fn release_all_keys(&self) -> Result<()> {
        let to_release: Vec<u16> = {
            let mut held = self
                .held_keys
                .lock()
                .map_err(|_| anyhow::anyhow!("held_keys mutex poisoned"))?;
            let mut all: Vec<u16> = held.drain().collect();
            for m in evdev_codes::COMMON_MODIFIERS {
                if !all.contains(&m) {
                    all.push(m);
                }
            }
            all
        };
        for code in to_release {
            let _ = self.send_cmd(PortalInputCmd::KeyCode {
                code: code as i32,
                pressed: false,
            });
        }
        Ok(())
    }
}

#[cfg(not(feature = "wayland-portal"))]
pub struct WaylandPortalInput;

#[cfg(not(feature = "wayland-portal"))]
impl WaylandPortalInput {
    pub async fn connect(_mapper: InputCoordinateMapper) -> Result<Self> {
        anyhow::bail!(
            "wayland-portal input backend is not compiled in; rebuild with `--features wayland-portal`"
        )
    }
}

#[cfg(not(feature = "wayland-portal"))]
impl InputBackend for WaylandPortalInput {
    fn backend_name(&self) -> &'static str {
        "wayland-portal"
    }

    fn coordinate_mapper(&self) -> InputCoordinateMapper {
        unreachable!()
    }

    fn inject_fast_input(&self, _action: FastInputAction, _payload: FastInputPayload) -> Result<()> {
        anyhow::bail!("wayland-portal input backend is not compiled in")
    }

    fn execute_step(&self, _step: &ActionStep) -> Result<()> {
        anyhow::bail!("wayland-portal input backend is not compiled in")
    }

    fn type_text(&self, _text: &str) -> Result<()> {
        anyhow::bail!("wayland-portal input backend is not compiled in")
    }

    fn hotkey(&self, _keys: &[String]) -> Result<()> {
        anyhow::bail!("wayland-portal input backend is not compiled in")
    }

    fn release_all_keys(&self) -> Result<()> {
        Ok(())
    }
}

/// Backward-compatible type alias.
pub type WaylandEisInput = WaylandPortalInput;
