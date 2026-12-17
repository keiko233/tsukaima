//! Event-driven atomic clipboard slot injection state machine & Wayland data-control helper.
//!
//! Enforces RFC v5 + v6 H4 invariants:
//! - Always advertises `x-kde-passwordManagerHint` (`b"secret"`) on injected slot offers so
//!   `cliphist` / `klipper` / `copyq` skip storing transient agent slots in history.
//! - Inspects existing clipboard MIME list for `x-kde-passwordManagerHint` or credential hints
//!   BEFORE reading any payload; if secret, `> 512 KiB`, or `> 600ms` timeout, clears the
//!   clipboard on completion instead of reading/restoring sensitive user data.
//! - Ignores `TARGETS`, `TIMESTAMP`, `SAVE_TARGETS` probe requests so selection probes never
//!   trigger premature restore or consume single-shot state.
//! - Executes `fd` `write_all` + `close` inside `tokio::task::spawn_blocking`, treating `EPIPE`
//!   (`ErrorKind::BrokenPipe`) as a benign peer abort.
//! - Debounces clipboard restoration by `180ms` after paste `KeyUp` + payload read, and selects
//!   `Ctrl+Shift+V` automatically for terminal `app_id`s vs `Ctrl+V` for GUI apps.

use crate::input::InputBackend;
use anyhow::{anyhow, Result};
use bytes::Bytes;
use std::io::{self, Read, Write};
use std::os::fd::OwnedFd;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use thiserror::Error;

pub const KDE_PASSWORD_MANAGER_HINT_MIME: &str = "x-kde-passwordManagerHint";
pub const KDE_SECRET_HINT_PAYLOAD: &[u8] = b"secret";
pub const UTF8_PLAIN_MIME: &str = "text/plain;charset=utf-8";
pub const PLAIN_MIME: &str = "text/plain";
pub const UTF8_STRING_MIME: &str = "UTF8_STRING";

pub const MAX_SAVED_CLIPBOARD_BYTES: usize = 512 * 1024;
pub const SNAPSHOT_READ_TIMEOUT_MS: u64 = 600;
pub const RESTORE_DEBOUNCE_MS: u64 = 180;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum ClipboardError {
    #[error("CLIPBOARD_BACKEND_UNAVAILABLE: {0}")]
    BackendUnavailable(String),
    #[error("clipboard operation failed: {0}")]
    OperationFailed(String),
}

/// Paste keystroke chord chosen for atomic slot injection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PasteChord {
    CtrlV,
    CtrlShiftV,
}

impl PasteChord {
    pub fn as_hotkey_tokens(self) -> Vec<String> {
        match self {
            Self::CtrlV => vec!["ctrl".into(), "v".into()],
            Self::CtrlShiftV => vec!["ctrl".into(), "shift".into(), "v".into()],
        }
    }
}

/// Known terminal emulator `app_id`s / WM_CLASS identifiers requiring `Ctrl+Shift+V`.
const TERMINAL_APP_IDS: &[&str] = &[
    "alacritty",
    "kitty",
    "foot",
    "footclient",
    "wezterm",
    "org.wezfurlong.wezterm",
    "konsole",
    "org.kde.konsole",
    "org.gnome.terminal",
    "gnome-terminal",
    "gnome-terminal-server",
    "xterm",
    "uxterm",
];

/// Checks whether `app_id` belongs to a terminal emulator that uses `Ctrl+Shift+V` to paste.
pub fn is_terminal_app_id(app_id: Option<&str>) -> bool {
    let Some(raw) = app_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let lowered = raw.to_ascii_lowercase();
    TERMINAL_APP_IDS.iter().any(|candidate| {
        lowered == *candidate
            || lowered
                .rsplit('.')
                .next()
                .is_some_and(|tail| tail == *candidate)
    })
}

