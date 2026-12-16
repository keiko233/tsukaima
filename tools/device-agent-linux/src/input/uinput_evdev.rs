//! Persistent `/dev/uinput` VirtualDevice + physical `/dev/input/event*` human-input monitor
//! (pure Rust `evdev`, enabled by default).

use crate::input::coords::InputCoordinateMapper;
use crate::input::keymap::{
    evdev_codes, key_name_to_evdev, mouse_button_to_evdev, text_to_keystrokes,
};
use crate::input::{execute_step_default, HumanIntervention, InputBackend};
use crate::protocol::binary::{FastInputAction, FastInputPayload};
use crate::protocol::control::{now_ms, ActionStep};
use anyhow::Result;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[cfg(feature = "uinput")]
pub struct UinputEvdevBackend {
    device: Mutex<evdev::uinput::VirtualDevice>,
    mapper: InputCoordinateMapper,
    held_keys: Mutex<HashSet<u16>>,
    last_physical_input_ms: Arc<AtomicU64>,
    stop_flag: Arc<AtomicBool>,
}

#[cfg(feature = "uinput")]
impl UinputEvdevBackend {
    pub fn open(mapper: InputCoordinateMapper) -> Result<Self> {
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
        rel.insert(RelativeAxisType::REL_WHEEL);
        rel.insert(RelativeAxisType::REL_HWHEEL);

        let abs_x = UinputAbsSetup::new(
            AbsoluteAxisType::ABS_X,
            AbsInfo::new(0, 0, 65_535, 0, 0, 1),
        );
        let abs_y = UinputAbsSetup::new(
            AbsoluteAxisType::ABS_Y,
            AbsInfo::new(0, 0, 65_535, 0, 0, 1),
        );

        let device = VirtualDeviceBuilder::new()?
            .name("Tsukaima Virtual Input")
            .with_keys(&keys)?
            .with_relative_axes(&rel)?
            .with_absolute_axis(&abs_x)?
            .with_absolute_axis(&abs_y)?
            .build()?;

        let last_physical_input_ms = Arc::new(AtomicU64::new(0));
        let stop_flag = Arc::new(AtomicBool::new(false));
        spawn_physical_input_monitor(Arc::clone(&last_physical_input_ms), Arc::clone(&stop_flag));

        Ok(Self {
            device: Mutex::new(device),
            mapper,
            held_keys: Mutex::new(HashSet::new()),
            last_physical_input_ms,
            stop_flag,
        })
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
        self.stop_flag.store(true, Ordering::Relaxed);
    }
}

/// Scans readable non-Tsukaima `/dev/input/event*` devices in non-blocking mode
/// to detect physical keyboard/mouse input for `human.intervened`.
#[cfg(feature = "uinput")]
fn spawn_physical_input_monitor(
    last_physical_input_ms: Arc<AtomicU64>,
    stop_flag: Arc<AtomicBool>,
) {
    use std::os::fd::AsRawFd;

    let _ = std::thread::Builder::new()
        .name("tsukaima-evdev-monitor".into())
        .spawn(move || {
            let mut devices: Vec<evdev::Device> = Vec::new();
            for (_path, dev) in evdev::enumerate() {
                let name = dev.name().unwrap_or("");
                if name.contains("Tsukaima") {
                    continue;
                }
                let has_keys = dev.supported_keys().is_some();
                let has_rel = dev.supported_relative_axes().is_some();
                if !has_keys && !has_rel {
                    continue;
                }
                // Set O_NONBLOCK so fetch_events never stalls the monitor loop.
                let fd = dev.as_raw_fd();
                unsafe {
                    extern "C" {
                        fn fcntl(fd: i32, cmd: i32, ...) -> i32;
                    }
                    const F_GETFL: i32 = 3;
                    const F_SETFL: i32 = 4;
                    const O_NONBLOCK: i32 = 0o4000;
                    let flags = fcntl(fd, F_GETFL);
                    if flags >= 0 {
                        fcntl(fd, F_SETFL, flags | O_NONBLOCK);
                    }
                }
                devices.push(dev);
            }

            if devices.is_empty() {
                tracing::debug!(
                    "no readable physical /dev/input/event* devices; evdev physical-input monitor inactive"
                );
                return;
            }

            tracing::info!(
                device_count = devices.len(),
                "monitoring physical /dev/input/event* devices for human intervention"
            );

            while !stop_flag.load(Ordering::Relaxed) {
                let mut saw_input = false;
                for dev in &mut devices {
                    match dev.fetch_events() {
                        Ok(iter) => {
                            for ev in iter {
                                if ev.event_type() == evdev::EventType::KEY
                                    || ev.event_type() == evdev::EventType::RELATIVE
                                    || ev.event_type() == evdev::EventType::ABSOLUTE
                                {
                                    saw_input = true;
                                }
                            }
                        }
                        Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {}
                        Err(_) => {}
                    }
                }
                if saw_input {
                    last_physical_input_ms.store(now_ms(), Ordering::Relaxed);
                }
                std::thread::sleep(Duration::from_millis(40));
            }
        });
}

#[cfg(feature = "uinput")]
impl InputBackend for UinputEvdevBackend {
    fn backend_name(&self) -> &'static str {
        "uinput-evdev"
    }

    fn coordinate_mapper(&self) -> InputCoordinateMapper {
        self.mapper
    }

    fn inject_fast_input(&self, action: FastInputAction, payload: FastInputPayload) -> Result<()> {
        use evdev::{AbsoluteAxisType, EventType, InputEvent, RelativeAxisType};

        let (ax, ay) = self
            .mapper
            .normalized_to_uinput_abs(payload.normalized_x(), payload.normalized_y());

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
                let value = if action == FastInputAction::PointerDown {
                    1
                } else {
                    0
                };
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
        self.last_physical_input_ms.load(Ordering::Relaxed)
    }

    fn last_human_intervention(&self) -> Option<HumanIntervention> {
        let ts = self.last_human_input_ms();
        if ts > 0 {
            Some(HumanIntervention {
                reason: "physical_evdev_input".into(),
                cooldown_ms: 5_000,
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
}

#[cfg(not(feature = "uinput"))]
impl InputBackend for UinputEvdevBackend {
    fn backend_name(&self) -> &'static str {
        "uinput-evdev"
    }

    fn coordinate_mapper(&self) -> InputCoordinateMapper {
        unreachable!()
    }

    fn inject_fast_input(&self, _action: FastInputAction, _payload: FastInputPayload) -> Result<()> {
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
