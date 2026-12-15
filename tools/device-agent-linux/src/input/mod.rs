pub mod coords;
pub mod keymap;
pub mod uinput_evdev;
pub mod wayland_eis;
pub mod x11_xtest;

use crate::input::coords::InputCoordinateMapper;
use crate::input::keymap::key_name_to_evdev;
use crate::protocol::binary::{FastInputAction, FastInputPayload};
use crate::protocol::control::{now_ms, ActionStep};
use anyhow::Result;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::Duration;

/// Physical human input intervention event reported by an `InputBackend`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HumanIntervention {
    pub reason: String,
    pub cooldown_ms: u64,
    pub occurred_at_ms: u64,
}

/// Recorded input event used by `MockInputBackend` for deterministic tests.
#[derive(Debug, Clone, PartialEq)]
pub enum RecordedInputEvent {
    FastInput {
        action: FastInputAction,
        payload: FastInputPayload,
    },
    ActionStep(ActionStep),
    TypeText(String),
    Hotkey(Vec<String>),
    ReleaseAllKeys,
}

/// Trait implemented by all persistent low-latency Linux input backends.
pub trait InputBackend: Send + Sync {
    fn backend_name(&self) -> &'static str;
    fn coordinate_mapper(&self) -> InputCoordinateMapper;
    fn inject_fast_input(&self, action: FastInputAction, payload: FastInputPayload) -> Result<()>;
    fn execute_step(&self, step: &ActionStep) -> Result<()>;
    fn type_text(&self, text: &str) -> Result<()>;
    fn hotkey(&self, keys: &[String]) -> Result<()>;
    fn release_all_keys(&self) -> Result<()>;

    fn last_human_input_ms(&self) -> u64 {
        0
    }

    fn last_human_intervention(&self) -> Option<HumanIntervention> {
        let ts = self.last_human_input_ms();
        if ts > 0 {
            Some(HumanIntervention {
                reason: "physical_input".into(),
                cooldown_ms: 5_000,
                occurred_at_ms: ts,
            })
        } else {
            None
        }
    }
}