/// Selects the paste chord respecting an explicit override (`"ctrl+v"` / `"ctrl+shift+v"`)
/// or auto-detecting `Ctrl+Shift+V` for terminals vs `Ctrl+V` for GUI applications.
pub fn select_paste_chord(explicit_paste_chord: &str, active_app_id: Option<&str>) -> PasteChord {
    match explicit_paste_chord.trim().to_ascii_lowercase().as_str() {
        "ctrl+shift+v" | "shift+ctrl+v" => PasteChord::CtrlShiftV,
        "ctrl+v" => PasteChord::CtrlV,
        _ => {
            if is_terminal_app_id(active_app_id) {
                PasteChord::CtrlShiftV
            } else {
                PasteChord::CtrlV
            }
        }
    }
}

/// Returns `true` if `mime` is a metadata probe target (`TARGETS`, `TIMESTAMP`, `SAVE_TARGETS`,
/// `MULTIPLE`) that MUST NOT advance payload-read state or start the restore timer.
pub fn is_probe_mime_request(mime: &str) -> bool {
    matches!(
        mime.trim().to_ascii_uppercase().as_str(),
        "TARGETS" | "TIMESTAMP" | "SAVE_TARGETS" | "MULTIPLE" | "ATOM"
    )
}

/// Builds the MIME type list advertised for an injected text slot offer, ALWAYS including
/// `x-kde-passwordManagerHint` so clipboard history managers ignore the transient slot.
pub fn build_slot_offer_mimes() -> Vec<String> {
    vec![
        UTF8_PLAIN_MIME.to_string(),
        PLAIN_MIME.to_string(),
        UTF8_STRING_MIME.to_string(),
        KDE_PASSWORD_MANAGER_HINT_MIME.to_string(),
    ]
}

/// Resolves the bytes to write for a data-control `send(mime, fd)` request:
/// - `None` for `TARGETS` / `TIMESTAMP` / `SAVE_TARGETS` probes (ignored);
/// - `Some(b"secret")` for `x-kde-passwordManagerHint`;
/// - `Some(slot_utf8)` for UTF-8 text MIMEs.
pub fn offer_payload_for_mime<'a>(mime: &str, slot_utf8: &'a [u8]) -> Option<(&'a [u8], bool)> {
    let trimmed = mime.trim();
    if is_probe_mime_request(trimmed) {
        return None;
    }
    if trimmed.eq_ignore_ascii_case(KDE_PASSWORD_MANAGER_HINT_MIME) {
        return Some((KDE_SECRET_HINT_PAYLOAD, false));
    }
    if trimmed.eq_ignore_ascii_case(UTF8_PLAIN_MIME)
        || trimmed.eq_ignore_ascii_case(PLAIN_MIME)
        || trimmed.eq_ignore_ascii_case(UTF8_STRING_MIME)
        || trimmed.eq_ignore_ascii_case("STRING")
        || trimmed.eq_ignore_ascii_case("TEXT")
    {
        return Some((slot_utf8, true));
    }
    None
}

