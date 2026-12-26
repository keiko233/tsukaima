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
use crate::protocol::control::{now_ms, ActionStep, ActionWaypoint};
use anyhow::{bail, Result};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const DRAG_DEFAULT_START_DWELL_MS: u64 = 60;
const DRAG_DEFAULT_END_DWELL_MS: u64 = 120;
const DRAG_MAX_START_DWELL_MS: u64 = 2_000;
const DRAG_MIN_STEP_MS: u64 = 8;
const DRAG_MIN_STEPS: u32 = 16;
const DRAG_MAX_STEPS: u32 = 64;
const DRAG_MAX_MS: u64 = 2_000;

const PATH_MIN_WAYPOINTS: usize = 2;
const PATH_MAX_WAYPOINTS: usize = 16;
const PATH_DEFAULT_SEGMENT_MS: u64 = 180;
const PATH_MIN_SEGMENT_MS: u64 = 20;
const PATH_MAX_SEGMENT_MS: u64 = 2_000;
const PATH_MAX_HOLD_MS: u64 = 2_000;
const PATH_MAX_TOTAL_MS: u64 = 15_000;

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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DragOptions {
    start_dwell_ms: u64,
    end_dwell_ms: u64,
    max_ms: u64,
    ease_out: bool,
}

impl Default for DragOptions {
    fn default() -> Self {
        Self::drag(None, None)
    }
}

impl DragOptions {
    fn drag(hold_start_ms: Option<u64>, hold_end_ms: Option<u64>) -> Self {
        Self {
            start_dwell_ms: hold_start_ms.unwrap_or(DRAG_DEFAULT_START_DWELL_MS),
            end_dwell_ms: hold_end_ms.unwrap_or(DRAG_DEFAULT_END_DWELL_MS),
            max_ms: DRAG_MAX_MS,
            ease_out: false,
        }
    }