/// Shared `ActionStep` execution helper used by native Linux input backends.
pub(crate) fn execute_step_default<B: InputBackend + ?Sized>(
    backend: &B,
    step: &ActionStep,
) -> Result<()> {
    match step {
        ActionStep::Pointer {
            action,
            x,
            y,
            to_x,
            to_y,
            delta_y,
            duration_ms,
            ..
        } => {
            let nx = x.unwrap_or(500.0).clamp(0.0, 1000.0);
            let ny = y.unwrap_or(500.0).clamp(0.0, 1000.0);
            let x_tenths = (nx * 10.0).round().clamp(0.0, 10_000.0) as u16;
            let y_tenths = (ny * 10.0).round().clamp(0.0, 10_000.0) as u16;

            let make_payload = |xt: u16, yt: u16, code: u16, dy: i32| FastInputPayload {
                x_tenths: xt,
                y_tenths: yt,
                code,
                modifiers: 0,
                delta_x: 0,
                delta_y: dy,
            };

            match action.to_ascii_lowercase().as_str() {
                "move" => {
                    backend.inject_fast_input(
                        FastInputAction::PointerMove,
                        make_payload(x_tenths, y_tenths, 0, 0),
                    )?;
                }
                "click" | "left_click" | "tap" => {
                    let p = make_payload(x_tenths, y_tenths, 1, 0);
                    backend.inject_fast_input(FastInputAction::PointerMove, p)?;
                    backend.inject_fast_input(FastInputAction::PointerDown, p)?;
                    std::thread::sleep(Duration::from_millis(duration_ms.unwrap_or(20).min(500)));
                    backend.inject_fast_input(FastInputAction::PointerUp, p)?;
                }
                "double_click" => {
                    let p = make_payload(x_tenths, y_tenths, 1, 0);
                    backend.inject_fast_input(FastInputAction::PointerMove, p)?;
                    for _ in 0..2 {
                        backend.inject_fast_input(FastInputAction::PointerDown, p)?;
                        std::thread::sleep(Duration::from_millis(20));
                        backend.inject_fast_input(FastInputAction::PointerUp, p)?;
                        std::thread::sleep(Duration::from_millis(45));
                    }
                }
                "right_click" => {
                    let p = make_payload(x_tenths, y_tenths, 3, 0);
                    backend.inject_fast_input(FastInputAction::PointerMove, p)?;
                    backend.inject_fast_input(FastInputAction::PointerDown, p)?;
                    std::thread::sleep(Duration::from_millis(20));
                    backend.inject_fast_input(FastInputAction::PointerUp, p)?;
                }
                "middle_click" => {
                    let p = make_payload(x_tenths, y_tenths, 2, 0);
                    backend.inject_fast_input(FastInputAction::PointerMove, p)?;
                    backend.inject_fast_input(FastInputAction::PointerDown, p)?;
                    std::thread::sleep(Duration::from_millis(20));
                    backend.inject_fast_input(FastInputAction::PointerUp, p)?;
                }
                "down" | "mouse_down" => {
                    let p = make_payload(x_tenths, y_tenths, 1, 0);
                    backend.inject_fast_input(FastInputAction::PointerMove, p)?;
                    backend.inject_fast_input(FastInputAction::PointerDown, p)?;
                }
                "up" | "mouse_up" => {
                    let p = make_payload(x_tenths, y_tenths, 1, 0);
                    backend.inject_fast_input(FastInputAction::PointerUp, p)?;
                }
                "drag" => {
                    let end_x = to_x.unwrap_or(nx).clamp(0.0, 1000.0);
                    let end_y = to_y.unwrap_or(ny).clamp(0.0, 1000.0);
                    let p_start = make_payload(x_tenths, y_tenths, 1, 0);
                    backend.inject_fast_input(FastInputAction::PointerMove, p_start)?;
                    backend.inject_fast_input(FastInputAction::PointerDown, p_start)?;
                    let steps = 10u32;
                    let total_ms = duration_ms.unwrap_or(180).clamp(20, 2_000);
                    let sleep_ms = (total_ms / steps as u64).max(1);
                    for i in 1..=steps {
                        let t = (i as f64) / (steps as f64);
                        let cx = nx + (end_x - nx) * t;
                        let cy = ny + (end_y - ny) * t;
                        let xt = (cx * 10.0).round().clamp(0.0, 10_000.0) as u16;
                        let yt = (cy * 10.0).round().clamp(0.0, 10_000.0) as u16;
                        backend.inject_fast_input(
                            FastInputAction::PointerMove,
                            make_payload(xt, yt, 1, 0),
                        )?;
                        std::thread::sleep(Duration::from_millis(sleep_ms));
                    }
                    let end_xt = (end_x * 10.0).round().clamp(0.0, 10_000.0) as u16;
                    let end_yt = (end_y * 10.0).round().clamp(0.0, 10_000.0) as u16;
                    backend.inject_fast_input(
                        FastInputAction::PointerUp,
                        make_payload(end_xt, end_yt, 1, 0),
                    )?;
                }
                "scroll" | "wheel" => {
                    let dy = delta_y.unwrap_or(-120.0).round() as i32;
                    let p = make_payload(x_tenths, y_tenths, 0, dy);
                    backend.inject_fast_input(FastInputAction::PointerMove, p)?;
                    backend.inject_fast_input(FastInputAction::Wheel, p)?;
                }
                other => {
                    tracing::debug!(action = other, "ignoring unsupported pointer action");
                }
            }
            Ok(())
        }
        ActionStep::Keyboard {
            action,
            key,
            keys,
            text,
            hold_ms,
        } => {
            match action.to_ascii_lowercase().as_str() {
                "type" | "text" | "type_text" => {
                    if let Some(ref s) = text {
                        backend.type_text(s)?;
                    }
                }
                "hotkey" | "combo" => {
                    if let Some(ref k) = keys {
                        backend.hotkey(k)?;
                    } else if let Some(ref k) = key {
                        let split: Vec<String> =
                            k.split('+').map(|s| s.trim().to_string()).collect();
                        backend.hotkey(&split)?;
                    }
                }
                "press" | "tap" | "key" => {
                    if let Some(ref k) = key {
                        if let Some(code) = key_name_to_evdev(k) {
                            let p = FastInputPayload {
                                x_tenths: 0,
                                y_tenths: 0,
                                code,
                                modifiers: 0,
                                delta_x: 0,
                                delta_y: 0,
                            };
                            backend.inject_fast_input(FastInputAction::KeyDown, p)?;
                            std::thread::sleep(Duration::from_millis(
                                hold_ms.unwrap_or(20).min(2_000),
                            ));
                            backend.inject_fast_input(FastInputAction::KeyUp, p)?;
                        }
                    }
                }
                "down" | "key_down" => {
                    if let Some(ref k) = key {
                        if let Some(code) = key_name_to_evdev(k) {
                            let p = FastInputPayload {
                                x_tenths: 0,
                                y_tenths: 0,
                                code,
                                modifiers: 0,
                                delta_x: 0,
                                delta_y: 0,
                            };
                            backend.inject_fast_input(FastInputAction::KeyDown, p)?;
                        }
                    }
                }
                "up" | "key_up" => {
                    if let Some(ref k) = key {
                        if let Some(code) = key_name_to_evdev(k) {
                            let p = FastInputPayload {
                                x_tenths: 0,
                                y_tenths: 0,
                                code,
                                modifiers: 0,
                                delta_x: 0,
                                delta_y: 0,
                            };
                            backend.inject_fast_input(FastInputAction::KeyUp, p)?;
                        }
                    }
                }
                "release_all" => {
                    backend.release_all_keys()?;
                }
                other => {
                    tracing::debug!(action = other, "ignoring unsupported keyboard action");
                }
            }
            Ok(())
        }
        ActionStep::System { action, .. } => {
            if action.eq_ignore_ascii_case("sleep") {
                std::thread::sleep(Duration::from_millis(200));
            } else if action.eq_ignore_ascii_case("release_all_keys") {
                backend.release_all_keys()?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

/// Deterministic mock input backend (`--backend mock`) recording every injected
/// fast-input packet, control-plane action step, key release, and simulated human intervention.
pub struct MockInputBackend {
    mapper: InputCoordinateMapper,
    events: Mutex<Vec<RecordedInputEvent>>,
    release_all_calls: AtomicU32,
    human_intervention: Mutex<Option<HumanIntervention>>,
}

impl MockInputBackend {
    pub fn new(mapper: InputCoordinateMapper) -> Self {
        Self {
            mapper,
            events: Mutex::new(Vec::new()),
            release_all_calls: AtomicU32::new(0),
            human_intervention: Mutex::new(None),
        }
    }

    pub fn recorded_events(&self) -> Vec<RecordedInputEvent> {
        self.events.lock().map(|g| g.clone()).unwrap_or_default()
    }

    pub fn clear_recorded(&self) {
        if let Ok(mut g) = self.events.lock() {
            g.clear();
        }
    }

    pub fn release_all_keys_count(&self) -> u32 {
        self.release_all_calls.load(Ordering::Relaxed)
    }

    /// Simulates a physical human intervention event (useful for router integration tests).
    pub fn simulate_human_intervention(&self, reason: impl Into<String>, cooldown_ms: u64) {
        if let Ok(mut g) = self.human_intervention.lock() {
            *g = Some(HumanIntervention {
                reason: reason.into(),
                cooldown_ms,
                occurred_at_ms: now_ms().max(1),
            });
        }
    }
}

impl InputBackend for MockInputBackend {
    fn backend_name(&self) -> &'static str {
        "mock-input"
    }

    fn coordinate_mapper(&self) -> InputCoordinateMapper {
        self.mapper
    }

    fn inject_fast_input(&self, action: FastInputAction, payload: FastInputPayload) -> Result<()> {
        if let Ok(mut g) = self.events.lock() {
            g.push(RecordedInputEvent::FastInput { action, payload });
        }
        Ok(())
    }

    fn execute_step(&self, step: &ActionStep) -> Result<()> {
        if let Ok(mut g) = self.events.lock() {
            g.push(RecordedInputEvent::ActionStep(step.clone()));
        }
        Ok(())
    }

    fn type_text(&self, text: &str) -> Result<()> {
        if let Ok(mut g) = self.events.lock() {
            g.push(RecordedInputEvent::TypeText(text.to_string()));
        }
        Ok(())
    }

    fn hotkey(&self, keys: &[String]) -> Result<()> {
        if let Ok(mut g) = self.events.lock() {
            g.push(RecordedInputEvent::Hotkey(keys.to_vec()));
        }
        Ok(())
    }

    fn release_all_keys(&self) -> Result<()> {
        self.release_all_calls.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut g) = self.events.lock() {
            g.push(RecordedInputEvent::ReleaseAllKeys);
        }
        Ok(())
    }

    fn last_human_input_ms(&self) -> u64 {
        self.human_intervention
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|h| h.occurred_at_ms))
            .unwrap_or(0)
    }

    fn last_human_intervention(&self) -> Option<HumanIntervention> {
        self.human_intervention.lock().ok().and_then(|g| g.clone())
    }
}
