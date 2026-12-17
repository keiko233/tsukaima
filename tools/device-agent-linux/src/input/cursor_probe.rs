//! Fallback cursor velocity preemption probe (`InFlightMotionWindow`, `40..=80ms`)
//! strictly for no-evdev Wayland environments where compositor cursor position is queryable
//! (such as Hyprland `hyprctl cursorpos`).

use crate::input::preempt::PreemptCoordinator;
use crate::input::InputBackend;
use crate::protocol::control::now_ms;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::process::Command;
use tokio::sync::watch;
use tokio::task::JoinHandle;

pub const MIN_MOTION_WINDOW_MS: u64 = 40;
pub const MAX_MOTION_WINDOW_MS: u64 = 80;
pub const DEFAULT_MOTION_WINDOW_MS: u64 = 60;
pub const DEFAULT_VELOCITY_SPIKE_PX_PER_SEC: f64 = 1_400.0;

#[derive(Debug, Clone, Copy)]
struct ActiveMotionExpectation {
    target_x: f64,
    target_y: f64,
    expires_at_ms: u64,
}

/// Narrow `40..=80ms` expected-motion window used ONLY by the no-evdev compositor cursor
/// polling fallback so agent-injected pointer warps are distinguished from human mouse movement.
#[derive(Debug, Default)]
pub struct InFlightMotionWindow {
    inner: Mutex<Option<ActiveMotionExpectation>>,
}

impl InFlightMotionWindow {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Marks an in-flight agent pointer warp towards logical `(target_x, target_y)` for a
    /// bounded window clamped strictly to `40..=80ms`.
    pub fn mark_agent_motion(&self, target_x: f64, target_y: f64, window_ms: u64) {
        let clamped = window_ms.clamp(MIN_MOTION_WINDOW_MS, MAX_MOTION_WINDOW_MS);
        let expires_at_ms = now_ms().saturating_add(clamped);
        if let Ok(mut guard) = self.inner.lock() {
            *guard = Some(ActiveMotionExpectation {
                target_x,
                target_y,
                expires_at_ms,
            });
        }
    }

    /// Evaluates whether a sampled cursor displacement from `(prev_x, prev_y)` to `(cur_x, cur_y)`
    /// over `dt_sec` represents an unexpected human velocity spike.
    pub fn is_unexpected_human_motion(
        &self,
        prev: (f64, f64),
        cur: (f64, f64),
        dt_sec: f64,
        velocity_threshold_px_per_sec: f64,
        at_ms: u64,
    ) -> bool {
        let (prev_x, prev_y) = prev;
        let (cur_x, cur_y) = cur;
        let dist = ((cur_x - prev_x).powi(2) + (cur_y - prev_y).powi(2)).sqrt();
        if dist < 4.0 || dt_sec <= 0.0 {
            return false;
        }
        let velocity = dist / dt_sec;

        let active = self.inner.lock().ok().and_then(|mut g| {
            if let Some(exp) = *g {
                if at_ms <= exp.expires_at_ms {
                    Some(exp)
                } else {
                    *g = None;
                    None
                }
            } else {
                None
            }
        });

        match active {
            None => velocity >= velocity_threshold_px_per_sec,
            Some(exp) => {
                // Inside the 40..=80ms motion window: if the cursor moved close to the expected
                // target, treat it as our own injection; if it diverged away from the target at
                // high speed, preempt immediately.
                let prev_to_target =
                    ((exp.target_x - prev_x).powi(2) + (exp.target_y - prev_y).powi(2)).sqrt();
                let cur_to_target =
                    ((exp.target_x - cur_x).powi(2) + (exp.target_y - cur_y).powi(2)).sqrt();
                if cur_to_target <= 24.0 || cur_to_target < prev_to_target {
                    false
                } else {
                    velocity >= velocity_threshold_px_per_sec
                }
            }
        }
    }
}

/// Parses `hyprctl cursorpos` plain output (`"1280, 720"`) or JSON (`{"x": 1280, "y": 720}`).
pub fn parse_hyprctl_cursorpos(raw: &str) -> Option<(f64, f64)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with('{') {
        let v: serde_json::Value = serde_json::from_str(trimmed).ok()?;
        let x = v.get("x")?.as_f64()?;
        let y = v.get("y")?.as_f64()?;
        return Some((x, y));
    }
    let mut parts = trimmed.split(',');
    let x = parts.next()?.trim().parse::<f64>().ok()?;
    let y = parts.next()?.trim().parse::<f64>().ok()?;
    Some((x, y))
}

/// Queries compositor cursor position when running under Hyprland (`HYPRLAND_INSTANCE_SIGNATURE`).
pub async fn query_compositor_cursor_pos() -> Option<(f64, f64)> {
    std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE")?;
    let output = tokio::time::timeout(
        Duration::from_millis(45),
        Command::new("hyprctl").arg("cursorpos").output(),
    )
    .await
    .ok()?
    .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_hyprctl_cursorpos(&stdout)
}

pub type CursorQueryFn =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = Option<(f64, f64)>> + Send>> + Send + Sync>;

/// Fallback compositor cursor velocity probe activated ONLY when `0` `/dev/input/event*`
/// devices are readable by the agent user.
pub struct CursorVelocityProbe {
    preempt: Arc<PreemptCoordinator>,
    input_backend: Arc<dyn InputBackend>,
    motion_window: Arc<InFlightMotionWindow>,
    poll_interval: Duration,
    velocity_threshold_px_per_sec: f64,
    query_fn: CursorQueryFn,
}

