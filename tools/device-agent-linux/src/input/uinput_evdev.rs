//! Persistent `/dev/uinput` VirtualDevice input backend (pure Rust `evdev`, enabled by default).
//!
//! Physical `/dev/input/event*` preemption monitoring is handled asynchronously via
//! `evdev::EventStream` inside `PreemptCoordinator` (zero `std::thread::sleep` polling threads).
//! Splits relative pointer deltas (`REL_X`/`REL_Y`) onto a dedicated virtual relative mouse
//! device (preventing `libinput`/Wayland mixed-axis misclassification) and enforces a
//! poison-resilient `Drop` dead-man's-switch releasing all held keys and mouse buttons.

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

/// Explicit `FastInputPayload::code` discriminant opting `FastInputAction::PointerMove`
/// into relative `REL_X`/`REL_Y` injection without overloading wheel/absolute move callers.
pub const POINTER_MOVE_REL_CODE: u16 = 0x524C;
#[cfg(feature = "uinput")]
const MAX_RELATIVE_POINTER_DELTA: i32 = 4_096;

#[cfg(feature = "uinput")]
#[inline]
fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(feature = "uinput")]
pub fn build_primary_relative_axes() -> evdev::AttributeSet<evdev::RelativeAxisType> {
    use evdev::{AttributeSet, RelativeAxisType};
    let mut rel = AttributeSet::<RelativeAxisType>::new();
    rel.insert(RelativeAxisType::REL_WHEEL);
    rel.insert(RelativeAxisType::REL_HWHEEL);
    rel
}

#[cfg(feature = "uinput")]
pub fn build_relative_mouse_axes() -> evdev::AttributeSet<evdev::RelativeAxisType> {
    use evdev::{AttributeSet, RelativeAxisType};
    let mut rel = AttributeSet::<RelativeAxisType>::new();
    rel.insert(RelativeAxisType::REL_X);
    rel.insert(RelativeAxisType::REL_Y);
    rel.insert(RelativeAxisType::REL_WHEEL);
    rel.insert(RelativeAxisType::REL_HWHEEL);
    rel
}

#[cfg(feature = "uinput")]
pub fn build_relative_mouse_buttons() -> evdev::AttributeSet<evdev::Key> {
    use evdev::{AttributeSet, Key};
    let mut buttons = AttributeSet::<Key>::new();
    buttons.insert(Key::BTN_LEFT);
    buttons.insert(Key::BTN_RIGHT);
    buttons.insert(Key::BTN_MIDDLE);
    buttons.insert(Key::BTN_SIDE);
    buttons.insert(Key::BTN_EXTRA);
    buttons
}

#[cfg(feature = "uinput")]
pub fn build_relative_pointer_events(dx: i32, dy: i32) -> Vec<evdev::InputEvent> {
    use evdev::{EventType, InputEvent, RelativeAxisType};
    let mut events = Vec::with_capacity(2);
    let clamped_dx = dx.clamp(-MAX_RELATIVE_POINTER_DELTA, MAX_RELATIVE_POINTER_DELTA);
    let clamped_dy = dy.clamp(-MAX_RELATIVE_POINTER_DELTA, MAX_RELATIVE_POINTER_DELTA);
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
    events
}

#[cfg(feature = "uinput")]
pub fn build_release_events(
    held_keys: &HashSet<u16>,
    held_buttons: &HashSet<u16>,
) -> Vec<evdev::InputEvent> {
    use evdev::{EventType, InputEvent};
    let mut codes: Vec<u16> = held_keys.iter().copied().collect();
    for &b in held_buttons {
        if !codes.contains(&b) {
            codes.push(b);
        }
    }
    for m in evdev_codes::COMMON_MODIFIERS {
        if !codes.contains(&m) {
            codes.push(m);
        }
    }
    codes
        .into_iter()
        .map(|c| InputEvent::new(EventType::KEY, c, 0))
        .collect()
}

#[cfg(feature = "uinput")]
pub struct UinputEvdevBackend {
    device: Mutex<evdev::uinput::VirtualDevice>,
    rel_device: Mutex<evdev::uinput::VirtualDevice>,
    mapper: InputCoordinateMapper,
    output_frame: Mutex<Option<OutputCoordinateFrame>>,
    held_keys: Mutex<HashSet<u16>>,
    held_buttons: Mutex<HashSet<u16>>,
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
        use evdev::{AbsInfo, AbsoluteAxisType, AttributeSet, Key, UinputAbsSetup};

