//! Persistent `/dev/uinput` VirtualDevice input backend (pure Rust `evdev`, enabled by default).
//!
//! Physical `/dev/input/event*` preemption monitoring is handled asynchronously via
//! `evdev::EventStream` inside `PreemptCoordinator` (zero `std::thread::sleep` polling threads).
//!
//! Computer Use 3.0 (ADR 0018):
//! - Registers `REL_X` and `REL_Y` for relative camera/aim pointer deltas in 3D games.
//! - Tracks held mouse buttons alongside keyboard keys in `held_keys`.
//! - Implements `Drop` dead-man's-switch calling `release_all_keys()` on crash/teardown.

use crate::input::coords::{norm10k_to_uinput_abs, InputCoordinateMapper, OutputCoordinateFrame};
use crate::input::keymap::{
    evdev_codes, key_name_to_evdev, mouse_button_to_evdev, text_to_keystrokes,
};
use crate::input::preempt::PreemptCoordinator;
use crate::input::{execute_step_default, HumanIntervention, InputBackend};
use crate::protocol::binary::{FastInputAction, FastInputPayload};
use crate::protocol::control::ActionStep;
use anyhow::Result;
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Maximum per-event relative pointer delta permitted on `REL_X`/`REL_Y`.
/// Prevents runaway camera spins from corrupted or hostile motor chunks.
pub const MAX_RELATIVE_DELTA: i32 = 4096;

/// Clamps a relative pointer delta into `[-MAX_RELATIVE_DELTA, MAX_RELATIVE_DELTA]`.
#[inline]
pub fn clamp_relative_delta(delta: i32) -> i32 {
    delta.clamp(-MAX_RELATIVE_DELTA, MAX_RELATIVE_DELTA)
}

#[cfg(feature = "uinput")]
pub struct UinputEvdevBackend {
    device: Mutex<evdev::uinput::VirtualDevice>,
    mapper: InputCoordinateMapper,
    output_frame: Mutex<Option<OutputCoordinateFrame>>,
    held_keys: Mutex<HashSet<u16>>,
    preempt: Mutex<Option<Arc<PreemptCoordinator>>>,
}

#[cfg(feature = "uinput")]
impl UinputEvdevBackend {
    pub fn open(mapper: InputCoordinateMapper) -> Result<Self> {
        Self::open_with_preempt(mapper, None)
    }

    pub fn open_with_preempt(
        mapper: InputCoordinateMapper,
        preempt: Option<Arc<PreemptCoordinator>>,
    ) -> Result<Self> {
        use evdev::uinput::VirtualDeviceBuilder;
        use evdev::{
            AbsInfo, AbsoluteAxisType, AttributeSet, Key, RelativeAxisType, UinputAbsSetup,
        };

        let mut keys = AttributeSet::<Key>::new();
        for code in 1..=248u16 {
            keys.insert(Key::new(code));
        }
        keys.insert(Key::BTN_LEFT);
        keys.insert(Key::BTN_RIGHT);
        keys.insert(Key::BTN_MIDDLE);
        keys.insert(Key::BTN_SIDE);
        keys.insert(Key::BTN_EXTRA);

        let mut rel = AttributeSet::<RelativeAxisType>::new();
        rel.insert(RelativeAxisType::REL_X);
        rel.insert(RelativeAxisType::REL_Y);
        rel.insert(RelativeAxisType::REL_WHEEL);
        rel.insert(RelativeAxisType::REL_HWHEEL);

        let abs_x =
            UinputAbsSetup::new(AbsoluteAxisType::ABS_X, AbsInfo::new(0, 0, 65_535, 0, 0, 1));
        let abs_y =
            UinputAbsSetup::new(AbsoluteAxisType::ABS_Y, AbsInfo::new(0, 0, 65_535, 0, 0, 1));

        let device = VirtualDeviceBuilder::new()?
            .name("Tsukaima Virtual Input")
            .with_keys(&keys)?
            .with_relative_axes(&rel)?
            .with_absolute_axis(&abs_x)?
            .with_absolute_axis(&abs_y)?
            .build()?;

        Ok(Self {
            device: Mutex::new(device),
            mapper,
            output_frame: Mutex::new(None),
            held_keys: Mutex::new(HashSet::new()),
            preempt: Mutex::new(preempt),
        })
    }

    pub fn set_output_coordinate_frame(&self, frame: Option<OutputCoordinateFrame>) {
        if let Ok(mut g) = self.output_frame.lock() {
            *g = frame;
        }
    }

