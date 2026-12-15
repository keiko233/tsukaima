//! X11 XTest persistent input backend + `query_pointer` drift detection for `human.intervened`
//! (pure Rust `x11rb`, enabled by default).

use crate::input::coords::InputCoordinateMapper;
use crate::input::keymap::{evdev_codes, lookup_key_name, text_to_keystrokes};
use crate::input::{execute_step_default, HumanIntervention, InputBackend};
use crate::protocol::binary::{FastInputAction, FastInputPayload};
use crate::protocol::control::{now_ms, ActionStep};
use anyhow::Result;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[cfg(feature = "x11")]
pub struct X11XTestBackend {
    conn: Mutex<x11rb::rust_connection::RustConnection>,
    root: u32,
    mapper: InputCoordinateMapper,
    /// Maps X11 keysym -> `(x11_keycode, needs_shift)`.
    keysym_map: HashMap<u32, (u8, bool)>,
    held_x11_keycodes: Mutex<HashSet<u8>>,
    last_injected_pos: Arc<Mutex<Option<(i16, i16)>>>,
    last_injected_ms: Arc<AtomicU64>,
    last_human_input_ms: Arc<AtomicU64>,
    stop_flag: Arc<AtomicBool>,
}

#[cfg(feature = "x11")]
impl X11XTestBackend {
    pub fn connect(mapper: InputCoordinateMapper) -> Result<Self> {
        use x11rb::connection::Connection;
        use x11rb::protocol::xproto::ConnectionExt;

        let (conn, screen_num) = x11rb::connect(None)?;
        let setup = conn.setup();
        let root = setup.roots[screen_num].root;
        let min_kc = setup.min_keycode;
        let max_kc = setup.max_keycode;
        let count = max_kc.saturating_sub(min_kc).saturating_add(1);

        let mut keysym_map = HashMap::new();
        if let Ok(cookie) = conn.get_keyboard_mapping(min_kc, count) {
            if let Ok(reply) = cookie.reply() {
                let per_kc = reply.keysyms_per_keycode as usize;
                if per_kc > 0 {
                    for (idx, chunk) in reply.keysyms.chunks(per_kc).enumerate() {
                        let kc = min_kc.saturating_add(idx as u8);
                        if let Some(&sym0) = chunk.first() {
                            if sym0 != 0 {
                                keysym_map.entry(sym0).or_insert((kc, false));
                            }
                        }
                        if let Some(&sym1) = chunk.get(1) {
                            if sym1 != 0 {
                                keysym_map.entry(sym1).or_insert((kc, true));
                            }
                        }
                    }
                }
            }
        }

        let last_injected_pos = Arc::new(Mutex::new(None));
        let last_injected_ms = Arc::new(AtomicU64::new(0));
        let last_human_input_ms = Arc::new(AtomicU64::new(0));
        let stop_flag = Arc::new(AtomicBool::new(false));

        spawn_pointer_drift_monitor(
            Arc::clone(&last_injected_pos),
            Arc::clone(&last_injected_ms),
            Arc::clone(&last_human_input_ms),
            Arc::clone(&stop_flag),
        );

        Ok(Self {
            conn: Mutex::new(conn),
            root,
            mapper,
            keysym_map,
            held_x11_keycodes: Mutex::new(HashSet::new()),
            last_injected_pos,
            last_injected_ms,
            last_human_input_ms,
            stop_flag,
        })
    }

    fn resolve_x11_keycode(&self, evdev_code: u16, x11_keysym: u32, default_shift: bool) -> (u8, bool) {
        if let Some(&(kc, shift)) = self.keysym_map.get(&x11_keysym) {
            return (kc, shift);
        }
        // Standard Linux evdev -> X11 keycode offset is +8.
        let kc = evdev_code.saturating_add(8).min(255) as u8;
        (kc, default_shift)
    }

    fn emit_x11_key(&self, keycode: u8, pressed: bool) -> Result<()> {
        use x11rb::connection::Connection;
        use x11rb::protocol::xtest::ConnectionExt;

        if let Ok(mut held) = self.held_x11_keycodes.lock() {
            if pressed {
                held.insert(keycode);
            } else {
                held.remove(&keycode);
            }
        }
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("X11 XTest connection mutex poisoned"))?;
        let ev_type = if pressed { 2u8 } else { 3u8 };
        conn.xtest_fake_input(ev_type, keycode, 0, self.root, 0, 0, 0)?;
        conn.flush()?;
        Ok(())
    }

    fn record_injected_pointer(&self, px: i16, py: i16) {
        if let Ok(mut g) = self.last_injected_pos.lock() {
            *g = Some((px, py));
        }
        self.last_injected_ms.store(now_ms(), Ordering::Relaxed);
    }
}