    fn swipe(hold_start_ms: Option<u64>, hold_end_ms: Option<u64>) -> Self {
        Self {
            start_dwell_ms: hold_start_ms.unwrap_or(0),
            end_dwell_ms: hold_end_ms.unwrap_or(0),
            max_ms: DRAG_MAX_MS,
            ease_out: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct MotionTiming {
    steps: u32,
    step_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DragTiming {
    start_dwell_ms: u64,
    end_dwell_ms: u64,
    motion: MotionTiming,
}

fn plan_motion(total_ms: u64, max_ms: u64) -> MotionTiming {
    let max_ms = max_ms.max(DRAG_MIN_STEP_MS);
    let requested_ms = total_ms.clamp(DRAG_MIN_STEP_MS, max_ms);
    let max_steps_by_budget = (max_ms / DRAG_MIN_STEP_MS).max(1) as u32;
    let target_steps =
        (requested_ms / 16).clamp(DRAG_MIN_STEPS as u64, DRAG_MAX_STEPS as u64) as u32;
    let steps = target_steps.min(max_steps_by_budget).max(1);
    let step_ms = (requested_ms / steps as u64)
        .max(DRAG_MIN_STEP_MS)
        .min(max_ms);
    MotionTiming { steps, step_ms }
}

fn plan_drag_timing(total_ms: u64, options: DragOptions) -> DragTiming {
    let max_ms = options.max_ms.max(DRAG_MIN_STEP_MS);
    let start_dwell_ms = options.start_dwell_ms.min(DRAG_MAX_START_DWELL_MS);
    let end_dwell_ms = options.end_dwell_ms.min(PATH_MAX_HOLD_MS);
    let motion_budget_ms = max_ms
        .saturating_sub(start_dwell_ms.saturating_add(end_dwell_ms))
        .max(DRAG_MIN_STEP_MS);
    let requested_motion_ms = total_ms.clamp(DRAG_MIN_STEP_MS, motion_budget_ms);
    let motion = plan_motion(requested_motion_ms, motion_budget_ms);
    DragTiming {
        start_dwell_ms,
        end_dwell_ms,
        motion,
    }
}

fn motion_progress(step: u32, steps: u32, ease_out: bool) -> f64 {
    let t = step as f64 / steps.max(1) as f64;
    if ease_out {
        0.3 * t + 0.7 * t * t
    } else {
        t
    }
}

fn drag_payload(x: f64, y: f64) -> FastInputPayload {
    FastInputPayload {
        x_tenths: (x * 10.0).round().clamp(0.0, 10_000.0) as u16,
        y_tenths: (y * 10.0).round().clamp(0.0, 10_000.0) as u16,
        code: 1,
        modifiers: 0,
        delta_x: 0,
        delta_y: 0,
    }
}

fn emit_interpolated_moves<B: InputBackend + ?Sized>(
    backend: &B,
    start_x: f64,
    start_y: f64,
    end_x: f64,
    end_y: f64,
    timing: MotionTiming,
    ease_out: bool,
) -> Result<()> {
    for step in 1..=timing.steps {
        let progress = motion_progress(step, timing.steps, ease_out);
        let current_x = start_x + (end_x - start_x) * progress;
        let current_y = start_y + (end_y - start_y) * progress;
        backend.inject_fast_input(
            FastInputAction::PointerMove,
            drag_payload(current_x, current_y),
        )?;
        std::thread::sleep(Duration::from_millis(timing.step_ms));
    }
    Ok(())
}

fn interpolated_drag_with_options<B: InputBackend + ?Sized>(
    backend: &B,
    start_x: f64,
    start_y: f64,
    end_x: f64,
    end_y: f64,
    total_ms: u64,
    options: DragOptions,
) -> Result<()> {
    let start_x = start_x.clamp(0.0, 1_000.0);
    let start_y = start_y.clamp(0.0, 1_000.0);
    let end_x = end_x.clamp(0.0, 1_000.0);
    let end_y = end_y.clamp(0.0, 1_000.0);
    let timing = plan_drag_timing(total_ms, options);
    let start = drag_payload(start_x, start_y);
    backend.inject_fast_input(FastInputAction::PointerMove, start)?;
    backend.inject_fast_input(FastInputAction::PointerDown, start)?;
    if timing.start_dwell_ms > 0 {
        std::thread::sleep(Duration::from_millis(timing.start_dwell_ms));
    }
    emit_interpolated_moves(
        backend,
        start_x,
        start_y,
        end_x,
        end_y,
        timing.motion,
        options.ease_out,
    )?;
    if timing.end_dwell_ms > 0 {
        std::thread::sleep(Duration::from_millis(timing.end_dwell_ms));
    }
    backend.inject_fast_input(FastInputAction::PointerUp, drag_payload(end_x, end_y))
}

fn interpolated_path<B: InputBackend + ?Sized>(
    backend: &B,
    waypoints: Option<&[ActionWaypoint]>,
    duration_ms: Option<u64>,
) -> Result<()> {
    let Some(waypoints) = waypoints else {
        bail!("path action requires waypoints");
    };
    if waypoints.len() < PATH_MIN_WAYPOINTS || waypoints.len() > PATH_MAX_WAYPOINTS {
        bail!(
            "path action requires between {PATH_MIN_WAYPOINTS} and {PATH_MAX_WAYPOINTS} waypoints"
        );
    }
    let points: Vec<(f64, f64, u64)> = waypoints
        .iter()
        .map(|waypoint| {
            (
                waypoint.x.clamp(0.0, 1_000.0),
                waypoint.y.clamp(0.0, 1_000.0),
                waypoint.hold_ms.unwrap_or(0).min(PATH_MAX_HOLD_MS),
            )
        })
        .collect();
    let segment_ms = duration_ms
        .unwrap_or(PATH_DEFAULT_SEGMENT_MS)
        .clamp(PATH_MIN_SEGMENT_MS, PATH_MAX_SEGMENT_MS);
    let motion = plan_motion(segment_ms, PATH_MAX_SEGMENT_MS);
    let total_ms = points
        .iter()
        .map(|(_, _, hold_ms)| *hold_ms)
        .sum::<u64>()
        .saturating_add(
            (points.len().saturating_sub(1) as u64)
                .saturating_mul((motion.steps as u64).saturating_mul(motion.step_ms)),
        );
    if total_ms > PATH_MAX_TOTAL_MS {
        bail!("path gesture planned duration {total_ms}ms exceeds maximum {PATH_MAX_TOTAL_MS}ms");
    }

    let (first_x, first_y, first_hold_ms) = points[0];
    let start = drag_payload(first_x, first_y);
    backend.inject_fast_input(FastInputAction::PointerMove, start)?;
    backend.inject_fast_input(FastInputAction::PointerDown, start)?;
    if first_hold_ms > 0 {
        std::thread::sleep(Duration::from_millis(first_hold_ms));
    }
    for segment in points.windows(2) {
        let (from_x, from_y, _) = segment[0];
        let (to_x, to_y, hold_ms) = segment[1];
        emit_interpolated_moves(backend, from_x, from_y, to_x, to_y, motion, false)?;
        if hold_ms > 0 {
            std::thread::sleep(Duration::from_millis(hold_ms));
        }
    }
    let (last_x, last_y, _) = points[points.len() - 1];
    backend.inject_fast_input(FastInputAction::PointerUp, drag_payload(last_x, last_y))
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
            hold_start_ms,
            hold_end_ms,
            waypoints,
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
                    interpolated_drag_with_options(
                        backend,
                        nx,
                        ny,
                        end_x,
                        end_y,
                        duration_ms.unwrap_or(180).clamp(20, 2_000),
                        DragOptions::drag(*hold_start_ms, *hold_end_ms),
                    )?;
                }
                "path" => {
                    interpolated_path(backend, waypoints.as_deref(), *duration_ms)?;
                }
                "scroll" | "wheel" => {
                    let dy = delta_y.unwrap_or(-120.0).round() as i32;
                    let move_p = make_payload(x_tenths, y_tenths, 0, 0);
                    let wheel_p = make_payload(x_tenths, y_tenths, 0, dy);
                    backend.inject_fast_input(FastInputAction::PointerMove, move_p)?;
                    backend.inject_fast_input(FastInputAction::Wheel, wheel_p)?;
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
            hold_start_ms,
            hold_end_ms,
            waypoints,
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
                    let options = if action.eq_ignore_ascii_case("swipe") {
                        DragOptions::swipe(*hold_start_ms, *hold_end_ms)
                    } else {
                        DragOptions::drag(*hold_start_ms, *hold_end_ms)
                    };
                    interpolated_drag_with_options(
                        backend,
                        nx,
                        ny,
                        end_x,
                        end_y,
                        duration_ms.unwrap_or(180).clamp(20, 2_000),
                        options,
                    )?;
                }
                "path" => {
                    interpolated_path(backend, waypoints.as_deref(), *duration_ms)?;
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
            hold_start_ms: None,
            hold_end_ms: None,
            target_ref: None,
            waypoints: None,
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
            hold_start_ms: None,
            hold_end_ms: None,
            scale: None,
            target_ref: None,
            waypoints: None,
        }
    }

    fn pointer_path_step(waypoints: Vec<ActionWaypoint>, duration_ms: Option<u64>) -> ActionStep {
        ActionStep::Pointer {
            action: "path".into(),
            x: None,
            y: None,
            to_x: None,
            to_y: None,
            delta_y: None,
            duration_ms,
            hold_start_ms: None,
            hold_end_ms: None,
            target_ref: None,
            waypoints: Some(waypoints),
        }
    }

    fn touch_path_step(
        waypoints: Option<Vec<ActionWaypoint>>,
        duration_ms: Option<u64>,
    ) -> ActionStep {
        ActionStep::Touch {
            action: "path".into(),
            x: None,
            y: None,
            to_x: None,
            to_y: None,
            duration_ms,
            hold_start_ms: None,
            hold_end_ms: None,
            scale: None,
            target_ref: None,
            waypoints,
        }
    }

    fn pointer_drag_with_holds(hold_start_ms: Option<u64>, hold_end_ms: Option<u64>) -> ActionStep {
        ActionStep::Pointer {
            action: "drag".into(),
            x: Some(100.0),
            y: Some(200.0),
            to_x: Some(300.0),
            to_y: Some(400.0),
            delta_y: None,
            duration_ms: Some(20),
            hold_start_ms,
            hold_end_ms,
            target_ref: None,
            waypoints: None,
        }
    }

    fn touch_gesture_with_holds(
        action: &str,
        hold_start_ms: Option<u64>,
        hold_end_ms: Option<u64>,
    ) -> ActionStep {
        ActionStep::Touch {
            action: action.into(),
            x: Some(100.0),
            y: Some(200.0),
            to_x: Some(300.0),
            to_y: Some(400.0),
            duration_ms: Some(20),
            hold_start_ms,
            hold_end_ms,
            scale: None,
            target_ref: None,
            waypoints: None,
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

    fn assert_interpolated_drag(events: &[(FastInputAction, FastInputPayload)], steps: usize) {
        assert_eq!(events.len(), steps + 3);
        assert_eq!(
            events[0],
            (FastInputAction::PointerMove, payload(1000, 2000, 1))
        );
        assert_eq!(
            events[1],
            (FastInputAction::PointerDown, payload(1000, 2000, 1))
        );
        for (index, (action, p)) in events[2..2 + steps].iter().enumerate() {
            assert_eq!(*action, FastInputAction::PointerMove);
            let progress = (index + 1) as f64 / steps as f64;
            let expected_x = (1_000.0 + 2_000.0 * progress).round() as u16;
            let expected_y = (2_000.0 + 2_000.0 * progress).round() as u16;
            assert_eq!(p.x_tenths, expected_x);
            assert_eq!(p.y_tenths, expected_y);
            assert_eq!(p.code, 1);
        }
        assert_eq!(
            events[steps + 2],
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
        assert!(started.elapsed() >= Duration::from_millis(250));
        assert_interpolated_drag(&fast_events(&backend), 16);
    }

    #[test]
    fn drag_timing_plan_is_bounded_and_keeps_minimum_motion_steps() {
        let timing = plan_drag_timing(10_000, DragOptions::default());
        assert!(timing.motion.steps >= 16);
        assert!(timing.motion.step_ms >= 8);
        assert!(timing.start_dwell_ms >= 30);
        assert!(timing.end_dwell_ms >= 100);
        let planned_ms = timing.start_dwell_ms
            + timing.end_dwell_ms
            + timing.motion.steps as u64 * timing.motion.step_ms;
        assert!(planned_ms <= DRAG_MAX_MS);
    }

    #[test]
    fn drag_honors_configured_start_and_end_dwells() {
        let backend = mock_backend();
        let started = Instant::now();
        interpolated_drag_with_options(
            &backend,
            0.0,
            0.0,
            1_000.0,
            1_000.0,
            40,
            DragOptions {
                start_dwell_ms: 30,
                end_dwell_ms: 80,
                max_ms: 1_000,
                ease_out: false,
            },
        )
        .unwrap();
        assert!(started.elapsed() >= Duration::from_millis(30 + 80 + 16 * 8));
        let events = fast_events(&backend);
        let move_count = events
            .iter()
            .filter(|(action, _)| *action == FastInputAction::PointerMove)
            .count();
        assert_eq!(move_count, 17);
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
    fn swipe_defaults_to_zero_dwell_and_accelerates_into_lift_off() {
        let swipe_timing = plan_drag_timing(20, DragOptions::swipe(None, None));
        assert_eq!(swipe_timing.start_dwell_ms, 0);
        assert_eq!(swipe_timing.end_dwell_ms, 0);

        let drag_timing = plan_drag_timing(20, DragOptions::default());
        assert_eq!(drag_timing.start_dwell_ms, DRAG_DEFAULT_START_DWELL_MS);
        assert_eq!(drag_timing.end_dwell_ms, DRAG_DEFAULT_END_DWELL_MS);
        assert!(drag_timing.start_dwell_ms > 0);
        assert!(drag_timing.end_dwell_ms > 0);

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
        let events = fast_events(&backend);
        let steps = 16;
        assert_eq!(events.len(), steps + 3);
        assert_eq!(
            events[0],
            (FastInputAction::PointerMove, payload(1000, 2000, 1))
        );
        assert_eq!(
            events[1],
            (FastInputAction::PointerDown, payload(1000, 2000, 1))
        );
        let moves = &events[2..2 + steps];
        assert!(moves
            .iter()
            .all(|(action, _)| *action == FastInputAction::PointerMove));
        let linear_first_x = (1_000.0 + 2_000.0 / steps as f64).round() as u16;
        assert!(
            moves[0].1.x_tenths < linear_first_x,
            "accelerating swipe should lag linear progress on the first move"
        );
        let first_step_delta = moves[1].1.x_tenths - moves[0].1.x_tenths;
        let last_step_delta = moves[steps - 1].1.x_tenths - moves[steps - 2].1.x_tenths;
        assert!(
            last_step_delta > first_step_delta,
            "swipe should accelerate toward lift-off"
        );
        assert_eq!(moves[steps - 1].1, payload(3000, 4000, 1));
        assert_eq!(
            events[steps + 2],
            (FastInputAction::PointerUp, payload(3000, 4000, 1))
        );
    }

    #[test]
    fn drag_and_swipe_honor_explicit_hold_overrides() {
        let drag_options = DragOptions::drag(Some(5), Some(7));
        assert_eq!(drag_options.start_dwell_ms, 5);
        assert_eq!(drag_options.end_dwell_ms, 7);
        assert!(!drag_options.ease_out);

        let swipe_options = DragOptions::swipe(Some(5), Some(7));
        assert_eq!(swipe_options.start_dwell_ms, 5);
        assert_eq!(swipe_options.end_dwell_ms, 7);
        assert!(swipe_options.ease_out);

        let backend = mock_backend();
        let started = Instant::now();
        execute_step_default(&backend, &pointer_drag_with_holds(Some(200), Some(150))).unwrap();
        assert!(started.elapsed() >= Duration::from_millis(200 + 150 + 16 * 8));

        for action in ["drag", "swipe"] {
            let backend = mock_backend();
            let started = Instant::now();
            execute_step_default(
                &backend,
                &touch_gesture_with_holds(action, Some(30), Some(40)),
            )
            .unwrap();
            assert!(
                started.elapsed() >= Duration::from_millis(30 + 40 + 16 * 8),
                "{action} should honor explicit hold_start_ms/hold_end_ms"
            );
        }
    }

    #[test]
    fn pointer_path_traverses_all_waypoints_in_one_press_release() {
        let backend = mock_backend();
        let started = Instant::now();
        execute_step_default(
            &backend,
            &pointer_path_step(
                vec![
                    ActionWaypoint {
                        x: 100.0,
                        y: 200.0,
                        hold_ms: Some(10),
                    },
                    ActionWaypoint {
                        x: 300.0,
                        y: 400.0,
                        hold_ms: Some(20),
                    },
                    ActionWaypoint {
                        x: 500.0,
                        y: 400.0,
                        hold_ms: Some(30),
                    },
                ],
                Some(40),
            ),
        )
        .unwrap();
        assert!(started.elapsed() >= Duration::from_millis(60 + 32 * 8));
        let events = fast_events(&backend);
        assert_eq!(events.len(), 2 + 16 + 16 + 1);
        assert_eq!(
            events[0],
            (FastInputAction::PointerMove, payload(1000, 2000, 1))
        );
        assert_eq!(
            events[1],
            (FastInputAction::PointerDown, payload(1000, 2000, 1))
        );
        for (action, p) in &events[2..18] {
            assert_eq!(*action, FastInputAction::PointerMove);
            assert_eq!(p.code, 1);
        }
        assert_eq!(
            events[17],
            (FastInputAction::PointerMove, payload(3000, 4000, 1))
        );
        for (action, p) in &events[18..34] {
            assert_eq!(*action, FastInputAction::PointerMove);
            assert_eq!(p.code, 1);
        }
        assert_eq!(
            events[33],
            (FastInputAction::PointerMove, payload(5000, 4000, 1))
        );
        assert_eq!(
            events[34],
            (FastInputAction::PointerUp, payload(5000, 4000, 1))
        );
        assert_eq!(
            events
                .iter()
                .filter(|(action, _)| *action == FastInputAction::PointerDown)
                .count(),
            1
        );
        assert_eq!(
            events
                .iter()
                .filter(|(action, _)| *action == FastInputAction::PointerUp)
                .count(),
            1
        );
    }

    #[test]
    fn touch_path_interpolates_and_honors_last_waypoint_hold() {
        let backend = mock_backend();
        let started = Instant::now();
        execute_step_default(
            &backend,
            &touch_path_step(
                Some(vec![
                    ActionWaypoint {
                        x: 200.0,
                        y: 200.0,
                        hold_ms: None,
                    },
                    ActionWaypoint {
                        x: 800.0,
                        y: 800.0,
                        hold_ms: Some(50),
                    },
                ]),
                None,
            ),
        )
        .unwrap();
        assert!(started.elapsed() >= Duration::from_millis(50 + 16 * 8));
        let events = fast_events(&backend);
        assert_eq!(events.len(), 2 + 16 + 1);
        assert_eq!(
            events[events.len() - 2],
            (FastInputAction::PointerMove, payload(8000, 8000, 1))
        );
        assert_eq!(
            events[events.len() - 1],
            (FastInputAction::PointerUp, payload(8000, 8000, 1))
        );
    }

    #[test]
    fn path_rejects_missing_or_out_of_bounds_waypoints() {
        let backend = mock_backend();
        for step in [
            touch_path_step(None, Some(40)),
            touch_path_step(
                Some(vec![ActionWaypoint {
                    x: 100.0,
                    y: 100.0,
                    hold_ms: None,
                }]),
                Some(40),
            ),
            touch_path_step(
                Some(
                    (0..17)
                        .map(|index| ActionWaypoint {
                            x: index as f64 * 10.0,
                            y: 100.0,
                            hold_ms: None,
                        })
                        .collect(),
                ),
                Some(40),
            ),
        ] {
            assert!(execute_step_default(&backend, &step).is_err());
        }
        assert!(backend.recorded_events().is_empty());
    }

    #[test]
    fn path_rejects_durations_over_total_budget() {
        let backend = mock_backend();
        let waypoints = (0..16)
            .map(|index| ActionWaypoint {
                x: index as f64 * 20.0,
                y: 500.0,
                hold_ms: Some(2_000),
            })
            .collect();
        let step = touch_path_step(Some(waypoints), Some(10_000));
        let error = execute_step_default(&backend, &step).unwrap_err();
        assert!(error.to_string().contains("exceeds maximum"));
        assert!(backend.recorded_events().is_empty());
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

    #[test]
    fn pointer_scroll_positions_cursor_with_zero_deltas_before_emitting_wheel() {
        let backend = mock_backend();
        let step = ActionStep::Pointer {
            action: "scroll".into(),
            x: Some(400.0),
            y: Some(600.0),
            to_x: None,
            to_y: None,
            delta_y: Some(-240.0),
            duration_ms: None,
            hold_start_ms: None,
            hold_end_ms: None,
            target_ref: None,
            waypoints: None,
        };
        execute_step_default(&backend, &step).unwrap();
        let events = fast_events(&backend);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0], (FastInputAction::PointerMove, payload(4000, 6000, 0)));
        assert_eq!(
            events[1],
            (
                FastInputAction::Wheel,
                FastInputPayload {
                    x_tenths: 4000,
                    y_tenths: 6000,
                    code: 0,
                    modifiers: 0,
                    delta_x: 0,
                    delta_y: -240,
                }
            )
        );
    }
}