    /// Emits bounded relative pointer motion (`REL_X` / `REL_Y`) for 3D camera / FPS aiming.
    pub fn emit_relative_pointer(&self, dx: i32, dy: i32) -> Result<()> {
        use evdev::{EventType, InputEvent, RelativeAxisType};
        let clamped_dx = clamp_relative_delta(dx);
        let clamped_dy = clamp_relative_delta(dy);
        let mut events = Vec::with_capacity(2);
        if clamped_dx != 0 {
            events.push(InputEvent::new(
                EventType::RELATIVE,
                RelativeAxisType::REL_X.0,
                clamped_dx,
            ));
        }
        if clamped_dy != 0 {
            events.push(InputEvent::new(
                EventType::RELATIVE,
                RelativeAxisType::REL_Y.0,
                clamped_dy,
            ));
        }
        if !events.is_empty() {
            let mut dev = self
                .device
                .lock()
                .map_err(|_| anyhow::anyhow!("uinput mutex poisoned"))?;
            dev.emit(&events)?;
        }
        Ok(())
    }

    fn resolve_uinput_abs(&self, payload: &FastInputPayload) -> (i32, i32) {
        if let Ok(guard) = self.output_frame.lock() {
            if let Some(ref frame) = *guard {
                return norm10k_to_uinput_abs(frame, payload.x_tenths, payload.y_tenths);
            }
        }
        self.mapper
            .normalized_to_uinput_abs(payload.normalized_x(), payload.normalized_y())
    }

    fn emit_key(&self, code: u16, pressed: bool) -> Result<()> {
        use evdev::{EventType, InputEvent};
        if let Ok(mut held) = self.held_keys.lock() {
            if pressed {
                held.insert(code);
            } else {
                held.remove(&code);
            }
        }
        let mut dev = self
            .device
            .lock()
            .map_err(|_| anyhow::anyhow!("uinput mutex poisoned"))?;
        let value = if pressed { 1 } else { 0 };
        dev.emit(&[InputEvent::new(EventType::KEY, code, value)])?;
        Ok(())
    }
}

#[cfg(feature = "uinput")]
impl Drop for UinputEvdevBackend {
    fn drop(&mut self) {
        let _ = self.release_all_keys();
    }
}

#[cfg(feature = "uinput")]
impl InputBackend for UinputEvdevBackend {
    fn backend_name(&self) -> &'static str {
        "uinput-evdev"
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
        use evdev::{AbsoluteAxisType, EventType, InputEvent, RelativeAxisType};

        let (ax, ay) = self.resolve_uinput_abs(&payload);

        match action {
            FastInputAction::PointerMove => {
                let mut dev = self
                    .device
                    .lock()
                    .map_err(|_| anyhow::anyhow!("uinput mutex poisoned"))?;
                dev.emit(&[
                    InputEvent::new(EventType::ABSOLUTE, AbsoluteAxisType::ABS_X.0, ax),
                    InputEvent::new(EventType::ABSOLUTE, AbsoluteAxisType::ABS_Y.0, ay),
                ])?;
            }
            FastInputAction::PointerDown | FastInputAction::PointerUp => {
                let pressed = action == FastInputAction::PointerDown;
                let value = if pressed { 1 } else { 0 };
                let btn = mouse_button_to_evdev(payload.code);
                if let Ok(mut held) = self.held_keys.lock() {
                    if pressed {
                        held.insert(btn);
                    } else {
                        held.remove(&btn);
                    }
                }
                let mut dev = self
                    .device
                    .lock()
                    .map_err(|_| anyhow::anyhow!("uinput mutex poisoned"))?;
                dev.emit(&[
                    InputEvent::new(EventType::ABSOLUTE, AbsoluteAxisType::ABS_X.0, ax),
                    InputEvent::new(EventType::ABSOLUTE, AbsoluteAxisType::ABS_Y.0, ay),
                    InputEvent::new(EventType::KEY, btn, value),
                ])?;
            }
            FastInputAction::Wheel => {
                let mut events = Vec::new();
                if payload.delta_y != 0 {
                    events.push(InputEvent::new(
                        EventType::RELATIVE,
                        RelativeAxisType::REL_WHEEL.0,
                        payload.delta_y,
                    ));
                }
                if payload.delta_x != 0 {
                    events.push(InputEvent::new(
                        EventType::RELATIVE,
                        RelativeAxisType::REL_HWHEEL.0,
                        payload.delta_x,
                    ));
                }
                if !events.is_empty() {
                    let mut dev = self
                        .device
                        .lock()
                        .map_err(|_| anyhow::anyhow!("uinput mutex poisoned"))?;
                    dev.emit(&events)?;
                }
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
        use evdev::{EventType, InputEvent};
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
        let events: Vec<InputEvent> = to_release
            .into_iter()
            .map(|c| InputEvent::new(EventType::KEY, c, 0))
            .collect();
        if !events.is_empty() {
            let mut dev = self
                .device
                .lock()
                .map_err(|_| anyhow::anyhow!("uinput mutex poisoned"))?;
            dev.emit(&events)?;
        }
        Ok(())
    }

    fn last_human_input_ms(&self) -> u64 {
        self.preempt
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|p| p.last_human_input_ms()))
            .unwrap_or(0)
    }

    fn last_human_intervention(&self) -> Option<HumanIntervention> {
        let guard = self.preempt.lock().ok()?;
        let p = guard.as_ref()?;
        let ts = p.last_human_input_ms();
        if ts > 0 {
            Some(HumanIntervention {
                reason: p.last_reason(),
                cooldown_ms: p.cooldown_ms(),
                occurred_at_ms: ts,
            })
        } else {
            None
        }
    }
}