#[cfg(feature = "x11")]
impl Drop for X11XTestBackend {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
    }
}

#[cfg(feature = "x11")]
fn spawn_pointer_drift_monitor(
    last_injected_pos: Arc<Mutex<Option<(i16, i16)>>>,
    last_injected_ms: Arc<AtomicU64>,
    last_human_input_ms: Arc<AtomicU64>,
    stop_flag: Arc<AtomicBool>,
) {
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::ConnectionExt;

    let _ = std::thread::Builder::new()
        .name("tsukaima-x11-drift-monitor".into())
        .spawn(move || {
            let Ok((conn, screen_num)) = x11rb::connect(None) else {
                return;
            };
            let root = conn.setup().roots[screen_num].root;
            let mut prev_pos: Option<(i16, i16)> = None;

            while !stop_flag.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(100));
                if let Ok(cookie) = conn.query_pointer(root) {
                    if let Ok(reply) = cookie.reply() {
                        let cur = (reply.root_x, reply.root_y);
                        let now = now_ms();
                        let since_inject = now.saturating_sub(last_injected_ms.load(Ordering::Relaxed));
                        if since_inject > 250 {
                            let baseline = last_injected_pos
                                .lock()
                                .ok()
                                .and_then(|g| *g)
                                .or(prev_pos);
                            if let Some((bx, by)) = baseline {
                                let dx = (cur.0 as i32 - bx as i32).abs();
                                let dy = (cur.1 as i32 - by as i32).abs();
                                if dx > 12 || dy > 12 {
                                    last_human_input_ms.store(now, Ordering::Relaxed);
                                    if let Ok(mut g) = last_injected_pos.lock() {
                                        *g = Some(cur);
                                    }
                                }
                            }
                        }
                        prev_pos = Some(cur);
                    }
                }
            }
        });
}

