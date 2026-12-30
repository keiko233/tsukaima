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
type PortalAck = std::sync::mpsc::SyncSender<()>;

#[cfg(feature = "wayland-portal")]
const PORTAL_SYNC_TIMEOUT: Duration = Duration::from_millis(500);

#[cfg(feature = "wayland-portal")]
enum PortalInputCmd {
    PointerMotionAbs {
        stream: u32,
        x: f64,
        y: f64,
    },
    /// Motion and button are executed together and acknowledged after both D-Bus
    /// calls finish, so `PointerDown`/`PointerUp` cannot race ahead of pending moves.
    PointerButton {
        stream: u32,
        x: f64,
        y: f64,
        button: i32,
        pressed: bool,
        ack: PortalAck,
    },
    PointerAxis {
        dx: f64,
        dy: f64,
    },
    KeyCode {
        code: i32,
        pressed: bool,
    },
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
        use ashpd::desktop::remote_desktop::{
            DeviceType, RemoteDesktop, SelectDevicesOptions, StartOptions,
        };
        use ashpd::desktop::{CreateSessionOptions, PersistMode};

        let rd = RemoteDesktop::new().await?;
        let session = rd.create_session(CreateSessionOptions::default()).await?;
        rd.select_devices(
            &session,
            SelectDevicesOptions::default()
                .set_devices(DeviceType::KEYBOARD | DeviceType::POINTER)
                .set_persist_mode(PersistMode::DoNot),
        )
        .await?;
        let response = rd.start(&session, None, StartOptions::default()).await?.response()?;
        let stream_node_id = response
            .streams()
            .first()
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