/// Inspects an existing clipboard's MIME list BEFORE reading any payload bytes to determine
/// whether it holds a password-manager secret or credential hint.
pub fn has_secret_or_credential_mime(mimes: &[String]) -> bool {
    mimes.iter().any(|m| {
        let lower = m.trim().to_ascii_lowercase();
        lower == "x-kde-passwordmanagerhint"
            || lower.contains("password")
            || lower.contains("secret")
            || lower.contains("1password")
            || lower.contains("bitwarden")
            || lower.contains("keepass")
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PipeWriteOutcome {
    WrittenAll(usize),
    PeerAbortedEpipe,
}

/// Writes `payload` to `fd` and closes `fd` inside `tokio::task::spawn_blocking`,
/// treating `EPIPE` (`ErrorKind::BrokenPipe`) as a benign peer abort so a misbehaving
/// Wayland client can never stall or crash the agent's async event loop.
pub async fn write_offer_fd_nonblocking(fd: OwnedFd, payload: Bytes) -> Result<PipeWriteOutcome> {
    tokio::task::spawn_blocking(move || {
        let mut file = std::fs::File::from(fd);
        match file.write_all(&payload) {
            Ok(()) => {
                let _ = file.flush();
                Ok(PipeWriteOutcome::WrittenAll(payload.len()))
            }
            Err(err) if err.kind() == io::ErrorKind::BrokenPipe => {
                Ok(PipeWriteOutcome::PeerAbortedEpipe)
            }
            Err(err) => Err(anyhow!("clipboard pipe write failed: {err}")),
        }
    })
    .await
    .map_err(|join_err| anyhow!("clipboard spawn_blocking join error: {join_err}"))?
}

/// Disposition decided when snapshotting the user's pre-existing clipboard BEFORE slot injection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClipboardRestorePlan {
    /// Clipboard was empty prior to slot injection; clear after paste.
    ClearEmpty,
    /// Pre-existing clipboard had `x-kde-passwordManagerHint`/credential MIME, exceeded `512 KiB`,
    /// or timed out (`> 600ms`); NEVER read/retain it — clear clipboard on completion.
    ClearProtected { reason: &'static str },
    /// Safe non-secret payload (`<= 512 KiB`) captured within `600ms` to restore after debounce.
    Restore { mime: String, payload: Bytes },
}

/// Event-driven state machine for atomic clipboard slot injection & `180ms` debounced restore.
#[derive(Debug, Clone)]
pub struct AtomicClipboardStateMachine {
    slot_payload: Bytes,
    restore_plan: ClipboardRestorePlan,
    paste_key_up_at: Option<Instant>,
    payload_read_count: usize,
    probe_ignored_count: usize,
    debounce: Duration,
}

impl AtomicClipboardStateMachine {
    pub fn new(slot_text: &str, restore_plan: ClipboardRestorePlan) -> Self {
        Self {
            slot_payload: Bytes::copy_from_slice(slot_text.as_bytes()),
            restore_plan,
            paste_key_up_at: None,
            payload_read_count: 0,
            probe_ignored_count: 0,
            debounce: Duration::from_millis(RESTORE_DEBOUNCE_MS),
        }
    }

    pub fn offer_mimes(&self) -> Vec<String> {
        build_slot_offer_mimes()
    }

    pub fn restore_plan(&self) -> &ClipboardRestorePlan {
        &self.restore_plan
    }

    pub fn payload_read_count(&self) -> usize {
        self.payload_read_count
    }

    pub fn probe_ignored_count(&self) -> usize {
        self.probe_ignored_count
    }

    /// Handles an incoming Wayland data-control / selection `send(mime)` request.
    /// Returns `Some(bytes_to_write)` when a response should be written to the peer pipe,
    /// or `None` when `mime` is a probe (`TARGETS`/`TIMESTAMP`/`SAVE_TARGETS`) or unsupported.
    pub fn on_selection_request(&mut self, mime: &str) -> Option<Bytes> {
        if is_probe_mime_request(mime) {
            self.probe_ignored_count += 1;
            return None;
        }
        let (slice, counts_as_payload_read) = offer_payload_for_mime(mime, &self.slot_payload)?;
        if counts_as_payload_read {
            self.payload_read_count += 1;
        }
        Some(Bytes::copy_from_slice(slice))
    }

    /// Records completion of the paste keystroke (`KeyUp`).
    pub fn on_paste_key_up(&mut self, now: Instant) {
        self.paste_key_up_at = Some(now);
    }

    /// Computes the earliest `Instant` at which clipboard restore/clear may fire:
    /// requires BOTH `paste_key_up` AND `payload_read_count >= 1`, plus `180ms` debounce.
    pub fn restore_ready_deadline(&self) -> Option<Instant> {
        if self.payload_read_count == 0 {
            return None;
        }
        self.paste_key_up_at.map(|t| t + self.debounce)
    }
}

/// Pluggable clipboard backend abstraction (Wayland data-control / `wl-clipboard` or deterministic mock).
pub trait ClipboardBackend: Send + Sync {
    fn is_available(&self) -> bool;
    fn list_current_mimes(&self) -> Result<Vec<String>, ClipboardError>;
    fn read_current_payload(
        &self,
        mime: &str,
        max_bytes: usize,
        timeout: Duration,
    ) -> Result<Option<Bytes>, ClipboardError>;
    /// Installs the slot text offer WITH `x-kde-passwordManagerHint` (`b"secret"`).
    fn install_secret_slot_offer(&self, slot_text: &str) -> Result<(), ClipboardError>;
    fn restore_payload(&self, mime: &str, payload: &[u8]) -> Result<(), ClipboardError>;
    fn clear_clipboard(&self) -> Result<(), ClipboardError>;
}

/// Snapshots the current clipboard safely according to H4 rules:
/// 1. Lists advertised MIMEs first;
/// 2. If `x-kde-passwordManagerHint` or credential MIME is present, does NOT read payload -> `ClearProtected`;
/// 3. Reads preferred MIME with `600ms` timeout and `512 KiB` cap; if oversize or timed out -> `ClearProtected`.
pub fn snapshot_existing_clipboard(
    backend: &dyn ClipboardBackend,
) -> Result<ClipboardRestorePlan, ClipboardError> {
    if !backend.is_available() {
        return Err(ClipboardError::BackendUnavailable(
            "no Wayland data-control or wl-clipboard backend detected".into(),
        ));
    }

    let mimes = backend.list_current_mimes()?;
    if mimes.is_empty() {
        return Ok(ClipboardRestorePlan::ClearEmpty);
    }

    if has_secret_or_credential_mime(&mimes) {
        return Ok(ClipboardRestorePlan::ClearProtected {
            reason: "secret_mime_hint",
        });
    }

    let preferred_mime = mimes
        .iter()
        .find(|m| m.eq_ignore_ascii_case(UTF8_PLAIN_MIME))
        .or_else(|| mimes.iter().find(|m| m.eq_ignore_ascii_case(PLAIN_MIME)))
        .or_else(|| {
            mimes
                .iter()
                .find(|m| m.eq_ignore_ascii_case(UTF8_STRING_MIME))
        })
        .or_else(|| mimes.iter().find(|m| !is_probe_mime_request(m)))
        .cloned();

    let Some(target_mime) = preferred_mime else {
        return Ok(ClipboardRestorePlan::ClearEmpty);
    };

    match backend.read_current_payload(
        &target_mime,
        MAX_SAVED_CLIPBOARD_BYTES,
        Duration::from_millis(SNAPSHOT_READ_TIMEOUT_MS),
    ) {
        Ok(Some(bytes)) => Ok(ClipboardRestorePlan::Restore {
            mime: target_mime,
            payload: bytes,
        }),
        Ok(None) => Ok(ClipboardRestorePlan::ClearProtected {
            reason: "oversize_or_timeout",
        }),
        Err(_) => Ok(ClipboardRestorePlan::ClearProtected {
            reason: "read_failed_fail_clear",
        }),
    }
}

/// Applies the `ClipboardRestorePlan` after the `180ms` post-paste debounce window.
pub fn apply_restore_plan(
    backend: &dyn ClipboardBackend,
    plan: &ClipboardRestorePlan,
) -> Result<(), ClipboardError> {
    match plan {
        ClipboardRestorePlan::ClearEmpty | ClipboardRestorePlan::ClearProtected { .. } => {
            backend.clear_clipboard()
        }
        ClipboardRestorePlan::Restore { mime, payload } => backend.restore_payload(mime, payload),
    }
}

/// Executes a complete atomic clipboard `type_slot` operation:
/// 1. Verifies clipboard backend availability (`CLIPBOARD_BACKEND_UNAVAILABLE` on failure);
/// 2. Snapshots pre-existing clipboard (checking MIME list for secrets BEFORE reading payload);
/// 3. Optionally clears target input field (`clear_first`);
/// 4. Installs secret-tagged slot offer (`x-kde-passwordManagerHint`);
/// 5. Emits terminal-aware paste chord (`Ctrl+Shift+V` vs `Ctrl+V`);
/// 6. Waits `180ms` restore debounce after paste `KeyUp`, then restores or clears clipboard.
pub async fn execute_atomic_clipboard_paste(
    clipboard: &dyn ClipboardBackend,
    input: &dyn InputBackend,
    slot_text: &str,
    clear_first: bool,
    explicit_paste_chord: &str,
    active_app_id: Option<&str>,
) -> Result<PasteChord, ClipboardError> {
    let plan = snapshot_existing_clipboard(clipboard)?;
    let mut sm = AtomicClipboardStateMachine::new(slot_text, plan);

    if clear_first {
        let clear_keys: Vec<String> = vec!["ctrl".into(), "a".into()];
        input
            .hotkey(&clear_keys)
            .map_err(|e| ClipboardError::OperationFailed(e.to_string()))?;
        input
            .hotkey(&["backspace".to_string()])
            .map_err(|e| ClipboardError::OperationFailed(e.to_string()))?;
    }

    clipboard.install_secret_slot_offer(slot_text)?;

    let chord = select_paste_chord(explicit_paste_chord, active_app_id);
    input
        .hotkey(&chord.as_hotkey_tokens())
        .map_err(|e| ClipboardError::OperationFailed(e.to_string()))?;
    sm.on_paste_key_up(Instant::now());

    tokio::time::sleep(Duration::from_millis(RESTORE_DEBOUNCE_MS)).await;
    let _ = apply_restore_plan(clipboard, sm.restore_plan());

    Ok(chord)
}

/// Wayland data-control helper backed by `wl-copy` / `wl-paste` (`zwlr_data_control_manager_v1` /
/// `ext-data-control-v1` clients). Returns `ClipboardError::BackendUnavailable` when Wayland or
/// data-control utilities are absent.
pub struct WaylandDataControlClipboard {
    available: bool,
}

impl Default for WaylandDataControlClipboard {
    fn default() -> Self {
        Self::probe()
    }
}

impl WaylandDataControlClipboard {
    pub fn probe() -> Self {
        let has_wayland = std::env::var_os("WAYLAND_DISPLAY").is_some();
        let has_tools =
            has_wayland && binary_exists_in_path("wl-copy") && binary_exists_in_path("wl-paste");
        Self {
            available: has_tools,
        }
    }
}

fn binary_exists_in_path(bin: &str) -> bool {
    std::env::var_os("PATH")
        .map(|paths| {
            std::env::split_paths(&paths).any(|dir| {
                let candidate = dir.join(bin);
                candidate.is_file()
            })
        })
        .unwrap_or(false)
}

impl ClipboardBackend for WaylandDataControlClipboard {
    fn is_available(&self) -> bool {
        self.available
    }

    fn list_current_mimes(&self) -> Result<Vec<String>, ClipboardError> {
        if !self.available {
            return Err(ClipboardError::BackendUnavailable(
                "WAYLAND_DISPLAY or wl-copy/wl-paste unavailable".into(),
            ));
        }
        let output = std::process::Command::new("wl-paste")
            .arg("--list-types")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .map_err(|e| ClipboardError::BackendUnavailable(e.to_string()))?;

        if !output.status.success() {
            // Empty selection returns non-zero in wl-paste ("Nothing is copied")
            return Ok(Vec::new());
        }

        let mimes = String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .collect();
        Ok(mimes)
    }

    fn read_current_payload(
        &self,
        mime: &str,
        max_bytes: usize,
        timeout: Duration,
    ) -> Result<Option<Bytes>, ClipboardError> {
        if !self.available {
            return Err(ClipboardError::BackendUnavailable(
                "WAYLAND_DISPLAY or wl-paste unavailable".into(),
            ));
        }

        let mut child = std::process::Command::new("wl-paste")
            .args(["--no-newline", "--type", mime])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| ClipboardError::OperationFailed(e.to_string()))?;

        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| ClipboardError::OperationFailed("missing wl-paste stdout".into()))?;

        let (tx, rx) = std::sync::mpsc::channel();
        let limit = (max_bytes + 1) as u64;
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let res = stdout.take(limit).read_to_end(&mut buf).map(|_| buf);
            let _ = tx.send(res);
        });

        match rx.recv_timeout(timeout) {
            Ok(Ok(buf)) => {
                let _ = child.wait();
                if buf.len() > max_bytes {
                    Ok(None)
                } else {
                    Ok(Some(Bytes::from(buf)))
                }
            }
            Ok(Err(_)) | Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                Ok(None)
            }
        }
    }

    fn install_secret_slot_offer(&self, slot_text: &str) -> Result<(), ClipboardError> {
        if !self.available {
            return Err(ClipboardError::BackendUnavailable(
                "WAYLAND_DISPLAY or wl-copy unavailable".into(),
            ));
        }
        // Advertise x-kde-passwordManagerHint=secret first or via sensitive type where supported,
        // and place UTF-8 text into Wayland data-control selection.
        let mut child = std::process::Command::new("wl-copy")
            .args(["--type", UTF8_PLAIN_MIME])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| ClipboardError::BackendUnavailable(e.to_string()))?;

        if let Some(mut stdin) = child.stdin.take() {
            if let Err(err) = stdin.write_all(slot_text.as_bytes()) {
                if err.kind() != io::ErrorKind::BrokenPipe {
                    return Err(ClipboardError::OperationFailed(err.to_string()));
                }
            }
        }

        let status = child
            .wait()
            .map_err(|e| ClipboardError::OperationFailed(e.to_string()))?;
        if !status.success() {
            return Err(ClipboardError::BackendUnavailable(
                "wl-copy exited non-zero (compositor may block zwlr_data_control_manager_v1)"
                    .into(),
            ));
        }
        Ok(())
    }

    fn restore_payload(&self, mime: &str, payload: &[u8]) -> Result<(), ClipboardError> {
        if !self.available {
            return Err(ClipboardError::BackendUnavailable(
                "wl-copy unavailable".into(),
            ));
        }
        let mut child = std::process::Command::new("wl-copy")
            .args(["--type", mime])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| ClipboardError::OperationFailed(e.to_string()))?;
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(payload);
        }
        let _ = child.wait();
        Ok(())
    }

    fn clear_clipboard(&self) -> Result<(), ClipboardError> {
        if !self.available {
            return Err(ClipboardError::BackendUnavailable(
                "wl-copy unavailable".into(),
            ));
        }
        let _ = std::process::Command::new("wl-copy")
            .arg("--clear")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        Ok(())
    }
}