        let mut keys = AttributeSet::<Key>::new();
        for code in 1..=248u16 {
            keys.insert(Key::new(code));
        }
        keys.insert(Key::BTN_LEFT);
        keys.insert(Key::BTN_RIGHT);
        keys.insert(Key::BTN_MIDDLE);
        keys.insert(Key::BTN_SIDE);
        keys.insert(Key::BTN_EXTRA);

        let primary_rel = build_primary_relative_axes();

        let abs_x =
            UinputAbsSetup::new(AbsoluteAxisType::ABS_X, AbsInfo::new(0, 0, 65_535, 0, 0, 1));
        let abs_y =
            UinputAbsSetup::new(AbsoluteAxisType::ABS_Y, AbsInfo::new(0, 0, 65_535, 0, 0, 1));

        let device = VirtualDeviceBuilder::new()?
            .name("Tsukaima Virtual Input")
            .with_keys(&keys)?
            .with_relative_axes(&primary_rel)?
            .with_absolute_axis(&abs_x)?
            .with_absolute_axis(&abs_y)?
            .build()?;

        let rel_buttons = build_relative_mouse_buttons();
        let rel_axes = build_relative_mouse_axes();
        let rel_device = VirtualDeviceBuilder::new()?
            .name("Tsukaima Virtual Relative Mouse")
            .with_keys(&rel_buttons)?
            .with_relative_axes(&rel_axes)?
            .build()?;

        Ok(Self {
            device: Mutex::new(device),
            rel_device: Mutex::new(rel_device),
            mapper,
            output_frame: Mutex::new(None),
            held_keys: Mutex::new(HashSet::new()),
            held_buttons: Mutex::new(HashSet::new()),
            preempt: Mutex::new(preempt),
        })
    }

    pub fn set_output_coordinate_frame(&self, frame: Option<OutputCoordinateFrame>) {
        if let Ok(mut g) = self.output_frame.lock() {
            *g = frame;
        }
    }

    /// Injects a relative pointer movement (`REL_X`/`REL_Y`) via the dedicated
    /// relative virtual mouse device for pointer-locked 3D cameras and canvases.
    pub fn inject_relative_pointer(&self, dx: i32, dy: i32) -> Result<()> {
        let events = build_relative_pointer_events(dx, dy);
        if events.is_empty() {
            return Ok(());
        }
        let mut rel_dev = self
            .rel_device
            .lock()
            .map_err(|_| anyhow::anyhow!("uinput relative mouse mutex poisoned"))?;
        rel_dev.emit(&events)?;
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
        let mut dev = self
            .device
            .lock()
            .map_err(|_| anyhow::anyhow!("uinput mutex poisoned"))?;
        let value = if pressed { 1 } else { 0 };
        dev.emit(&[InputEvent::new(EventType::KEY, code, value)])?;
        drop(dev);

        let mut held = lock_unpoisoned(&self.held_keys);
        if pressed {
            held.insert(code);
        } else {
            held.remove(&code);
        }
        Ok(())
    }
}

