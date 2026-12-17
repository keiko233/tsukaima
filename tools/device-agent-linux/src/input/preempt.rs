//! Single-writer preemption coordinator (`PreemptCoordinator`) with CSPRNG 64-bit
//! `agent_boot_nonce`, monotonic `device_preempt_seq` & `topology_version`, and
//! zero-polling async `/dev/input/event*` physical human-input monitoring via `evdev::EventStream`.

use crate::input::InputBackend;
use crate::protocol::binary::{is_valid_hex_nonce64, DualFenceToken};
use crate::protocol::control::now_ms;
use std::io::Read;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::{watch, Notify};

static FALLBACK_NONCE_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Generates a CSPRNG 64-bit boot nonce (`16` lowercase hex chars) from `/dev/urandom`,
/// falling back to a SplitMix64 mixer if `/dev/urandom` is inaccessible in a restricted sandbox.
pub fn generate_csprng_boot_nonce() -> String {
    let mut buf = [0u8; 8];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        if f.read_exact(&mut buf).is_ok() {
            let val = u64::from_be_bytes(buf);
            if val != 0 {
                return format!("{val:016x}");
            }
        }
    }

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0x9E37_79B9_7F4A_7C15);
    let pid = std::process::id() as u64;
    let seq = FALLBACK_NONCE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut z = nanos ^ (pid.rotate_left(17)) ^ (seq.wrapping_mul(0xBF58_476D_1CE4_E5B9));
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^= z >> 31;
    if z == 0 {
        z = 0x517C_C1B7_2722_0A95;
    }
    format!("{z:016x}")
}

/// Hardware capability summary used to classify whether an `/dev/input/event*` node
/// is a genuine human keyboard, mouse, touchpad, or touchscreen (versus accelerometers,
/// ambient light sensors, audio jack switches, or Tsukaima's own virtual uinput device).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct EvdevDeviceCaps {
    pub has_key_a: bool,
    pub has_key_enter: bool,
    pub has_btn_left: bool,
    pub has_btn_touch: bool,
    pub has_rel_x: bool,
    pub has_abs_x: bool,
}

/// Pure predicate verifying whether an input device with `name` and `caps` is a genuine
/// physical human input device that should trigger preemption.
pub fn is_genuine_human_evdev_criteria(name: &str, caps: EvdevDeviceCaps) -> bool {
    if name.contains("Tsukaima") || name.to_ascii_lowercase().contains("tsukaima") {
        return false;
    }
    let is_keyboard = caps.has_key_a && caps.has_key_enter;
    let is_pointer_or_touch =
        (caps.has_btn_left || caps.has_btn_touch) && (caps.has_rel_x || caps.has_abs_x);
    is_keyboard || is_pointer_or_touch
}

#[cfg(feature = "uinput")]
pub fn is_genuine_human_evdev_device(dev: &evdev::Device) -> bool {
    use evdev::{AbsoluteAxisType, Key, RelativeAxisType};

    let name = dev.name().unwrap_or("");
    let keys = dev.supported_keys();
    let rel = dev.supported_relative_axes();
    let abs = dev.supported_absolute_axes();

    let caps = EvdevDeviceCaps {
        has_key_a: keys.is_some_and(|k| k.contains(Key::KEY_A)),
        has_key_enter: keys.is_some_and(|k| k.contains(Key::KEY_ENTER)),
        has_btn_left: keys.is_some_and(|k| k.contains(Key::BTN_LEFT)),
        has_btn_touch: keys.is_some_and(|k| k.contains(Key::BTN_TOUCH)),
        has_rel_x: rel.is_some_and(|r| r.contains(RelativeAxisType::REL_X)),
        has_abs_x: abs.is_some_and(|a| a.contains(AbsoluteAxisType::ABS_X)),
    };
    is_genuine_human_evdev_criteria(name, caps)
}

/// Snapshot of the latest physical human preemption signal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreemptSnapshot {
    pub agent_boot_nonce: String,
    pub device_preempt_seq: u64,
    pub topology_version: u64,
    pub last_human_input_ms: u64,
    pub reason: String,
    pub cooldown_ms: u64,
}