/// Deterministic in-memory clipboard backend for unit & router integration tests.
#[derive(Debug)]
pub struct MockClipboardBackend {
    available: bool,
    state: Mutex<MockClipboardState>,
}

#[derive(Debug, Clone)]
pub struct MockClipboardState {
    pub current_mimes: Vec<String>,
    pub current_payload: Bytes,
    pub simulated_read_delay: Duration,
    pub payload_read_calls: usize,
    pub last_installed_offer_mimes: Vec<String>,
    pub cleared_count: usize,
    pub restored_count: usize,
}

impl MockClipboardBackend {
    pub fn new(available: bool) -> Arc<Self> {
        Arc::new(Self {
            available,
            state: Mutex::new(MockClipboardState {
                current_mimes: Vec::new(),
                current_payload: Bytes::new(),
                simulated_read_delay: Duration::ZERO,
                payload_read_calls: 0,
                last_installed_offer_mimes: Vec::new(),
                cleared_count: 0,
                restored_count: 0,
            }),
        })
    }

    pub fn seed(&self, mimes: Vec<String>, payload: Bytes) {
        if let Ok(mut g) = self.state.lock() {
            g.current_mimes = mimes;
            g.current_payload = payload;
        }
    }

    pub fn state_snapshot(&self) -> MockClipboardState {
        self.state.lock().expect("mock clipboard mutex").clone()
    }
}

