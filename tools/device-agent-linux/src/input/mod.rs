pub mod clipboard_atomic;
pub mod coords;
pub mod cursor_probe;
pub mod keymap;
pub mod preempt;
pub mod uinput_evdev;
pub mod wayland_eis;
pub mod x11_xtest;

use crate::input::coords::InputCoordinateMapper;
use crate::input::keymap::key_name_to_evdev;
use crate::input::preempt::PreemptCoordinator;
use crate::protocol::binary::{FastInputAction, FastInputPayload};
use crate::protocol::control::{now_ms, ActionStep};
use anyhow::Result;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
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

    fn set_preempt_coordinator(&self, _preempt: Arc<PreemptCoordinator>) {}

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

fn sleep_if_positive(duration_ms: Option<u64>, max_ms: u64) {
    if let Some(ms) = duration_ms.filter(|ms| *ms > 0) {
        std::thread::sleep(Duration::from_millis(ms.min(max_ms)));
    }
}

fn interpolated_drag<B: InputBackend + ?Sized>(
    backend: &B,
    start_x: f64,
    start_y: f64,
    end_x: f64,
    end_y: f64,
    total_ms: u64,
) -> Result<()> {
    let make_payload = |xt: u16, yt: u16| FastInputPayload {
        x_tenths: xt,
        y_tenths: yt,
        code: 1,
        modifiers: 0,
        delta_x: 0,
        delta_y: 0,
    };

    let start_xt = (start_x * 10.0).round().clamp(0.0, 10_000.0) as u16;
    let start_yt = (start_y * 10.0).round().clamp(0.0, 10_000.0) as u16;
    let start = make_payload(start_xt, start_yt);
    backend.inject_fast_input(FastInputAction::PointerMove, start)?;
    backend.inject_fast_input(FastInputAction::PointerDown, start)?;
    if total_ms >= 50 {
        std::thread::sleep(Duration::from_millis(25));
    }

    let steps = 10u32;
    let step_ms = (total_ms / steps as u64).max(1);
    for step in 1..=steps {
        let progress = step as f64 / steps as f64;
        let current_x = start_x + (end_x - start_x) * progress;
        let current_y = start_y + (end_y - start_y) * progress;
        let xt = (current_x * 10.0).round().clamp(0.0, 10_000.0) as u16;
        let yt = (current_y * 10.0).round().clamp(0.0, 10_000.0) as u16;
        backend.inject_fast_input(FastInputAction::PointerMove, make_payload(xt, yt))?;
        std::thread::sleep(Duration::from_millis(step_ms));
    }

    if total_ms >= 50 {
        std::thread::sleep(Duration::from_millis(30));
    }
    let end_xt = (end_x * 10.0).round().clamp(0.0, 10_000.0) as u16;
    let end_yt = (end_y * 10.0).round().clamp(0.0, 10_000.0) as u16;
    backend.inject_fast_input(FastInputAction::PointerUp, make_payload(end_xt, end_yt))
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
                    sleep_if_positive(*duration_ms, 2_000);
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
                    interpolated_drag(
                        backend,
                        nx,
                        ny,
                        end_x,
                        end_y,
                        duration_ms.unwrap_or(180).clamp(20, 2_000),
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
        ActionStep::Touch {
            action,
            x,
            y,
            to_x,
            to_y,
            duration_ms,
            ..
        } => {
            let nx = x.unwrap_or(500.0).clamp(0.0, 1000.0);
            let ny = y.unwrap_or(500.0).clamp(0.0, 1000.0);
            let x_tenths = (nx * 10.0).round().clamp(0.0, 10_000.0) as u16;
            let y_tenths = (ny * 10.0).round().clamp(0.0, 10_000.0) as u16;

            let make_payload = |xt: u16, yt: u16, code: u16| FastInputPayload {
                x_tenths: xt,
                y_tenths: yt,
                code,
                modifiers: 0,
                delta_x: 0,
                delta_y: 0,
            };

            match action.to_ascii_lowercase().as_str() {
                "tap" | "click" => {
                    let p = make_payload(x_tenths, y_tenths, 1);
                    backend.inject_fast_input(FastInputAction::PointerMove, p)?;
                    backend.inject_fast_input(FastInputAction::PointerDown, p)?;
                    std::thread::sleep(Duration::from_millis(duration_ms.unwrap_or(20).min(500)));
                    backend.inject_fast_input(FastInputAction::PointerUp, p)?;
                }
                "long_press" => {
                    let p = make_payload(x_tenths, y_tenths, 1);
                    backend.inject_fast_input(FastInputAction::PointerMove, p)?;
                    backend.inject_fast_input(FastInputAction::PointerDown, p)?;
                    std::thread::sleep(Duration::from_millis(
                        duration_ms.unwrap_or(650).clamp(20, 5_000),
                    ));
                    backend.inject_fast_input(FastInputAction::PointerUp, p)?;
                }
                "down" => {
                    let p = make_payload(x_tenths, y_tenths, 1);
                    backend.inject_fast_input(FastInputAction::PointerMove, p)?;
                    backend.inject_fast_input(FastInputAction::PointerDown, p)?;
                }
                "up" => {
                    let p = make_payload(x_tenths, y_tenths, 1);
                    backend.inject_fast_input(FastInputAction::PointerUp, p)?;
                }
                "move" => {
                    backend.inject_fast_input(
                        FastInputAction::PointerMove,
                        make_payload(x_tenths, y_tenths, 0),
                    )?;
                    sleep_if_positive(*duration_ms, 2_000);
                }
                "swipe" | "drag" => {
                    let end_x = to_x.unwrap_or(nx).clamp(0.0, 1000.0);
                    let end_y = to_y.unwrap_or(ny).clamp(0.0, 1000.0);
                    interpolated_drag(
                        backend,
                        nx,
                        ny,
                        end_x,
                        end_y,
                        duration_ms.unwrap_or(180).clamp(20, 2_000),
                    )?;
                }
                other => {
                    tracing::debug!(action = other, "ignoring unsupported touch action");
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
    preempt: Mutex<Option<Arc<PreemptCoordinator>>>,
}

impl MockInputBackend {
    pub fn new(mapper: InputCoordinateMapper) -> Self {
        Self {
            mapper,
            events: Mutex::new(Vec::new()),
            release_all_calls: AtomicU32::new(0),
            human_intervention: Mutex::new(None),
            preempt: Mutex::new(None),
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

    /// Simulates a physical human intervention event and immediately wakes any attached
    /// `PreemptCoordinator` in `< 1ms`.
    pub fn simulate_human_intervention(&self, reason: impl Into<String>, cooldown_ms: u64) {
        let reason_str = reason.into();
        let maybe_preempt = self.preempt.lock().ok().and_then(|g| g.clone());
        let occurred_at_ms = if let Some(ref coord) = maybe_preempt {
            let (_seq, ts) = coord.record_human_preempt(&reason_str, cooldown_ms, Some(self));
            ts
        } else {
            now_ms().max(1)
        };
        if let Ok(mut g) = self.human_intervention.lock() {
            *g = Some(HumanIntervention {
                reason: reason_str,
                cooldown_ms,
                occurred_at_ms,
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

    fn set_preempt_coordinator(&self, preempt: Arc<PreemptCoordinator>) {
        if let Ok(mut g) = self.preempt.lock() {
            *g = Some(preempt);
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::control::Resolution;
    use std::time::Instant;

    fn mock_backend() -> MockInputBackend {
        MockInputBackend::new(InputCoordinateMapper::new(
            Resolution {
                width: 1920,
                height: 1080,
            },
            1.0,
        ))
    }

    fn pointer_step(
        action: &str,
        x: Option<f64>,
        y: Option<f64>,
        to_x: Option<f64>,
        to_y: Option<f64>,
        duration_ms: Option<u64>,
    ) -> ActionStep {
        ActionStep::Pointer {
            action: action.into(),
            x,
            y,
            to_x,
            to_y,
            delta_y: None,
            duration_ms,
            target_ref: None,
        }
    }

    fn touch_step(
        action: &str,
        x: Option<f64>,
        y: Option<f64>,
        to_x: Option<f64>,
        to_y: Option<f64>,
        duration_ms: Option<u64>,
    ) -> ActionStep {
        ActionStep::Touch {
            action: action.into(),
            x,
            y,
            to_x,
            to_y,
            duration_ms,
            scale: None,
            target_ref: None,
        }
    }

    fn payload(x_tenths: u16, y_tenths: u16, code: u16) -> FastInputPayload {
        FastInputPayload {
            x_tenths,
            y_tenths,
            code,
            modifiers: 0,
            delta_x: 0,
            delta_y: 0,
        }
    }

    fn fast_events(backend: &MockInputBackend) -> Vec<(FastInputAction, FastInputPayload)> {
        backend
            .recorded_events()
            .into_iter()
            .map(|event| match event {
                RecordedInputEvent::FastInput { action, payload } => (action, payload),
                other => panic!("unexpected recorded event: {other:?}"),
            })
            .collect()
    }

    fn assert_interpolated_drag(events: &[(FastInputAction, FastInputPayload)]) {
        assert_eq!(events.len(), 13);
        assert_eq!(
            events[0],
            (FastInputAction::PointerMove, payload(1000, 2000, 1))
        );
        assert_eq!(
            events[1],
            (FastInputAction::PointerDown, payload(1000, 2000, 1))
        );
        for (index, (action, p)) in events[2..12].iter().enumerate() {
            assert_eq!(*action, FastInputAction::PointerMove);
            let step = (index + 1) as u16;
            assert_eq!(p.x_tenths, 1000 + step * 200);
            assert_eq!(p.y_tenths, 2000 + step * 200);
            assert_eq!(p.code, 1);
        }
        assert_eq!(
            events[12],
            (FastInputAction::PointerUp, payload(3000, 4000, 1))
        );
    }

    #[test]
    fn pointer_down_moves_then_presses() {
        let backend = mock_backend();
        execute_step_default(
            &backend,
            &pointer_step("down", Some(250.0), Some(750.0), None, None, None),
        )
        .unwrap();
        assert_eq!(
            fast_events(&backend),
            vec![
                (FastInputAction::PointerMove, payload(2500, 7500, 1)),
                (FastInputAction::PointerDown, payload(2500, 7500, 1)),
            ]
        );
    }

    #[test]
    fn pointer_up_releases_cleanly() {
        let backend = mock_backend();
        execute_step_default(
            &backend,
            &pointer_step("up", Some(250.0), Some(750.0), None, None, None),
        )
        .unwrap();
        assert_eq!(
            fast_events(&backend),
            vec![(FastInputAction::PointerUp, payload(2500, 7500, 1))]
        );
    }

    #[test]
    fn pointer_drag_interpolates_with_start_and_settle() {
        let backend = mock_backend();
        let started = Instant::now();
        execute_step_default(
            &backend,
            &pointer_step(
                "drag",
                Some(100.0),
                Some(200.0),
                Some(300.0),
                Some(400.0),
                Some(50),
            ),
        )
        .unwrap();
        assert!(started.elapsed() >= Duration::from_millis(100));
        assert_interpolated_drag(&fast_events(&backend));
    }

    #[test]
    fn pointer_move_waits_for_duration() {
        let backend = mock_backend();
        let started = Instant::now();
        execute_step_default(
            &backend,
            &pointer_step("move", Some(500.0), Some(500.0), None, None, Some(10)),
        )
        .unwrap();
        assert!(started.elapsed() >= Duration::from_millis(10));
        assert_eq!(
            fast_events(&backend),
            vec![(FastInputAction::PointerMove, payload(5000, 5000, 0))]
        );
    }

    #[test]
    fn touch_tap_moves_presses_sleeps_and_releases() {
        let backend = mock_backend();
        execute_step_default(
            &backend,
            &touch_step("tap", Some(250.0), Some(750.0), None, None, Some(10)),
        )
        .unwrap();
        assert_eq!(
            fast_events(&backend),
            vec![
                (FastInputAction::PointerMove, payload(2500, 7500, 1)),
                (FastInputAction::PointerDown, payload(2500, 7500, 1)),
                (FastInputAction::PointerUp, payload(2500, 7500, 1)),
            ]
        );
    }

    #[test]
    fn touch_long_press_holds_then_releases() {
        let backend = mock_backend();
        let started = Instant::now();
        execute_step_default(
            &backend,
            &touch_step("long_press", Some(250.0), Some(750.0), None, None, Some(20)),
        )
        .unwrap();
        assert!(started.elapsed() >= Duration::from_millis(20));
        assert_eq!(
            fast_events(&backend),
            vec![
                (FastInputAction::PointerMove, payload(2500, 7500, 1)),
                (FastInputAction::PointerDown, payload(2500, 7500, 1)),
                (FastInputAction::PointerUp, payload(2500, 7500, 1)),
            ]
        );
    }

    #[test]
    fn touch_swipe_interpolates_like_pointer_drag() {
        let backend = mock_backend();
        execute_step_default(
            &backend,
            &touch_step(
                "swipe",
                Some(100.0),
                Some(200.0),
                Some(300.0),
                Some(400.0),
                Some(20),
            ),
        )
        .unwrap();
        assert_interpolated_drag(&fast_events(&backend));
    }

    #[test]
    fn touch_down_moves_then_presses() {
        let backend = mock_backend();
        execute_step_default(
            &backend,
            &touch_step("down", Some(250.0), Some(750.0), None, None, None),
        )
        .unwrap();
        assert_eq!(
            fast_events(&backend),
            vec![
                (FastInputAction::PointerMove, payload(2500, 7500, 1)),
                (FastInputAction::PointerDown, payload(2500, 7500, 1)),
            ]
        );
    }

    #[test]
    fn touch_up_releases_cleanly() {
        let backend = mock_backend();
        execute_step_default(
            &backend,
            &touch_step("up", Some(250.0), Some(750.0), None, None, None),
        )
        .unwrap();
        assert_eq!(
            fast_events(&backend),
            vec![(FastInputAction::PointerUp, payload(2500, 7500, 1))]
        );
    }
}
