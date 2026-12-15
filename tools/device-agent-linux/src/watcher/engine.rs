//! EdgeWatcherEngine supporting `frame_delta`, `roi_luma`, `text_match`, and `ui_selector`.

use crate::a11y::AccessibilityBackend;
use crate::capture::ring_buffer::RawFrame;
use crate::capture::CaptureBackend;
use crate::protocol::control::{
    now_ms, NodeEnvelope, NodeEventPayload, UiSelector, WatcherCondition, WatcherSpec,
};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

struct ActiveWatcher {
    spec: WatcherSpec,
    handle: JoinHandle<()>,
}

pub struct EdgeWatcherEngine {
    node_id: String,
    capture: Arc<dyn CaptureBackend>,
    a11y: Arc<dyn AccessibilityBackend>,
    event_tx: mpsc::UnboundedSender<NodeEnvelope>,
    watchers: Arc<Mutex<HashMap<String, ActiveWatcher>>>,
    event_seq: Arc<AtomicU64>,
}

impl EdgeWatcherEngine {
    pub fn new(
        node_id: String,
        capture: Arc<dyn CaptureBackend>,
        a11y: Arc<dyn AccessibilityBackend>,
        event_tx: mpsc::UnboundedSender<NodeEnvelope>,
    ) -> Self {
        Self {
            node_id,
            capture,
            a11y,
            event_tx,
            watchers: Arc::new(Mutex::new(HashMap::new())),
            event_seq: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn upsert(&self, spec: WatcherSpec) {
        self.remove(&spec.watcher_id);

        let watcher_id = spec.watcher_id.clone();
        let node_id = self.node_id.clone();
        let capture = Arc::clone(&self.capture);
        let a11y = Arc::clone(&self.a11y);
        let event_tx = self.event_tx.clone();
        let watchers_map = Arc::clone(&self.watchers);
        let event_seq = Arc::clone(&self.event_seq);
        let spec_clone = spec.clone();

        let handle = tokio::spawn(async move {
            let interval_ms = spec_clone.interval_ms.clamp(200, 60_000);
            let mut ticker = tokio::time::interval(Duration::from_millis(interval_ms));
            let mut prev_frame: Option<RawFrame> = None;

            loop {
                ticker.tick().await;
                let triggered = evaluate_condition(
                    &spec_clone.condition,
                    capture.as_ref(),
                    a11y.as_ref(),
                    &mut prev_frame,
                );
                if let Some(detail) = triggered {
                    let seq = event_seq.fetch_add(1, Ordering::Relaxed) + 1;
                    let env = NodeEnvelope::Event {
                        node_id: node_id.clone(),
                        payload: NodeEventPayload::WatcherTriggered {
                            watcher_id: spec_clone.watcher_id.clone(),
                            target_id: spec_clone.target_id.clone(),
                            detail,
                            occurred_at_ms: now_ms(),
                            goal_id: spec_clone.goal_id.clone(),
                            event_seq: Some(seq),
                        },
                    };
                    let _ = event_tx.send(env);
                    if spec_clone.once {
                        if let Ok(mut map) = watchers_map.lock() {
                            map.remove(&spec_clone.watcher_id);
                        }
                        break;
                    }
                }
            }
        });

        if let Ok(mut map) = self.watchers.lock() {
            map.insert(watcher_id, ActiveWatcher { spec, handle });
        }
    }

    pub fn remove(&self, watcher_id: &str) -> bool {
        if let Ok(mut map) = self.watchers.lock() {
            if let Some(active) = map.remove(watcher_id) {
                active.handle.abort();
                return true;
            }
        }
        false
    }

    pub fn clear_for_target(&self, target_id: &str) -> usize {
        let mut removed = 0;
        if let Ok(mut map) = self.watchers.lock() {
            let keys: Vec<String> = map
                .iter()
                .filter(|(_, w)| w.spec.target_id == target_id)
                .map(|(k, _)| k.clone())
                .collect();
            for k in keys {
                if let Some(active) = map.remove(&k) {
                    active.handle.abort();
                    removed += 1;
                }
            }
        }
        removed
    }

    pub fn clear_all(&self) -> usize {
        let mut removed = 0;
        if let Ok(mut map) = self.watchers.lock() {
            for (_, active) in map.drain() {
                active.handle.abort();
                removed += 1;
            }
        }
        removed
    }

    pub fn active_count(&self) -> usize {
        self.watchers.lock().map(|m| m.len()).unwrap_or(0)
    }
}

pub fn evaluate_condition(
    condition: &WatcherCondition,
    capture: &dyn CaptureBackend,
    a11y: &dyn AccessibilityBackend,
    prev_frame: &mut Option<RawFrame>,
) -> Option<String> {
    match condition {
        WatcherCondition::FrameDelta { roi, threshold } => {
            let current = capture.capture_frame().ok()?;
            let prev = prev_frame.replace(current.clone());
            let Some(previous) = prev else {
                return None;
            };
            let delta = current.compute_frame_delta(&previous, *roi).ok()?;
            if delta >= *threshold {
                Some(format!(
                    "frame_delta={delta:.4} >= threshold={threshold:.4}"
                ))
            } else {
                None
            }
        }
        WatcherCondition::RoiLuma {
            roi,
            threshold,
            comparator,
        } => {
            let current = capture.capture_frame().ok()?;
            let luma = current.compute_roi_luma(*roi).ok()?;
            let matched = match comparator.as_str() {
                "gt" => luma > *threshold,
                _ => luma < *threshold,
            };
            if matched {
                Some(format!(
                    "roi_luma={luma:.2} {comparator} threshold={threshold:.2}"
                ))
            } else {
                None
            }
        }
        WatcherCondition::TextMatch {
            pattern,
            case_sensitive,
        } => {
            let nodes = a11y.query_ui_tree(250).ok()?;
            let sensitive = case_sensitive.unwrap_or(false);
            let needle = if sensitive {
                pattern.clone()
            } else {
                pattern.to_lowercase()
            };
            for node in nodes {
                for field in [
                    node.label.as_deref(),
                    node.value.as_deref(),
                    node.content_description.as_deref(),
                ]
                .into_iter()
                .flatten()
                {
                    let hay = if sensitive {
                        field.to_string()
                    } else {
                        field.to_lowercase()
                    };
                    if hay.contains(&needle) {
                        return Some(format!(
                            "text_match '{pattern}' on {} ({})",
                            node.node_ref, node.role
                        ));
                    }
                }
            }
            None
        }
        WatcherCondition::UiSelector {
            role,
            resource_id,
            label_contains,
            checked,
            enabled,
            focused,
        } => {
            let nodes = a11y.query_ui_tree(250).ok()?;
            let selector = UiSelector {
                role: role.clone(),
                resource_id: resource_id.clone(),
                label_contains: label_contains.clone(),
                checked: *checked,
                enabled: *enabled,
                focused: *focused,
                ..Default::default()
            };
            for node in nodes {
                if selector.matches(&node) {
                    return Some(format!(
                        "ui_selector matched {} ({})",
                        node.node_ref, node.role
                    ));
                }
            }
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::a11y::MockAccessibilityBackend;
    use crate::capture::MockCaptureBackend;
    use crate::protocol::control::NormalizedBounds;

    #[test]
    fn evaluates_all_four_watcher_conditions() {
        let capture = MockCaptureBackend::new(32, 32);
        let a11y = MockAccessibilityBackend::new();
        let mut prev = None;

        // 1. roi_luma
        capture.set_solid_rgba(Some([20, 20, 20, 255]));
        let roi = NormalizedBounds {
            x: 0.0,
            y: 0.0,
            width: 1000.0,
            height: 1000.0,
        };
        let luma_cond = WatcherCondition::RoiLuma {
            roi,
            threshold: 50.0,
            comparator: "lt".into(),
        };
        assert!(evaluate_condition(&luma_cond, &capture, &a11y, &mut prev).is_some());

        // 2. frame_delta
        let delta_cond = WatcherCondition::FrameDelta {
            roi: None,
            threshold: 0.2,
        };
        assert!(evaluate_condition(&delta_cond, &capture, &a11y, &mut prev).is_none());
        capture.set_solid_rgba(Some([240, 240, 240, 255]));
        assert!(evaluate_condition(&delta_cond, &capture, &a11y, &mut prev).is_some());

        // 3. text_match
        let text_cond = WatcherCondition::TextMatch {
            pattern: "continue".into(),
            case_sensitive: Some(false),
        };
        assert!(evaluate_condition(&text_cond, &capture, &a11y, &mut prev).is_some());

        // 4. ui_selector
        let sel_cond = WatcherCondition::UiSelector {
            role: Some("textbox".into()),
            resource_id: Some("input_search".into()),
            label_contains: None,
            checked: None,
            enabled: Some(true),
            focused: Some(true),
        };
        assert!(evaluate_condition(&sel_cond, &capture, &a11y, &mut prev).is_some());
    }
}