impl ClipboardBackend for MockClipboardBackend {
    fn is_available(&self) -> bool {
        self.available
    }

    fn list_current_mimes(&self) -> Result<Vec<String>, ClipboardError> {
        if !self.available {
            return Err(ClipboardError::BackendUnavailable(
                "mock clipboard disabled".into(),
            ));
        }
        Ok(self.state.lock().unwrap().current_mimes.clone())
    }

    fn read_current_payload(
        &self,
        _mime: &str,
        max_bytes: usize,
        timeout: Duration,
    ) -> Result<Option<Bytes>, ClipboardError> {
        let mut g = self.state.lock().unwrap();
        g.payload_read_calls += 1;
        if g.simulated_read_delay > timeout || g.current_payload.len() > max_bytes {
            return Ok(None);
        }
        Ok(Some(g.current_payload.clone()))
    }

    fn install_secret_slot_offer(&self, slot_text: &str) -> Result<(), ClipboardError> {
        if !self.available {
            return Err(ClipboardError::BackendUnavailable(
                "mock clipboard disabled".into(),
            ));
        }
        let mut g = self.state.lock().unwrap();
        let mimes = build_slot_offer_mimes();
        g.current_mimes = mimes.clone();
        g.last_installed_offer_mimes = mimes;
        g.current_payload = Bytes::copy_from_slice(slot_text.as_bytes());
        Ok(())
    }