impl CursorVelocityProbe {
    pub fn new(
        preempt: Arc<PreemptCoordinator>,
        input_backend: Arc<dyn InputBackend>,
        motion_window: Arc<InFlightMotionWindow>,
    ) -> Self {
        Self {
            preempt,
            input_backend,
            motion_window,
            poll_interval: Duration::from_millis(50),
            velocity_threshold_px_per_sec: DEFAULT_VELOCITY_SPIKE_PX_PER_SEC,
            query_fn: Arc::new(|| Box::pin(query_compositor_cursor_pos())),
        }
    }

    pub fn with_custom_query(
        mut self,
        poll_interval_ms: u64,
        velocity_threshold_px_per_sec: f64,
        query_fn: CursorQueryFn,
    ) -> Self {
        let clamped_ms = poll_interval_ms.clamp(MIN_MOTION_WINDOW_MS, MAX_MOTION_WINDOW_MS);
        self.poll_interval = Duration::from_millis(clamped_ms);
        self.velocity_threshold_px_per_sec = velocity_threshold_px_per_sec.max(50.0);
        self.query_fn = query_fn;
        self
    }

    pub fn spawn(self, mut shutdown: watch::Receiver<bool>) -> JoinHandle<()> {
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(self.poll_interval);
            let mut prev_sample: Option<(f64, f64, Instant)> = None;

            loop {
                tokio::select! {
                    _ = shutdown.changed() => {
                        if *shutdown.borrow() {
                            break;
                        }
                    }
                    _ = ticker.tick() => {
                        let Some((cx, cy)) = (self.query_fn)().await else {
                            continue;
                        };
                        let now_inst = Instant::now();
                        if let Some((px, py, prev_inst)) = prev_sample {
                            let dt_sec = now_inst.duration_since(prev_inst).as_secs_f64();
                            if self.motion_window.is_unexpected_human_motion(
                                (px, py),
                                (cx, cy),
                                dt_sec,
                                self.velocity_threshold_px_per_sec,
                                now_ms(),
                            ) {
                                self.preempt.record_human_preempt(
                                    "cursor_velocity_spike",
                                    5_000,
                                    Some(self.input_backend.as_ref()),
                                );
                            }
                        }
                        prev_sample = Some((cx, cy, now_inst));
                    }
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::input::coords::InputCoordinateMapper;
    use crate::input::MockInputBackend;
    use crate::protocol::control::Resolution;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn parses_hyprctl_cursorpos_plain_and_json() {
        assert_eq!(
            parse_hyprctl_cursorpos("1280, 720\n"),
            Some((1280.0, 720.0))
        );
        assert_eq!(
            parse_hyprctl_cursorpos(r#"{"x": 512, "y": 384}"#),
            Some((512.0, 384.0))
        );
        assert_eq!(parse_hyprctl_cursorpos(""), None);
    }

    #[test]
    fn motion_window_suppresses_agent_warp_and_flags_divergent_velocity_spike() {
        let win = InFlightMotionWindow::new();
        let t = now_ms();

        // No active window -> 400px in 0.05s (8000 px/s) triggers spike
        assert!(win.is_unexpected_human_motion((100.0, 100.0), (500.0, 100.0), 0.05, 1400.0, t));

        // Mark expected agent warp towards (500, 100)
        win.mark_agent_motion(500.0, 100.0, 60);
        let t_in = now_ms();
        assert!(!win.is_unexpected_human_motion(
            (100.0, 100.0),
            (495.0, 102.0),
            0.05,
            1400.0,
            t_in
        ));

        // Human yanks cursor in opposite direction (100, 100) -> (100, 450) during window -> triggers!
        assert!(win.is_unexpected_human_motion((100.0, 100.0), (100.0, 450.0), 0.05, 1400.0, t_in));
    }

    #[tokio::test]
    async fn cursor_velocity_probe_preempts_immediately_on_spike() {
        let coord = PreemptCoordinator::new();
        let mapper = InputCoordinateMapper::new(
            Resolution {
                width: 1920,
                height: 1080,
            },
            1.0,
        );
        let input = Arc::new(MockInputBackend::new(mapper));
        let win = InFlightMotionWindow::new();

        let step = Arc::new(AtomicUsize::new(0));
        let step_cl = Arc::clone(&step);
        let query: CursorQueryFn = Arc::new(move || {
            let idx = step_cl.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move {
                match idx {
                    0 => Some((100.0, 100.0)),
                    _ => Some((900.0, 700.0)),
                }
            })
        });

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let probe = CursorVelocityProbe::new(Arc::clone(&coord), input.clone(), win)
            .with_custom_query(40, 1_000.0, query);
        let handle = probe.spawn(shutdown_rx);

        tokio::time::timeout(Duration::from_millis(400), coord.notified())
            .await
            .expect("velocity spike must notify PreemptCoordinator");

        assert!(coord.device_preempt_seq() >= 1);
        assert_eq!(coord.last_reason(), "cursor_velocity_spike");
        assert!(input.release_all_keys_count() >= 1);

        let _ = shutdown_tx.send(true);
        let _ = handle.await;
    }
}