/// Shared coordinator mounted across ALL Linux input backends (`UinputEvdevBackend`,
/// `WaylandPortalInput`, `X11XTestBackend`, and `MockInputBackend`).
pub struct PreemptCoordinator {
    agent_boot_nonce: String,
    device_preempt_seq: AtomicU64,
    topology_version: AtomicU64,
    last_human_input_ms: AtomicU64,
    cooldown_ms: AtomicU64,
    last_reason: Mutex<String>,
    notify: Notify,
}

impl Default for PreemptCoordinator {
    fn default() -> Self {
        Self {
            agent_boot_nonce: generate_csprng_boot_nonce(),
            device_preempt_seq: AtomicU64::new(0),
            topology_version: AtomicU64::new(1),
            last_human_input_ms: AtomicU64::new(0),
            cooldown_ms: AtomicU64::new(5_000),
            last_reason: Mutex::new("physical_evdev_input".to_string()),
            notify: Notify::new(),
        }
    }
}

impl PreemptCoordinator {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn with_boot_nonce(
        agent_boot_nonce: impl Into<String>,
        topology_version: u64,
    ) -> Arc<Self> {
        let nonce = agent_boot_nonce.into();
        let valid_nonce = if is_valid_hex_nonce64(&nonce) {
            nonce
        } else {
            generate_csprng_boot_nonce()
        };
        Arc::new(Self {
            agent_boot_nonce: valid_nonce,
            device_preempt_seq: AtomicU64::new(0),
            topology_version: AtomicU64::new(topology_version),
            last_human_input_ms: AtomicU64::new(0),
            cooldown_ms: AtomicU64::new(5_000),
            last_reason: Mutex::new("physical_evdev_input".to_string()),
            notify: Notify::new(),
        })
    }

    pub fn agent_boot_nonce(&self) -> &str {
        &self.agent_boot_nonce
    }

    pub fn device_preempt_seq(&self) -> u64 {
        self.device_preempt_seq.load(Ordering::Acquire)
    }

    pub fn topology_version(&self) -> u64 {
        self.topology_version.load(Ordering::Acquire)
    }

    pub fn set_topology_version(&self, version: u64) {
        self.topology_version.store(version, Ordering::Release);
    }

    pub fn bump_topology_version(&self) -> u64 {
        self.topology_version.fetch_add(1, Ordering::AcqRel) + 1
    }

    pub fn last_human_input_ms(&self) -> u64 {
        self.last_human_input_ms.load(Ordering::Acquire)
    }

    pub fn cooldown_ms(&self) -> u64 {
        self.cooldown_ms.load(Ordering::Acquire)
    }