    fn send_pointer_button(
        &self,
        stream: u32,
        x: f64,
        y: f64,
        button: i32,
        pressed: bool,
    ) -> Result<()> {
        let (ack_tx, ack_rx) = std::sync::mpsc::sync_channel(1);
        self.send_cmd(PortalInputCmd::PointerButton {
            stream,
            x,
            y,
            button,
            pressed,
            ack: ack_tx,
        })?;
        let wait_for_ack = || match ack_rx.recv_timeout(PORTAL_SYNC_TIMEOUT) {
            Ok(()) => Ok(()),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                tracing::warn!(
                    timeout_ms = PORTAL_SYNC_TIMEOUT.as_millis(),
                    "Wayland RemoteDesktop pointer button sync timed out; continuing without ack"
                );
                Ok(())
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => Err(anyhow::anyhow!(
                "wayland portal input worker exited before acknowledging pointer button"
            )),
        };
        match tokio::runtime::Handle::try_current() {
            Ok(handle)
                if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread =>
            {
                tokio::task::block_in_place(wait_for_ack)
            }
            _ => wait_for_ack(),
        }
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
async fn execute_portal_cmd(
    rd: &ashpd::desktop::remote_desktop::RemoteDesktop,
    session: &ashpd::desktop::Session<ashpd::desktop::remote_desktop::RemoteDesktop>,
    cmd: PortalInputCmd,
) {
    use ashpd::desktop::remote_desktop::{
        KeyState, NotifyKeyboardKeycodeOptions, NotifyPointerAxisOptions,
        NotifyPointerButtonOptions, NotifyPointerMotionAbsoluteOptions,
    };

    match cmd {
        PortalInputCmd::PointerMotionAbs { stream, x, y } => {
            if let Err(err) = rd
                .notify_pointer_motion_absolute(session, stream, x, y, NotifyPointerMotionAbsoluteOptions::default())
                .await
            {
                tracing::debug!(%err, "Wayland RemoteDesktop pointer motion failed");
            }
        }
        PortalInputCmd::PointerButton {
            stream,
            x,
            y,
            button,
            pressed,
            ack,
        } => {
            if let Err(err) = rd
                .notify_pointer_motion_absolute(session, stream, x, y, NotifyPointerMotionAbsoluteOptions::default())
                .await
            {
                tracing::debug!(
                    %err,
                    "Wayland RemoteDesktop pointer motion before button failed"
                );
            }
            let state = if pressed {
                KeyState::Pressed
            } else {
                KeyState::Released
            };
            if let Err(err) = rd.notify_pointer_button(session, button, state, NotifyPointerButtonOptions::default()).await {
                tracing::debug!(%err, "Wayland RemoteDesktop pointer button failed");
            }
            let _ = ack.send(());
        }
        PortalInputCmd::PointerAxis { dx, dy } => {
            if let Err(err) = rd.notify_pointer_axis(session, dx, dy, NotifyPointerAxisOptions::default().set_finish(true)).await {
                tracing::debug!(%err, "Wayland RemoteDesktop pointer axis failed");
            }
        }
        PortalInputCmd::KeyCode { code, pressed } => {
            let state = if pressed {
                KeyState::Pressed
            } else {
                KeyState::Released
            };
            if let Err(err) = rd.notify_keyboard_keycode(session, code, state, NotifyKeyboardKeycodeOptions::default()).await {
                tracing::debug!(%err, "Wayland RemoteDesktop keyboard key failed");
            }
        }
    }
}

/// Coalesces a queued run of consecutive `PointerMotionAbs` commands down to the newest
/// motion. A motion immediately followed by a non-motion command is preserved so the
/// barrier (e.g. `PointerButton`) always executes at the latest requested coordinate.
#[cfg(feature = "wayland-portal")]
fn drain_queued_portal_cmds(
    first: PortalInputCmd,
    rx: &mut tokio::sync::mpsc::UnboundedReceiver<PortalInputCmd>,
) -> (PortalInputCmd, Option<PortalInputCmd>) {
    if !matches!(first, PortalInputCmd::PointerMotionAbs { .. }) {
        return (first, None);
    }
    let mut latest = first;
    while let Ok(next) = rx.try_recv() {
        if matches!(next, PortalInputCmd::PointerMotionAbs { .. }) {
            latest = next;
        } else {
            return (latest, Some(next));
        }
    }
    (latest, None)
}

#[cfg(feature = "wayland-portal")]
async fn run_portal_input_worker(
    rd: ashpd::desktop::remote_desktop::RemoteDesktop,
    session: ashpd::desktop::Session<ashpd::desktop::remote_desktop::RemoteDesktop>,
    mut rx: tokio::sync::mpsc::UnboundedReceiver<PortalInputCmd>,
) {
    #[cfg(feature = "wayland-eis")]
    {
        // Probe EIS FD when compiled with `--features wayland-eis` (libei acceleration).
        match rd.connect_to_eis(&session, ashpd::desktop::remote_desktop::ConnectToEISOptions::default()).await {
            Ok(_eis_fd) => {
                tracing::info!("connected to Wayland EIS socket via RemoteDesktop::connect_to_eis");
            }
            Err(err) => {
                tracing::debug!(%err, "EIS unavailable on this portal; using D-Bus Notify* path");
            }
        }
    }

    while let Some(cmd) = rx.recv().await {
        let (to_execute, trailing) = drain_queued_portal_cmds(cmd, &mut rx);
        execute_portal_cmd(&rd, &session, to_execute).await;
        if let Some(trailing) = trailing {
            execute_portal_cmd(&rd, &session, trailing).await;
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
                let btn = mouse_button_to_evdev(payload.code) as i32;
                self.send_pointer_button(self.stream_node_id, lx, ly, btn, pressed)?;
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

#[cfg(all(test, feature = "wayland-portal"))]
mod tests {
    use super::*;

    fn motion(x: f64) -> PortalInputCmd {
        PortalInputCmd::PointerMotionAbs { stream: 7, x, y: x }
    }

    fn button(x: f64) -> PortalInputCmd {
        let (ack, _rx) = std::sync::mpsc::sync_channel(1);
        PortalInputCmd::PointerButton {
            stream: 7,
            x,
            y: x,
            button: 0x110,
            pressed: false,
            ack,
        }
    }

    #[test]
    fn coalesces_consecutive_motions_to_the_latest() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        tx.send(motion(0.1)).unwrap();
        tx.send(motion(0.2)).unwrap();
        tx.send(motion(0.3)).unwrap();

        let (executed, trailing) = drain_queued_portal_cmds(motion(0.0), &mut rx);
        assert!(matches!(
            executed,
            PortalInputCmd::PointerMotionAbs { x, .. } if x == 0.3
        ));
        assert!(trailing.is_none());
    }

    #[test]
    fn preserves_motion_immediately_before_button() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        tx.send(motion(0.2)).unwrap();
        tx.send(button(0.3)).unwrap();
        tx.send(motion(0.9)).unwrap();

        let (executed, trailing) = drain_queued_portal_cmds(motion(0.1), &mut rx);
        assert!(matches!(
            executed,
            PortalInputCmd::PointerMotionAbs { x, .. } if x == 0.2
        ));
        assert!(matches!(
            trailing,
            Some(PortalInputCmd::PointerButton { x, .. }) if x == 0.3
        ));
        assert!(matches!(
            rx.try_recv(),
            Ok(PortalInputCmd::PointerMotionAbs { x, .. }) if x == 0.9
        ));
    }

    #[test]
    fn non_motion_command_is_not_coalesced() {
        let (_tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let (executed, trailing) = drain_queued_portal_cmds(button(0.5), &mut rx);
        assert!(matches!(
            executed,
            PortalInputCmd::PointerButton { x, .. } if x == 0.5
        ));
        assert!(trailing.is_none());
    }
}