#[cfg(not(feature = "uinput"))]
pub struct UinputEvdevBackend;

#[cfg(not(feature = "uinput"))]
impl UinputEvdevBackend {
    pub fn open(_mapper: InputCoordinateMapper) -> Result<Self> {
        anyhow::bail!(
            "uinput/evdev input backend is not compiled in; rebuild with `--features uinput`"
        )
    }

    pub fn open_with_preempt(
        _mapper: InputCoordinateMapper,
        _preempt: Option<Arc<PreemptCoordinator>>,
    ) -> Result<Self> {
        anyhow::bail!(
            "uinput/evdev input backend is not compiled in; rebuild with `--features uinput`"
        )
    }

    pub fn emit_relative_pointer(&self, _dx: i32, _dy: i32) -> Result<()> {
        anyhow::bail!(
            "uinput/evdev input backend is not compiled in; rebuild with `--features uinput`"
        )
    }
}

#[cfg(not(feature = "uinput"))]
impl InputBackend for UinputEvdevBackend {
    fn backend_name(&self) -> &'static str {
        "uinput-evdev"
    }

    fn coordinate_mapper(&self) -> InputCoordinateMapper {
        unreachable!()
    }

    fn inject_fast_input(
        &self,
        _action: FastInputAction,
        _payload: FastInputPayload,
    ) -> Result<()> {
        anyhow::bail!("uinput/evdev input backend is not compiled in")
    }

    fn execute_step(&self, _step: &ActionStep) -> Result<()> {
        anyhow::bail!("uinput/evdev input backend is not compiled in")
    }

    fn type_text(&self, _text: &str) -> Result<()> {
        anyhow::bail!("uinput/evdev input backend is not compiled in")
    }

    fn hotkey(&self, _keys: &[String]) -> Result<()> {
        anyhow::bail!("uinput/evdev input backend is not compiled in")
    }

    fn release_all_keys(&self) -> Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{clamp_relative_delta, MAX_RELATIVE_DELTA};

    #[test]
    fn clamp_relative_delta_bounds_extremes_and_preserves_in_range_values() {
        assert_eq!(clamp_relative_delta(0), 0);
        assert_eq!(clamp_relative_delta(42), 42);
        assert_eq!(clamp_relative_delta(-128), -128);
        assert_eq!(clamp_relative_delta(MAX_RELATIVE_DELTA), MAX_RELATIVE_DELTA);
        assert_eq!(
            clamp_relative_delta(-MAX_RELATIVE_DELTA),
            -MAX_RELATIVE_DELTA
        );
        assert_eq!(
            clamp_relative_delta(MAX_RELATIVE_DELTA + 500),
            MAX_RELATIVE_DELTA
        );
        assert_eq!(
            clamp_relative_delta(-MAX_RELATIVE_DELTA - 500),
            -MAX_RELATIVE_DELTA
        );
        assert_eq!(clamp_relative_delta(i32::MAX), MAX_RELATIVE_DELTA);
        assert_eq!(clamp_relative_delta(i32::MIN), -MAX_RELATIVE_DELTA);
    }
}
