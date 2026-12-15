//! Persistent `/dev/uinput` VirtualDevice + physical input monitor
//! (enabled with `--features uinput` / `--features native-uinput`).

use crate::input::coords::InputCoordinateMapper;
use crate::protocol::binary::{FastInputAction, FastInputPayload};
use anyhow::Result;

#[cfg(feature = "uinput")]
pub struct UinputEvdevBackend {
    device: std::sync::Mutex<evdev::uinput::VirtualDevice>,
    mapper: InputCoordinateMapper,
    last_physical_input_ms: std::sync::Arc<std::sync::atomic::AtomicU64>,
}

#[cfg(feature = "uinput")]
impl UinputEvdevBackend {
    pub fn open(mapper: InputCoordinateMapper) -> Result<Self> {
        use evdev::uinput::VirtualDeviceBuilder;
        use evdev::{AbsInfo, AbsoluteAxisType, AttributeSet, Key, RelativeAxisType, UinputAbsSetup};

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

        Ok(Self {
            device: std::sync::Mutex::new(device),
            mapper,
            last_physical_input_ms: std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0)),
        })
    }

    pub fn inject(&self, action: FastInputAction, payload: FastInputPayload) -> Result<()> {
        use evdev::{AbsoluteAxisType, EventType, InputEvent, Key, RelativeAxisType};

        let mut dev = self
            .device
            .lock()
            .map_err(|_| anyhow::anyhow!("uinput mutex poisoned"))?;

        let (ax, ay) = self
            .mapper
            .normalized_to_uinput_abs(payload.normalized_x(), payload.normalized_y());

        match action {
            FastInputAction::PointerMove => {
                dev.emit(&[
                    InputEvent::new(EventType::ABSOLUTE, AbsoluteAxisType::ABS_X.0, ax),
                    InputEvent::new(EventType::ABSOLUTE, AbsoluteAxisType::ABS_Y.0, ay),
                ])?;
            }
            FastInputAction::PointerDown | FastInputAction::PointerUp => {
                let value = if action == FastInputAction::PointerDown { 1 } else { 0 };
                let btn = match payload.code {
                    1 => Key::BTN_LEFT.0,
                    2 => Key::BTN_MIDDLE.0,
                    3 => Key::BTN_RIGHT.0,
                    4 => Key::BTN_SIDE.0,
                    5 => Key::BTN_EXTRA.0,
                    _ => Key::BTN_LEFT.0,
                };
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
                    dev.emit(&events)?;
                }
            }
            FastInputAction::KeyDown | FastInputAction::KeyUp => {
                let value = if action == FastInputAction::KeyDown { 1 } else { 0 };
                dev.emit(&[InputEvent::new(EventType::KEY, payload.code, value)])?;
            }
        }
        Ok(())
    }

    pub fn last_physical_input_ms(&self) -> u64 {
        self.last_physical_input_ms
            .load(std::sync::atomic::Ordering::Relaxed)
    }
}

#[cfg(not(feature = "uinput"))]
pub struct UinputEvdevBackend;

#[cfg(not(feature = "uinput"))]
impl UinputEvdevBackend {
    pub fn open(_mapper: InputCoordinateMapper) -> Result<Self> {
        anyhow::bail!(
            "uinput/evdev input backend is not compiled in; rebuild with `--features native-uinput`"
        )
    }

    pub fn inject(&self, _action: FastInputAction, _payload: FastInputPayload) -> Result<()> {
        unreachable!()
    }

    pub fn last_physical_input_ms(&self) -> u64 {
        0
    }
}
