//! Text JSON control plane protocol types matching
//! `packages/contracts/src/device-control-protocol.ts` and `device-control.ts`.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const DEVICE_EXEC_OUTPUT_MAX_CHARS: usize = 32_000;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct NormalizedBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Resolution {
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ActiveApp {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiNode {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actions: Option<Vec<String>>,
    pub bounds: NormalizedBounds,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checkable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub depth: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub editable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focused: Option<bool>,
    pub interactive: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password: Option<bool>,
    #[serde(rename = "ref")]
    pub node_ref: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_id: Option<String>,
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scrollable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UiSelector {
    pub checked: Option<bool>,
    pub editable: Option<bool>,
    pub enabled: Option<bool>,
    pub focused: Option<bool>,
    pub index: Option<usize>,
    pub interactive: Option<bool>,
    pub label_contains: Option<String>,
    pub resource_id: Option<String>,
    pub role: Option<String>,
    pub scrollable: Option<bool>,
    pub selected: Option<bool>,
    pub text_contains: Option<String>,
}

impl UiSelector {
    pub fn matches(&self, node: &UiNode) -> bool {
        if let Some(ref role) = self.role {
            if !node.role.eq_ignore_ascii_case(role) {
                return false;
            }
        }
        if let Some(ref rid) = self.resource_id {
            let node_rid = node.resource_id.as_deref().unwrap_or("").to_lowercase();
            if !node_rid.contains(&rid.to_lowercase()) {
                return false;
            }
        }
        if let Some(query) = self.text_contains.as_deref().or(self.label_contains.as_deref()) {
            let needle = query.to_lowercase();
            let mut hay = String::new();
            for part in [
                node.label.as_deref(),
                node.value.as_deref(),
                node.content_description.as_deref(),
                node.resource_id.as_deref(),
            ]
            .into_iter()
            .flatten()
            {
                if !part.is_empty() {
                    if !hay.is_empty() {
                        hay.push(' ');
                    }
                    hay.push_str(part);
                }
            }
            if !hay.to_lowercase().contains(&needle) {
                return false;
            }
        }
        if let Some(interactive) = self.interactive {
            if node.interactive != interactive {
                return false;
            }
        }
        if let Some(checked) = self.checked {
            if node.checked.unwrap_or(false) != checked {
                return false;
            }
        }
        if let Some(selected) = self.selected {
            if node.selected.unwrap_or(false) != selected {
                return false;
            }
        }
        if let Some(focused) = self.focused {
            if node.focused.unwrap_or(false) != focused {
                return false;
            }
        }
        if let Some(enabled) = self.enabled {
            if node.enabled.unwrap_or(true) != enabled {
                return false;
            }
        }
        if let Some(editable) = self.editable {
            if node.editable.unwrap_or(false) != editable {
                return false;
            }
        }
        if let Some(scrollable) = self.scrollable {
            if node.scrollable.unwrap_or(false) != scrollable {
                return false;
            }
        }
        true
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetDescriptor {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_app: Option<ActiveApp>,
    pub capabilities: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capture_backend: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub human_yield_until_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_backend: Option<String>,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    pub platform: String,
    pub resolution: Resolution,
    pub target_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum NodeEnvelope {
    #[serde(rename = "node.hello", rename_all = "camelCase")]
    Hello {
        node_id: String,
        node_name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        hostname: Option<String>,
        version: String,
        targets: Vec<TargetDescriptor>,
        protocol_version: u32,
        binary_frames: bool,
        video_codecs: Vec<String>,
    },
    #[serde(rename = "node.heartbeat", rename_all = "camelCase")]
    Heartbeat {
        node_id: String,
        sent_at_ms: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        targets: Option<Vec<TargetDescriptor>>,
    },
    #[serde(rename = "node.result", rename_all = "camelCase")]
    Result {
        request_id: String,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        payload: Option<serde_json::Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    #[serde(rename = "node.event", rename_all = "camelCase")]
    Event {
        node_id: String,
        payload: NodeEventPayload,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "event")]
pub enum NodeEventPayload {
    #[serde(rename = "watcher.triggered", rename_all = "camelCase")]
    WatcherTriggered {
        watcher_id: String,
        target_id: String,
        detail: String,
        occurred_at_ms: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        goal_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_seq: Option<u64>,
    },
    #[serde(rename = "human.intervened", rename_all = "camelCase")]
    HumanIntervened {
        target_id: String,
        reason: String,
        cooldown_ms: u64,
        occurred_at_ms: u64,
    },
    #[serde(rename = "targets.updated", rename_all = "camelCase")]
    TargetsUpdated {
        occurred_at_ms: u64,
        targets: Vec<TargetDescriptor>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum HostEnvelope {
    #[serde(rename = "host.welcome", rename_all = "camelCase")]
    Welcome {
        node_id: String,
        accepted_at_ms: u64,
        heartbeat_interval_ms: u64,
        #[serde(default)]
        protocol_version: Option<u32>,
        #[serde(default)]
        binary_frames: Option<bool>,
    },
    #[serde(rename = "host.command", rename_all = "camelCase")]
    Command {
        request_id: String,
        payload: HostCommandPayload,
    },
    #[serde(rename = "host.ping", rename_all = "camelCase")]
    Ping { sent_at_ms: u64 },
}

fn default_true() -> bool {
    true
}
fn default_max_ui_nodes() -> usize {
    80
}
fn default_settle_ms() -> u64 {
    120
}
fn default_exec_timeout_ms() -> u64 {
    15_000
}
fn default_watch_interval_ms() -> u64 {
    1_000
}
fn default_frame_delta_threshold() -> f64 {
    0.08
}
fn default_luma_comparator() -> String {
    "lt".to_string()
}
fn default_wait_ui_timeout_ms() -> u64 {
    3_000
}
fn default_stream_fps() -> u32 {
    30
}
fn default_stream_codec() -> String {
    "h264".to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "command")]
pub enum HostCommandPayload {
    #[serde(rename = "observe")]
    Observe { options: ObserveOptions },
    #[serde(rename = "act")]
    Act { request: ActRequest },
    #[serde(rename = "exec")]
    Exec { request: ExecRequest },
    #[serde(rename = "watch.upsert")]
    WatchUpsert { watcher: WatcherSpec },
    #[serde(rename = "watch.remove", rename_all = "camelCase")]
    WatchRemove { watcher_id: String },
    #[serde(rename = "stream.start", rename_all = "camelCase")]
    StreamStart {
        #[serde(flatten)]
        request: StreamStartRequest,
    },
    #[serde(rename = "stream.stop", rename_all = "camelCase")]
    StreamStop {
        #[serde(default)]
        stream_id: Option<String>,
        #[serde(default)]
        stream_slot: Option<u8>,
        #[serde(default)]
        target_id: Option<String>,
    },
    #[serde(rename = "stream.keyframe", rename_all = "camelCase")]
    StreamKeyframe {
        #[serde(default)]
        stream_id: Option<String>,
        #[serde(default)]
        stream_slot: Option<u8>,
        #[serde(default)]
        target_id: Option<String>,
    },
    #[serde(rename = "emergency_stop", rename_all = "camelCase")]
    EmergencyStop {
        #[serde(default)]
        clear_watchers: Option<bool>,
        #[serde(default)]
        target_id: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObserveOptions {
    pub target_id: String,
    #[serde(default)]
    pub fast_capture: Option<bool>,
    #[serde(default = "default_true")]
    pub include_frame: bool,
    #[serde(default = "default_true")]
    pub include_ui_tree: bool,
    #[serde(default = "default_max_ui_nodes")]
    pub max_ui_nodes: usize,
    #[serde(default)]
    pub roi: Option<NormalizedBounds>,
    #[serde(default = "default_true")]
    pub som_grid: bool,
}

/// JSON metadata carried inside `TSKB 0x02 OBSERVE_BINARY` MetaBytes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObserveBinaryMeta {
    pub request_id: String,
    pub target_id: String,
    pub captured_at_ms: u64,
    pub resolution: Resolution,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_app: Option<ActiveApp>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ui_nodes: Option<Vec<UiNode>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capture_backend: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_backend: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame_unavailable_reason: Option<String>,
}

/// Standard JSON observation result used when `includeFrame == false` or frame unavailable
/// or binaryFrames was not negotiated.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservationResult {
    pub target_id: String,
    pub captured_at_ms: u64,
    pub resolution: Resolution,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_app: Option<ActiveApp>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ui_nodes: Option<Vec<UiNode>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capture_backend: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_backend: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame_unavailable_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ui_tree_skipped_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamStartRequest {
    pub stream_id: String,
    pub target_id: String,
    #[serde(default)]
    pub stream_slot: u8,
    #[serde(default = "default_stream_codec")]
    pub codec: String,
    #[serde(default = "default_stream_fps")]
    pub fps: u32,
    #[serde(default)]
    pub bitrate_kbps: Option<u32>,
    #[serde(default)]
    pub max_width: Option<u32>,
    #[serde(default)]
    pub max_height: Option<u32>,
    #[serde(default)]
    pub jpeg_quality: Option<u8>,
}

/// JSON metadata carried inside `TSKB 0x01 VIDEO_CHUNK` (first frame + keyframes)
/// and `TSKB 0x04 PREVIEW_IMAGE`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoChunkMeta {
    pub stream_id: String,
    pub target_id: String,
    pub width: u32,
    pub height: u32,
    pub codec: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codec_string: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActRequest {
    pub target_id: String,
    pub steps: Vec<ActionStep>,
    #[serde(default)]
    pub observe_after: bool,
    #[serde(default = "default_settle_ms")]
    pub settle_ms: u64,
    #[serde(default = "default_true")]
    pub yield_on_human_input: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum ActionStep {
    #[serde(rename = "pointer", rename_all = "camelCase")]
    Pointer {
        action: String,
        #[serde(default)]
        x: Option<f64>,
        #[serde(default)]
        y: Option<f64>,
        #[serde(default)]
        to_x: Option<f64>,
        #[serde(default)]
        to_y: Option<f64>,
        #[serde(default)]
        delta_y: Option<f64>,
        #[serde(default)]
        duration_ms: Option<u64>,
        #[serde(default)]
        target_ref: Option<String>,
    },
    #[serde(rename = "touch", rename_all = "camelCase")]
    Touch {
        action: String,
        #[serde(default)]
        x: Option<f64>,
        #[serde(default)]
        y: Option<f64>,
        #[serde(default)]
        to_x: Option<f64>,
        #[serde(default)]
        to_y: Option<f64>,
        #[serde(default)]
        duration_ms: Option<u64>,
        #[serde(default)]
        scale: Option<f64>,
        #[serde(default)]
        target_ref: Option<String>,
    },
    #[serde(rename = "a11y", rename_all = "camelCase")]
    A11y {
        action: String,
        #[serde(default)]
        selector: Option<UiSelector>,
        #[serde(default)]
        target_ref: Option<String>,
        #[serde(default)]
        text: Option<String>,
        #[serde(default)]
        duration_ms: Option<u64>,
    },
    #[serde(rename = "keyboard", rename_all = "camelCase")]
    Keyboard {
        action: String,
        #[serde(default)]
        key: Option<String>,
        #[serde(default)]
        keys: Option<Vec<String>>,
        #[serde(default)]
        text: Option<String>,
        #[serde(default)]
        hold_ms: Option<u64>,
    },
    #[serde(rename = "system", rename_all = "camelCase")]
    System {
        action: String,
        #[serde(default)]
        target: Option<String>,
    },
    #[serde(rename = "wait_ui", rename_all = "camelCase")]
    WaitUi {
        #[serde(default)]
        role: Option<String>,
        #[serde(default)]
        resource_id: Option<String>,
        #[serde(default)]
        text_contains: Option<String>,
        #[serde(default)]
        checked: Option<bool>,
        #[serde(default)]
        enabled: Option<bool>,
        #[serde(default)]
        focused: Option<bool>,
        #[serde(default)]
        negate: Option<bool>,
        #[serde(default = "default_wait_ui_timeout_ms")]
        timeout_ms: u64,
    },
    #[serde(rename = "assert_text", rename_all = "camelCase")]
    AssertText {
        text_contains: String,
        #[serde(default)]
        role: Option<String>,
        #[serde(default)]
        resource_id: Option<String>,
        #[serde(default)]
        checked: Option<bool>,
        #[serde(default)]
        negate: Option<bool>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActResult {
    pub ok: bool,
    pub target_id: String,
    pub completed_steps: usize,
    pub total_steps: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aborted_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observation: Option<ObservationResult>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecRequest {
    pub target_id: String,
    pub command: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: Option<HashMap<String, String>>,
    #[serde(default)]
    pub stdin: Option<String>,
    #[serde(default)]
    pub background: bool,
    #[serde(default = "default_exec_timeout_ms")]
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecResult {
    pub ok: bool,
    pub target_id: String,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub duration_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum WatcherCondition {
    #[serde(rename = "text_match", rename_all = "camelCase")]
    TextMatch {
        pattern: String,
        #[serde(default)]
        case_sensitive: Option<bool>,
    },
    #[serde(rename = "ui_selector", rename_all = "camelCase")]
    UiSelector {
        #[serde(default)]
        role: Option<String>,
        #[serde(default)]
        resource_id: Option<String>,
        #[serde(default)]
        label_contains: Option<String>,
        #[serde(default)]
        checked: Option<bool>,
        #[serde(default)]
        enabled: Option<bool>,
        #[serde(default)]
        focused: Option<bool>,
    },
    #[serde(rename = "frame_delta", rename_all = "camelCase")]
    FrameDelta {
        #[serde(default)]
        roi: Option<NormalizedBounds>,
        #[serde(default = "default_frame_delta_threshold")]
        threshold: f64,
    },
    #[serde(rename = "roi_luma", rename_all = "camelCase")]
    RoiLuma {
        roi: NormalizedBounds,
        threshold: f64,
        #[serde(default = "default_luma_comparator")]
        comparator: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatcherSpec {
    pub watcher_id: String,
    pub target_id: String,
    pub condition: WatcherCondition,
    pub created_at_ms: u64,
    #[serde(default = "default_watch_interval_ms")]
    pub interval_ms: u64,
    #[serde(default = "default_true")]
    pub once: bool,
    #[serde(default)]
    pub conversation_id: Option<String>,
    #[serde(default)]
    pub goal_id: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
}

pub fn now_ms() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn now_us() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_micros() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_hello_serializes_expected_fields() {
        let hello = NodeEnvelope::Hello {
            node_id: "linux-box".into(),
            node_name: "Linux Desktop".into(),
            hostname: Some("workstation".into()),
            version: "0.56.0".into(),
            targets: vec![],
            protocol_version: 2,
            binary_frames: true,
            video_codecs: vec!["h264".into(), "jpeg".into()],
        };
        let v: serde_json::Value = serde_json::to_value(&hello).unwrap();
        assert_eq!(v["type"], "node.hello");
        assert_eq!(v["protocolVersion"], 2);
        assert_eq!(v["binaryFrames"], true);
        assert_eq!(v["videoCodecs"], serde_json::json!(["h264", "jpeg"]));
    }

    #[test]
    fn parses_host_command_envelopes() {
        let raw = r#"{
            "type": "host.command",
            "requestId": "req-1",
            "payload": {
                "command": "stream.start",
                "streamId": "str-1",
                "targetId": "linux:display:0",
                "streamSlot": 2,
                "codec": "h264",
                "fps": 30
            }
        }"#;
        let env: HostEnvelope = serde_json::from_str(raw).unwrap();
        match env {
            HostEnvelope::Command {
                request_id,
                payload: HostCommandPayload::StreamStart { request },
            } => {
                assert_eq!(request_id, "req-1");
                assert_eq!(request.stream_id, "str-1");
                assert_eq!(request.stream_slot, 2);
                assert_eq!(request.codec, "h264");
                assert_eq!(request.fps, 30);
            }
            other => panic!("unexpected envelope: {other:?}"),
        }
    }
}