    pub fn last_reason(&self) -> String {
        self.last_reason
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| "physical_input".to_string())
    }

    pub fn snapshot(&self) -> PreemptSnapshot {
        PreemptSnapshot {
            agent_boot_nonce: self.agent_boot_nonce.clone(),
            device_preempt_seq: self.device_preempt_seq(),
            topology_version: self.topology_version(),
            last_human_input_ms: self.last_human_input_ms(),
            reason: self.last_reason(),
            cooldown_ms: self.cooldown_ms(),
        }
    }

    pub fn current_fence(&self, runner_run_epoch: u64) -> DualFenceToken {
        DualFenceToken {
            agent_boot_nonce: self.agent_boot_nonce.clone(),
            device_preempt_seq: self.device_preempt_seq(),
            runner_run_epoch,
            topology_version: self.topology_version(),
        }
    }

    pub fn notified(&self) -> tokio::sync::futures::Notified<'_> {
        self.notify.notified()
    }

    /// Atomically records physical human input, bumps `device_preempt_seq`, releases all held
    /// virtual keys/modifiers immediately, and wakes all awaiting fast-path tasks in `< 1ms`.
    pub fn record_human_preempt(
        &self,
        reason: &str,
        cooldown_ms: u64,
        input_backend: Option<&dyn InputBackend>,
    ) -> (u64, u64) {
        let now = now_ms().max(1);
        let mut prev_ts = self.last_human_input_ms.load(Ordering::Acquire);
        let next_ts = loop {
            let candidate = now.max(prev_ts.saturating_add(1));
            match self.last_human_input_ms.compare_exchange_weak(
                prev_ts,
                candidate,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => break candidate,
                Err(actual) => prev_ts = actual,
            }
        };

        self.cooldown_ms.store(cooldown_ms, Ordering::Release);
        if let Ok(mut guard) = self.last_reason.lock() {
            *guard = reason.to_string();
        }
        let next_seq = self.device_preempt_seq.fetch_add(1, Ordering::AcqRel) + 1;

        if let Some(backend) = input_backend {
            if let Err(err) = backend.release_all_keys() {
                tracing::warn!(%err, "failed to release held virtual keys on human preemption");
            }
        }

        self.notify.notify_waiters();
        (next_seq, next_ts)
    }

    /// Spawns standalone async `evdev::EventStream` tasks for every readable genuine physical
    /// human `/dev/input/event*` device (excluding `"Tsukaima"` virtual devices and non-human
    /// sensors). Returns the number of monitored physical devices (`0` if `/dev/input` is
    /// inaccessible, allowing `main.rs` to activate `CursorVelocityProbe` as a fallback).
    #[cfg(feature = "uinput")]
    pub fn spawn_evdev_monitor(
        self: &Arc<Self>,
        input_backend: Arc<dyn InputBackend>,
        shutdown: watch::Receiver<bool>,
    ) -> usize {
        use evdev::EventType;

        let mut monitored = 0usize;
        for (path, dev) in evdev::enumerate() {
            if !is_genuine_human_evdev_device(&dev) {
                tracing::debug!(
                    path = %path.display(),
                    name = dev.name().unwrap_or("<unnamed>"),
                    "skipping non-human or virtual evdev node"
                );
                continue;
            }
            let dev_name = dev.name().unwrap_or("unknown").to_string();
            let mut stream = match dev.into_event_stream() {
                Ok(s) => s,
                Err(err) => {
                    tracing::debug!(
                        path = %path.display(),
                        name = %dev_name,
                        %err,
                        "unable to convert evdev device into async EventStream"
                    );
                    continue;
                }
            };

            monitored += 1;
            let coord = Arc::clone(self);
            let backend = Arc::clone(&input_backend);
            let mut stop_rx = shutdown.clone();
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = stop_rx.changed() => {
                            if *stop_rx.borrow() {
                                break;
                            }
                        }
                        ev_res = stream.next_event() => {
                            match ev_res {
                                Ok(ev) => {
                                    let kind = ev.event_type();
                                    if kind == EventType::KEY
                                        || kind == EventType::RELATIVE
                                        || kind == EventType::ABSOLUTE
                                    {
                                        // Zero InFlightMotionWindow on physical evdev channel:
                                        // virtual uinput devices are already excluded by name/caps,
                                        // so any physical evdev event preempts immediately.
                                        coord.record_human_preempt(
                                            "physical_evdev_input",
                                            5_000,
                                            Some(backend.as_ref()),
                                        );
                                    }
                                }
                                Err(err) => {
                                    tracing::debug!(name = %dev_name, %err, "evdev EventStream closed");
                                    break;
                                }
                            }
                        }
                    }
                }
            });
        }

        if monitored > 0 {
            tracing::info!(
                device_count = monitored,
                "spawned async evdev::EventStream physical human-preemption monitors"
            );
        } else {
            tracing::debug!("no readable physical human /dev/input/event* streams available");
        }

        monitored
    }

    #[cfg(not(feature = "uinput"))]
    pub fn spawn_evdev_monitor(
        self: &Arc<Self>,
        _input_backend: Arc<dyn InputBackend>,
        _shutdown: watch::Receiver<bool>,
    ) -> usize {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::input::coords::InputCoordinateMapper;
    use crate::input::MockInputBackend;
    use crate::protocol::control::Resolution;
    use std::time::{Duration, Instant};

    #[test]
    fn csprng_boot_nonce_is_16_lowercase_hex_and_unique() {
        let n1 = generate_csprng_boot_nonce();
        let n2 = generate_csprng_boot_nonce();
        assert!(is_valid_hex_nonce64(&n1), "invalid nonce: {n1}");
        assert!(is_valid_hex_nonce64(&n2), "invalid nonce: {n2}");
        assert_ne!(n1, n2);
    }

    #[test]
    fn genuine_human_evdev_filter_excludes_tsukaima_and_sensors() {
        // Tsukaima virtual uinput device must NEVER self-preempt even if it has keyboard + pointer caps
        let full_caps = EvdevDeviceCaps {
            has_key_a: true,
            has_key_enter: true,
            has_btn_left: true,
            has_btn_touch: false,
            has_rel_x: true,
            has_abs_x: true,
        };
        assert!(!is_genuine_human_evdev_criteria(
            "Tsukaima Virtual Input",
            full_caps
        ));

        // Accelerometer / ALS / gyroscope: ABS_X without BTN_LEFT or BTN_TOUCH
        let accel_caps = EvdevDeviceCaps {
            has_abs_x: true,
            ..Default::default()
        };
        assert!(!is_genuine_human_evdev_criteria(
            "ST LIS3LV02DL Accelerometer",
            accel_caps
        ));

        // Power button or audio jack switch without KEY_A + KEY_ENTER
        let power_btn = EvdevDeviceCaps {
            has_key_enter: false,
            has_key_a: false,
            ..Default::default()
        };
        assert!(!is_genuine_human_evdev_criteria("Power Button", power_btn));

        // Genuine physical keyboard (KEY_A + KEY_ENTER)
        let kbd = EvdevDeviceCaps {
            has_key_a: true,
            has_key_enter: true,
            ..Default::default()
        };
        assert!(is_genuine_human_evdev_criteria(
            "AT Translated Set 2 keyboard",
            kbd
        ));

        // Genuine physical mouse (BTN_LEFT + REL_X)
        let mouse = EvdevDeviceCaps {
            has_btn_left: true,
            has_rel_x: true,
            ..Default::default()
        };
        assert!(is_genuine_human_evdev_criteria(
            "Logitech USB Receiver",
            mouse
        ));

        // Genuine touchpad / touchscreen (BTN_TOUCH + ABS_X)
        let touchpad = EvdevDeviceCaps {
            has_btn_touch: true,
            has_abs_x: true,
            ..Default::default()
        };
        assert!(is_genuine_human_evdev_criteria(
            "ELAN0676:00 04F3:3195 Touchpad",
            touchpad
        ));
    }

    #[tokio::test]
    async fn preempt_coordinator_increments_seq_releases_keys_and_wakes_waiters_immediately() {
        let coord = PreemptCoordinator::new();
        assert_eq!(coord.device_preempt_seq(), 0);

        let mapper = InputCoordinateMapper::new(
            Resolution {
                width: 1920,
                height: 1080,
            },
            1.0,
        );
        let mock_input = Arc::new(MockInputBackend::new(mapper));

        let coord_waiter = Arc::clone(&coord);
        let waiter = tokio::spawn(async move {
            coord_waiter.notified().await;
            coord_waiter.device_preempt_seq()
        });
        tokio::task::yield_now().await;

        let t0 = Instant::now();
        let (seq, ts) =
            coord.record_human_preempt("physical_evdev_input", 5_000, Some(mock_input.as_ref()));
        let observed_seq = tokio::time::timeout(Duration::from_millis(20), waiter)
            .await
            .expect("notified() must wake immediately")
            .unwrap();

        assert!(t0.elapsed() < Duration::from_millis(20));
        assert_eq!(seq, 1);
        assert_eq!(observed_seq, 1);
        assert!(ts > 0);
        assert_eq!(mock_input.release_all_keys_count(), 1);
    }
}