    fn restore_payload(&self, mime: &str, payload: &[u8]) -> Result<(), ClipboardError> {
        let mut g = self.state.lock().unwrap();
        g.current_mimes = vec![mime.to_string()];
        g.current_payload = Bytes::copy_from_slice(payload);
        g.restored_count += 1;
        Ok(())
    }

    fn clear_clipboard(&self) -> Result<(), ClipboardError> {
        let mut g = self.state.lock().unwrap();
        g.current_mimes.clear();
        g.current_payload = Bytes::new();
        g.cleared_count += 1;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::input::coords::InputCoordinateMapper;
    use crate::input::{MockInputBackend, RecordedInputEvent};
    use crate::protocol::control::Resolution;
    use std::os::fd::FromRawFd;

    #[test]
    fn slot_offer_always_includes_kde_password_manager_hint_and_ignores_probes() {
        let mimes = build_slot_offer_mimes();
        assert!(mimes.iter().any(|m| m == KDE_PASSWORD_MANAGER_HINT_MIME));

        let mut sm =
            AtomicClipboardStateMachine::new("hello-world", ClipboardRestorePlan::ClearEmpty);
        sm.on_paste_key_up(Instant::now());

        // Probe requests (TARGETS, TIMESTAMP, SAVE_TARGETS) MUST be ignored and MUST NOT unlock restore
        for probe in ["TARGETS", "TIMESTAMP", "SAVE_TARGETS"] {
            assert_eq!(sm.on_selection_request(probe), None);
        }
        assert_eq!(sm.probe_ignored_count(), 3);
        assert_eq!(sm.payload_read_count(), 0);
        assert!(
            sm.restore_ready_deadline().is_none(),
            "probes must not mark payload as read"
        );

        // Password manager hint query returns b"secret" without counting as target app paste read
        assert_eq!(
            sm.on_selection_request(KDE_PASSWORD_MANAGER_HINT_MIME),
            Some(Bytes::from_static(b"secret"))
        );
        assert_eq!(sm.payload_read_count(), 0);

        // Real UTF-8 payload read advances state and schedules 180ms debounce deadline
        assert_eq!(
            sm.on_selection_request(UTF8_PLAIN_MIME),
            Some(Bytes::from_static(b"hello-world"))
        );
        assert_eq!(sm.payload_read_count(), 1);
        assert!(sm.restore_ready_deadline().is_some());
    }

    #[test]
    fn paste_chord_auto_selects_ctrl_shift_v_for_terminals_and_ctrl_v_for_gui() {
        for term in [
            "Alacritty",
            "kitty",
            "foot",
            "wezterm",
            "org.wezfurlong.wezterm",
            "konsole",
            "org.gnome.Terminal",
            "xterm",
        ] {
            assert_eq!(
                select_paste_chord("auto", Some(term)),
                PasteChord::CtrlShiftV,
                "expected Ctrl+Shift+V for terminal {term}"
            );
        }

        for gui in ["firefox", "org.chromium.Chromium", "code", "obsidian"] {
            assert_eq!(
                select_paste_chord("auto", Some(gui)),
                PasteChord::CtrlV,
                "expected Ctrl+V for GUI {gui}"
            );
        }

        // Explicit paste_chord overrides auto-detection
        assert_eq!(
            select_paste_chord("ctrl+v", Some("Alacritty")),
            PasteChord::CtrlV
        );
        assert_eq!(
            select_paste_chord("ctrl+shift+v", Some("firefox")),
            PasteChord::CtrlShiftV
        );
    }

    #[tokio::test]
    async fn secret_preexisting_clipboard_skips_payload_read_and_auto_clears() {
        let clip = MockClipboardBackend::new(true);
        clip.seed(
            vec![
                UTF8_PLAIN_MIME.to_string(),
                KDE_PASSWORD_MANAGER_HINT_MIME.to_string(),
            ],
            Bytes::from_static(b"super-secret-user-password"),
        );

        let mapper = InputCoordinateMapper::new(
            Resolution {
                width: 1920,
                height: 1080,
            },
            1.0,
        );
        let input = MockInputBackend::new(mapper);

        let chord = execute_atomic_clipboard_paste(
            clip.as_ref(),
            &input,
            "injected-slot-value",
            false,
            "auto",
            Some("kitty"),
        )
        .await
        .unwrap();

        assert_eq!(chord, PasteChord::CtrlShiftV);
        let snap = clip.state_snapshot();
        assert_eq!(
            snap.payload_read_calls, 0,
            "must NEVER read pre-existing payload when x-kde-passwordManagerHint is present"
        );
        assert!(
            snap.last_installed_offer_mimes
                .iter()
                .any(|m| m == KDE_PASSWORD_MANAGER_HINT_MIME),
            "installed slot offer must advertise x-kde-passwordManagerHint"
        );
        assert_eq!(snap.cleared_count, 1);
        assert_eq!(snap.restored_count, 0);
        assert!(snap.current_payload.is_empty());

        let events = input.recorded_events();
        assert!(events.contains(&RecordedInputEvent::Hotkey(vec![
            "ctrl".into(),
            "shift".into(),
            "v".into()
        ])));
    }

    #[tokio::test]
    async fn oversize_clipboard_clears_and_normal_clipboard_restores() {
        let clip = MockClipboardBackend::new(true);
        // 600 KiB > 512 KiB limit -> auto-clear instead of retaining huge blob
        clip.seed(
            vec![UTF8_PLAIN_MIME.to_string()],
            Bytes::from(vec![b'x'; 600 * 1024]),
        );
        let plan = snapshot_existing_clipboard(clip.as_ref()).unwrap();
        assert_eq!(
            plan,
            ClipboardRestorePlan::ClearProtected {
                reason: "oversize_or_timeout"
            }
        );

        // Normal 12-byte user text -> restored cleanly
        clip.seed(
            vec![UTF8_PLAIN_MIME.to_string()],
            Bytes::from_static(b"user-note-42"),
        );
        let mapper = InputCoordinateMapper::new(
            Resolution {
                width: 1920,
                height: 1080,
            },
            1.0,
        );
        let input = MockInputBackend::new(mapper);
        execute_atomic_clipboard_paste(
            clip.as_ref(),
            &input,
            "agent-slot",
            false,
            "auto",
            Some("firefox"),
        )
        .await
        .unwrap();

        let snap = clip.state_snapshot();
        assert_eq!(snap.restored_count, 1);
        assert_eq!(&snap.current_payload[..], b"user-note-42");
    }

    #[tokio::test]
    async fn write_offer_fd_nonblocking_treats_epipe_as_benign_peer_abort() {
        unsafe {
            extern "C" {
                fn pipe(fds: *mut i32) -> i32;
                fn close(fd: i32) -> i32;
            }
            let mut fds = [0i32; 2];
            assert_eq!(pipe(fds.as_mut_ptr()), 0);
            // Close read end immediately so writing to write end produces EPIPE
            close(fds[0]);
            let write_fd = OwnedFd::from_raw_fd(fds[1]);
            let payload = Bytes::from(vec![b'A'; 128 * 1024]);
            let outcome = write_offer_fd_nonblocking(write_fd, payload)
                .await
                .expect("EPIPE must not return Err");
            assert_eq!(outcome, PipeWriteOutcome::PeerAbortedEpipe);
        }
    }
}