/// Dead-man's-switch: guarantees no synthetic keys or mouse buttons remain stuck
/// if the backend is dropped unexpectedly (even after a panic/mutex poison).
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

        match action {
            FastInputAction::PointerMove => {
                if payload.code == POINTER_MOVE_REL_CODE
                    && (payload.delta_x != 0 || payload.delta_y != 0)
                {
                    self.inject_relative_pointer(payload.delta_x, payload.delta_y)?;
                } else {
                    let (ax, ay) = self.resolve_uinput_abs(&payload);
                    let mut dev = self
                        .device
                        .lock()
                        .map_err(|_| anyhow::anyhow!("uinput mutex poisoned"))?;
                    dev.emit(&[
                        InputEvent::new(EventType::ABSOLUTE, AbsoluteAxisType::ABS_X.0, ax),
                        InputEvent::new(EventType::ABSOLUTE, AbsoluteAxisType::ABS_Y.0, ay),
                    ])?;
                }
            }
            FastInputAction::PointerDown | FastInputAction::PointerUp => {
                let (ax, ay) = self.resolve_uinput_abs(&payload);
                let pressed = action == FastInputAction::PointerDown;
                let value = if pressed { 1 } else { 0 };
                let btn = mouse_button_to_evdev(payload.code);
                let mut dev = self
                    .device
                    .lock()
                    .map_err(|_| anyhow::anyhow!("uinput mutex poisoned"))?;
                dev.emit(&[
                    InputEvent::new(EventType::ABSOLUTE, AbsoluteAxisType::ABS_X.0, ax),
                    InputEvent::new(EventType::ABSOLUTE, AbsoluteAxisType::ABS_Y.0, ay),
                    InputEvent::new(EventType::KEY, btn, value),
                ])?;
                drop(dev);

                let mut buttons = lock_unpoisoned(&self.held_buttons);
                if pressed {
                    buttons.insert(btn);
                } else {
                    buttons.remove(&btn);
                }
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
        let events = {
            let mut held_keys = lock_unpoisoned(&self.held_keys);
            let mut held_buttons = lock_unpoisoned(&self.held_buttons);
            let evs = build_release_events(&held_keys, &held_buttons);
            held_keys.clear();
            held_buttons.clear();
            evs
        };
        if !events.is_empty() {
            let mut dev = lock_unpoisoned(&self.device);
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

    pub fn set_output_coordinate_frame(&self, _frame: Option<OutputCoordinateFrame>) {}

    pub fn inject_relative_pointer(&self, _dx: i32, _dy: i32) -> Result<()> {
        anyhow::bail!("uinput/evdev input backend is not compiled in")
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

#[cfg(all(test, feature = "uinput"))]
mod tests {
    use super::*;
    use crate::input::preempt::{is_genuine_human_evdev_criteria, EvdevDeviceCaps};
    use evdev::{EventType, Key, RelativeAxisType};

    #[test]
    fn primary_and_relative_virtual_devices_do_not_mix_abs_and_rel_xy_axes() {
        let primary_rel = build_primary_relative_axes();
        assert!(!primary_rel.contains(RelativeAxisType::REL_X));
        assert!(!primary_rel.contains(RelativeAxisType::REL_Y));
        assert!(primary_rel.contains(RelativeAxisType::REL_WHEEL));

        let rel_axes = build_relative_mouse_axes();
        assert!(rel_axes.contains(RelativeAxisType::REL_X));
        assert!(rel_axes.contains(RelativeAxisType::REL_Y));
        let rel_buttons = build_relative_mouse_buttons();
        assert!(rel_buttons.contains(Key::BTN_LEFT));

        // Relative virtual mouse name must be excluded from human preemption
        let rel_caps = EvdevDeviceCaps {
            has_btn_left: true,
            has_rel_x: true,
            ..Default::default()
        };
        assert!(!is_genuine_human_evdev_criteria(
            "Tsukaima Virtual Relative Mouse",
            rel_caps
        ));
    }

    #[test]
    fn relative_pointer_events_clamp_and_skip_zero_axes() {
        assert!(build_relative_pointer_events(0, 0).is_empty());

        let events = build_relative_pointer_events(12_000, -9_000);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].event_type(), EventType::RELATIVE);
        assert_eq!(events[0].code(), RelativeAxisType::REL_X.0);
        assert_eq!(events[0].value(), MAX_RELATIVE_POINTER_DELTA);
        assert_eq!(events[1].code(), RelativeAxisType::REL_Y.0);
        assert_eq!(events[1].value(), -MAX_RELATIVE_POINTER_DELTA);
    }

    #[test]
    fn release_events_include_held_keys_buttons_and_recover_from_poisoned_mutex() {
        let keys_mutex = Mutex::new(HashSet::<u16>::new());
        let buttons_mutex = Mutex::new(HashSet::<u16>::new());
        {
            let mut k = keys_mutex.lock().unwrap();
            k.insert(evdev_codes::KEY_LEFTSHIFT);
            k.insert(17); // W
            let mut b = buttons_mutex.lock().unwrap();
            b.insert(Key::BTN_LEFT.0);
        }

        // Poison keys_mutex via an intentional thread panic while locked
        let _ = std::thread::scope(|s| {
            s.spawn(|| {
                let _guard = keys_mutex.lock().unwrap();
                panic!("simulate panic while holding held_keys");
            })
            .join()
        });
        assert!(keys_mutex.is_poisoned());

        let recovered_keys = lock_unpoisoned(&keys_mutex);
        let recovered_buttons = lock_unpoisoned(&buttons_mutex);
        let events = build_release_events(&recovered_keys, &recovered_buttons);
        let codes: Vec<u16> = events.iter().map(|e| e.code()).collect();
        assert!(codes.contains(&17));
        assert!(codes.contains(&Key::BTN_LEFT.0));
        assert!(codes.contains(&evdev_codes::KEY_LEFTSHIFT));
        assert_eq!(
            codes.iter().filter(|&&c| c == evdev_codes::KEY_LEFTSHIFT).count(),
            1
        );
        assert!(events.iter().all(|e| e.value() == 0));
    }
}