#[cfg(feature = "x11")]
impl InputBackend for X11XTestBackend {
    fn backend_name(&self) -> &'static str {
        "x11-xtest"
    }

    fn coordinate_mapper(&self) -> InputCoordinateMapper {
        self.mapper
    }

    fn inject_fast_input(&self, action: FastInputAction, payload: FastInputPayload) -> Result<()> {
        use x11rb::connection::Connection;
        use x11rb::protocol::xtest::ConnectionExt;

        let (px, py) = self
            .mapper
            .normalized_to_physical(payload.normalized_x(), payload.normalized_y());
        let px16 = px as i16;
        let py16 = py as i16;

        match action {
            FastInputAction::PointerMove => {
                let conn = self
                    .conn
                    .lock()
                    .map_err(|_| anyhow::anyhow!("X11 XTest connection mutex poisoned"))?;
                conn.xtest_fake_input(6, 0, 0, self.root, px16, py16, 0)?;
                conn.flush()?;
                self.record_injected_pointer(px16, py16);
            }
            FastInputAction::PointerDown => {
                let btn = payload.code.clamp(1, 5) as u8;
                let conn = self
                    .conn
                    .lock()
                    .map_err(|_| anyhow::anyhow!("X11 XTest connection mutex poisoned"))?;
                conn.xtest_fake_input(6, 0, 0, self.root, px16, py16, 0)?;
                conn.xtest_fake_input(4, btn, 0, self.root, px16, py16, 0)?;
                conn.flush()?;
                self.record_injected_pointer(px16, py16);
            }
            FastInputAction::PointerUp => {
                let btn = payload.code.clamp(1, 5) as u8;
                let conn = self
                    .conn
                    .lock()
                    .map_err(|_| anyhow::anyhow!("X11 XTest connection mutex poisoned"))?;
                conn.xtest_fake_input(5, btn, 0, self.root, px16, py16, 0)?;
                conn.flush()?;
            }
            FastInputAction::Wheel => {
                let conn = self
                    .conn
                    .lock()
                    .map_err(|_| anyhow::anyhow!("X11 XTest connection mutex poisoned"))?;
                if payload.delta_y != 0 {
                    // X11 wheel buttons: 4=scroll up, 5=scroll down
                    let btn = if payload.delta_y > 0 { 4u8 } else { 5u8 };
                    conn.xtest_fake_input(4, btn, 0, self.root, px16, py16, 0)?;
                    conn.xtest_fake_input(5, btn, 0, self.root, px16, py16, 0)?;
                }
                if payload.delta_x != 0 {
                    // X11 horizontal wheel buttons: 6=scroll left, 7=scroll right
                    let btn = if payload.delta_x < 0 { 6u8 } else { 7u8 };
                    conn.xtest_fake_input(4, btn, 0, self.root, px16, py16, 0)?;
                    conn.xtest_fake_input(5, btn, 0, self.root, px16, py16, 0)?;
                }
                conn.flush()?;
            }
            FastInputAction::KeyDown => {
                let keycode = payload.code.saturating_add(8).min(255) as u8;
                self.emit_x11_key(keycode, true)?;
            }
            FastInputAction::KeyUp => {
                let keycode = payload.code.saturating_add(8).min(255) as u8;
                self.emit_x11_key(keycode, false)?;
            }
        }
        Ok(())
    }

    fn execute_step(&self, step: &ActionStep) -> Result<()> {
        execute_step_default(self, step)
    }

    fn type_text(&self, text: &str) -> Result<()> {
        let shift_kc = (evdev_codes::KEY_LEFTSHIFT + 8) as u8;
        for ks in text_to_keystrokes(text) {
            let (kc, need_shift) = self.resolve_x11_keycode(ks.evdev_code, ks.x11_keysym, ks.shift);
            if need_shift {
                self.emit_x11_key(shift_kc, true)?;
            }
            self.emit_x11_key(kc, true)?;
            std::thread::sleep(Duration::from_millis(8));
            self.emit_x11_key(kc, false)?;
            if need_shift {
                self.emit_x11_key(shift_kc, false)?;
            }
            std::thread::sleep(Duration::from_millis(6));
        }
        Ok(())
    }

    fn hotkey(&self, keys: &[String]) -> Result<()> {
        let keycodes: Vec<u8> = keys
            .iter()
            .filter_map(|k| {
                let ks = lookup_key_name(k)?;
                Some(self.resolve_x11_keycode(ks.evdev_code, ks.x11_keysym, ks.shift).0)
            })
            .collect();
        if keycodes.is_empty() {
            return Ok(());
        }
        for &kc in &keycodes {
            self.emit_x11_key(kc, true)?;
            std::thread::sleep(Duration::from_millis(8));
        }
        std::thread::sleep(Duration::from_millis(20));
        for &kc in keycodes.iter().rev() {
            self.emit_x11_key(kc, false)?;
            std::thread::sleep(Duration::from_millis(6));
        }
        Ok(())
    }

    fn release_all_keys(&self) -> Result<()> {
        let to_release: Vec<u8> = {
            let mut held = self
                .held_x11_keycodes
                .lock()
                .map_err(|_| anyhow::anyhow!("held_x11_keycodes mutex poisoned"))?;
            let mut all: Vec<u8> = held.drain().collect();
            for m in evdev_codes::COMMON_MODIFIERS {
                let kc = (m + 8) as u8;
                if !all.contains(&kc) {
                    all.push(kc);
                }
            }
            all
        };
        for kc in to_release {
            let _ = self.emit_x11_key(kc, false);
        }
        Ok(())
    }

    fn last_human_input_ms(&self) -> u64 {
        self.last_human_input_ms.load(Ordering::Relaxed)
    }

    fn last_human_intervention(&self) -> Option<HumanIntervention> {
        let ts = self.last_human_input_ms();
        if ts > 0 {
            Some(HumanIntervention {
                reason: "x11_pointer_drift".into(),
                cooldown_ms: 5_000,
                occurred_at_ms: ts,
            })
        } else {
            None
        }
    }
}

#[cfg(not(feature = "x11"))]
pub struct X11XTestBackend;

#[cfg(not(feature = "x11"))]
impl X11XTestBackend {
    pub fn connect(_mapper: InputCoordinateMapper) -> Result<Self> {
        anyhow::bail!("x11-xtest input backend is not compiled in; rebuild with `--features x11`")
    }
}

#[cfg(not(feature = "x11"))]
impl InputBackend for X11XTestBackend {
    fn backend_name(&self) -> &'static str {
        "x11-xtest"
    }

    fn coordinate_mapper(&self) -> InputCoordinateMapper {
        unreachable!()
    }

    fn inject_fast_input(&self, _action: FastInputAction, _payload: FastInputPayload) -> Result<()> {
        anyhow::bail!("x11-xtest input backend is not compiled in")
    }

    fn execute_step(&self, _step: &ActionStep) -> Result<()> {
        anyhow::bail!("x11-xtest input backend is not compiled in")
    }

    fn type_text(&self, _text: &str) -> Result<()> {
        anyhow::bail!("x11-xtest input backend is not compiled in")
    }

    fn hotkey(&self, _keys: &[String]) -> Result<()> {
        anyhow::bail!("x11-xtest input backend is not compiled in")
    }

    fn release_all_keys(&self) -> Result<()> {
        Ok(())
    }
}

/// Backward-compatible type alias.
pub type X11XTestInput = X11XTestBackend;
