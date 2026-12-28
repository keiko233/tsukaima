//! Text JSON control plane protocol types matching
//! `packages/contracts/src/device-control-protocol.ts`, `device-control.ts`,
//! `device-control-binary.ts`, `fast-path-contracts.ts`, and `fast-path-protocol.ts`.

use crate::input::coords::OutputCoordinateFrame;
use crate::protocol::binary::DualFenceToken;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiNode {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actions: Option<Vec<String>>,
    pub bounds: NormalizedBounds,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depth: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub editable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focused: Option<bool>,
    pub interactive: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<bool>,
    #[serde(rename = "ref")]
    pub node_ref: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource_id: Option<String>,
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scrollable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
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
        if let Some(query) = self
            .text_contains
            .as_deref()
            .or(self.label_contains.as_deref())
        {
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum GroundingSource {
    #[serde(rename = "atspi")]
    Atspi,
    #[serde(rename = "dom")]
    Dom,
    #[serde(rename = "hotspot_template")]
    HotspotTemplate,
    #[serde(rename = "android_uiautomator")]
    AndroidUiautomator,
    #[serde(rename = "grid_15x10")]
    Grid15x10,
    #[serde(rename = "cv_contour_experimental")]
    CvContourExperimental,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum RiskTag {
    #[serde(rename = "destructive_verb")]
    DestructiveVerb,
    #[serde(rename = "financial_commit")]
    FinancialCommit,
    #[serde(rename = "external_send")]
    ExternalSend,
    #[serde(rename = "privilege_grant")]
    PrivilegeGrant,
    #[serde(rename = "implicit_submit")]
    ImplicitSubmit,
    #[serde(rename = "blind_surface")]
    BlindSurface,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateElement {
    pub id: String,
    pub role: String,
    pub label: String,
    #[serde(rename = "bbox10k")]
    pub bbox10k: [u16; 4],
    #[serde(rename = "patchDhash64")]
    pub patch_dhash64: String,
    pub source: GroundingSource,
    pub output_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub semantic_node_uid: Option<String>,
    #[serde(default)]
    pub suspect_risk_tags: Vec<RiskTag>,
}

fn default_click_button() -> String {
    "left".to_string()
}

fn default_type_method() -> String {
    "auto".to_string()
}

fn default_paste_chord() -> String {
    "auto".to_string()
}

fn default_wait_settled_max_ms() -> u64 {
    550
}

fn default_quiet_diff_ratio() -> f64 {
    0.0025
}

/// Fast-Path atomic action step inside `ActionChunk` (`packages/contracts/src/fast-path-contracts.ts`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op")]
pub enum FastActionStep {
    #[serde(rename = "click", rename_all = "camelCase")]
    Click {
        output_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target_id: Option<String>,
        #[serde(default, rename = "point10k", skip_serializing_if = "Option::is_none")]
        point10k: Option<[u16; 2]>,
        #[serde(default = "default_click_button")]
        button: String,
        #[serde(default = "default_true")]
        require_cas_lock: bool,
    },
    #[serde(rename = "type_slot", rename_all = "camelCase")]
    TypeSlot {
        output_id: String,
        text_slot_key: String,
        #[serde(default)]
        clear_first: bool,
        #[serde(default = "default_type_method")]
        method: String,
        #[serde(default = "default_paste_chord")]
        paste_chord: String,
    },
    #[serde(rename = "key", rename_all = "camelCase")]
    Key { output_id: String, chord: String },
    #[serde(rename = "scroll", rename_all = "camelCase")]
    Scroll {
        output_id: String,
        #[serde(rename = "anchor10k")]
        anchor10k: [u16; 2],
        #[serde(default, rename = "dx10k")]
        dx10k: i32,
        #[serde(rename = "dy10k")]
        dy10k: i32,
    },
    #[serde(rename = "wait_settled", rename_all = "camelCase")]
    WaitSettled {
        output_id: String,
        #[serde(default = "default_wait_settled_max_ms")]
        max_wait_ms: u64,
        #[serde(default = "default_quiet_diff_ratio")]
        quiet_diff_ratio: f64,
        #[serde(default, rename = "region10k", skip_serializing_if = "Option::is_none")]
        region10k: Option<[u16; 4]>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionChunk {
    pub fence: DualFenceToken,
    pub output_frame: OutputCoordinateFrame,
    pub reference_frame_seq: u64,
    pub expected_focus_window_hash: String,
    pub steps: Vec<FastActionStep>,
    #[serde(default = "default_true")]
    pub abort_on_stagnation: bool,
    #[serde(default)]
    pub resolved_candidates: Vec<CandidateElement>,
    #[serde(default)]
    pub resolved_text_slots: HashMap<String, String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FastPathExitReason {
    #[serde(rename = "SUBGOAL_COMPLETED")]
    SubgoalCompleted,
    #[serde(rename = "LOW_CONFIDENCE_ESCALATE")]
    LowConfidenceEscalate,
    #[serde(rename = "MODAL_OR_STUCK_DETECTED")]
    ModalOrStuckDetected,
    #[serde(rename = "VISUAL_STAGNATION_ABORT")]
    VisualStagnationAbort,
    #[serde(rename = "CAS_FRAME_DRIFT_ABORT")]
    CasFrameDriftAbort,
    #[serde(rename = "FOCUS_WINDOW_DRIFT_ABORT")]
    FocusWindowDriftAbort,
    #[serde(rename = "DISPLAY_TOPOLOGY_CHANGED")]
    DisplayTopologyChanged,
    #[serde(rename = "PRIVACY_TOPLEVEL_BLOCKED")]
    PrivacyToplevelBlocked,
    #[serde(rename = "PRIVACY_ENUM_UNAVAILABLE_FAIL_CLOSED")]
    PrivacyEnumUnavailableFailClosed,
    #[serde(rename = "RISK_CONFIRMATION_REQUIRED")]
    RiskConfirmationRequired,
    #[serde(rename = "KEY_ENTER_UNWHITELISTED_BLOCKED")]
    KeyEnterUnwhitelistedBlocked,
    #[serde(rename = "USER_PHYSICAL_PREEMPTED")]
    UserPhysicalPreempted,
    #[serde(rename = "API_TIMEOUT_OR_RATE_LIMIT")]
    ApiTimeoutOrRateLimit,
    #[serde(rename = "UNKNOWN_INFLIGHT_ESCALATED")]
    UnknownInflightEscalated,
    #[serde(rename = "CLIPBOARD_BACKEND_UNAVAILABLE")]
    ClipboardBackendUnavailable,
    #[serde(rename = "CIRCUIT_BREAKER_BYPASS")]
    CircuitBreakerBypass,
    #[serde(rename = "BUDGET_STEPS_EXHAUSTED")]
    BudgetStepsExhausted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionChunkResult {
    pub ok: bool,
    pub target_id: String,
    pub completed_steps: usize,
    pub total_steps: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aborted_reason: Option<FastPathExitReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_fence: Option<DualFenceToken>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settled_frame_seq: Option<u64>,
}

/// Canonicalizes a single key token matching `canonicalizeKeyToken` in `fast-path-contracts.ts`.
pub fn canonicalize_key_token(raw_token: &str) -> String {
    let lowered = raw_token.trim().to_ascii_lowercase();
    match lowered.as_str() {
        "alt_l" | "alt_r" | "altgr" | "altleft" | "altright" | "lalt" | "leftalt" | "ralt"
        | "rightalt" => "alt".into(),
        "bksp" | "bs" => "backspace".into(),
        "cmd" | "command" | "leftmeta" | "logo" | "lsuper" | "meta" | "metaleft" | "metaright"
        | "rightmeta" | "rsuper" | "super_l" | "super_r" | "win" => "super".into(),
        "control" | "control_l" | "control_r" | "controlleft" | "controlright" | "lctrl"
        | "leftctrl" | "rctrl" | "rightctrl" => "ctrl".into(),
        "del" => "delete".into(),
        "leftshift" | "lshift" | "rightshift" | "rshift" | "shift_l" | "shift_r" | "shiftleft"
        | "shiftright" => "shift".into(),
        "print" | "printscreen" | "prtsc" => "sysrq".into(),
        "ret" | "return" => "enter".into(),
        _ => lowered,
    }
}

/// Canonicalizes a key chord (`" Alt + Control + Del "` -> `"alt+ctrl+delete"`).
pub fn canonicalize_key_chord(raw: &str) -> String {
    let mut set = BTreeSet::new();
    for part in raw.split('+') {
        let tok = canonicalize_key_token(part);
        if !tok.is_empty() {
            set.insert(tok);
        }
    }
    set.into_iter().collect::<Vec<_>>().join("+")
}

/// Checks whether a key chord is a forbidden high-risk system chord (`Ctrl+Alt+Delete`,
/// `Ctrl+Alt+Backspace`, `Super+L`, `Ctrl+Alt+F1..F12`, or any `SysRq` chord).
pub fn is_forbidden_key_chord(raw: &str) -> bool {
    let canonical = canonicalize_key_chord(raw);
    if canonical.is_empty() {
        return true;
    }
    if canonical.split('+').any(|t| t == "sysrq") {
        return true;
    }
    if matches!(
        canonical.as_str(),
        "alt+ctrl+delete" | "alt+backspace+ctrl" | "l+super"
    ) {
        return true;
    }
    for n in 1..=12 {
        if canonical == format!("alt+ctrl+f{n}") {
            return true;
        }
    }
    false
}

/// Converts a `NormalizedBounds` (`0.0..=1000.0`) to a non-degenerate `NormRect10k` (`0..=10000`).
pub fn normalized_bounds_to_rect10k(bounds: NormalizedBounds) -> [u16; 4] {
    let x_min = (bounds.x * 10.0).round().clamp(0.0, 9_999.0) as u16;
    let y_min = (bounds.y * 10.0).round().clamp(0.0, 9_999.0) as u16;
    let x_max = ((bounds.x + bounds.width) * 10.0)
        .round()
        .clamp((x_min + 1) as f64, 10_000.0) as u16;
    let y_max = ((bounds.y + bounds.height) * 10.0)
        .round()
        .clamp((y_min + 1) as f64, 10_000.0) as u16;
    [x_min, y_min, x_max, y_max]
}

/// Converts a `NormRect10k` (`[xMin, yMin, xMax, yMax]`) back to `NormalizedBounds` (`0.0..=1000.0`).
pub fn rect10k_to_normalized_bounds(rect: [u16; 4]) -> NormalizedBounds {
    let [x_min, y_min, x_max, y_max] = rect;
    let x = ((x_min as f64) / 10.0).clamp(0.0, 1000.0);
    let y = ((y_min as f64) / 10.0).clamp(0.0, 1000.0);
    let width = ((x_max.saturating_sub(x_min) as f64) / 10.0).clamp(0.1, 1000.0);
    let height = ((y_max.saturating_sub(y_min) as f64) / 10.0).clamp(0.1, 1000.0);
    NormalizedBounds {
        x,
        y,
        width,
        height,
    }
}

pub fn rect10k_center(rect: [u16; 4]) -> [u16; 2] {
    let cx = (((rect[0] as u32 + rect[2] as u32) as f64) / 2.0)
        .round()
        .clamp(0.0, 10_000.0) as u16;
    let cy = (((rect[1] as u32 + rect[3] as u32) as f64) / 2.0)
        .round()
        .clamp(0.0, 10_000.0) as u16;
    [cx, cy]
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        extensions: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent_boot_nonce: Option<String>,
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        device_preempt_seq: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent_boot_nonce: Option<String>,
    },
    #[serde(rename = "targets.updated", rename_all = "camelCase")]
    TargetsUpdated {
        occurred_at_ms: u64,
        targets: Vec<TargetDescriptor>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        topology_version: Option<u64>,
    },
}

#[allow(clippy::large_enum_variant)]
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
        #[serde(default)]
        extensions: Option<Vec<String>>,
        #[serde(default)]
        agent_boot_nonce: Option<String>,
        #[serde(default)]
        blocked_app_patterns: Option<Vec<String>>,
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
    #[serde(rename = "act.chunk", rename_all = "camelCase")]
    ActChunk {
        target_id: String,
        chunk: ActionChunk,
    },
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
    #[serde(default)]
    pub fast_path_som: Option<bool>,
    #[serde(default = "default_true")]
    pub include_frame: bool,
    #[serde(default = "default_true")]
    pub include_ui_tree: bool,
    #[serde(default = "default_max_ui_nodes")]
    pub max_ui_nodes: usize,
    #[serde(default)]
    pub output_id: Option<String>,
    #[serde(default)]
    pub privacy_fail_closed: Option<bool>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_app: Option<ActiveApp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui_nodes: Option<Vec<UiNode>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture_backend: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_backend: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_unavailable_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui_tree_skipped_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidates: Option<Vec<CandidateElement>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_frame: Option<OutputCoordinateFrame>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub privacy_blocked_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub privacy_redacted_regions: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub som_annotated: Option<bool>,
}

/// Inline base64 frame payload embedded in a JSON `ObservationResult.frame`
/// when the binary frame channel was not negotiated.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedFrame {
    pub base64_data: String,
    pub width: u32,
    pub height: u32,
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub som_annotated: Option<bool>,
}

const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Zero-dependency RFC 4648 base64 encoder (standard alphabet, `=` padding, no line breaks).
pub fn base64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(BASE64_ALPHABET[((triple >> 18) & 0x3F) as usize] as char);
        out.push(BASE64_ALPHABET[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64_ALPHABET[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(BASE64_ALPHABET[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Standard JSON observation result used when `includeFrame == false`, frame unavailable,
/// privacy Fail-Closed blocked, or `binaryFrames` was not negotiated.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservationResult {
    pub target_id: String,
    pub captured_at_ms: u64,
    pub resolution: Resolution,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_app: Option<ActiveApp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui_nodes: Option<Vec<UiNode>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture_backend: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_backend: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_unavailable_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui_tree_skipped_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidates: Option<Vec<CandidateElement>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_frame: Option<OutputCoordinateFrame>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub privacy_blocked_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub privacy_redacted_regions: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub som_annotated: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame: Option<CapturedFrame>,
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
#[serde(rename_all = "camelCase")]
pub struct ActionWaypoint {
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub hold_ms: Option<u64>,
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
        hold_start_ms: Option<u64>,
        #[serde(default)]
        hold_end_ms: Option<u64>,
        #[serde(default)]
        target_ref: Option<String>,
        #[serde(default)]
        waypoints: Option<Vec<ActionWaypoint>>,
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
        hold_start_ms: Option<u64>,
        #[serde(default)]
        hold_end_ms: Option<u64>,
        #[serde(default)]
        scale: Option<f64>,
        #[serde(default)]
        target_ref: Option<String>,
        #[serde(default)]
        waypoints: Option<Vec<ActionWaypoint>>,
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
    fn base64_encode_matches_rfc4648_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"M"), "TQ==");
        assert_eq!(base64_encode(b"Ma"), "TWE=");
        assert_eq!(base64_encode(b"Man"), "TWFu");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(&[0x00, 0xff, 0x10]), "AP8Q");
        assert_eq!(base64_encode(&[0xfb, 0xff, 0xfe]), "+//+");
    }

    #[test]
    fn node_hello_serializes_expected_fields() {
        let hello = NodeEnvelope::Hello {
            node_id: "linux-box".into(),
            node_name: "Linux Desktop".into(),
            hostname: Some("workstation".into()),
            version: "0.59.1".into(),
            targets: vec![],
            protocol_version: 2,
            binary_frames: true,
            video_codecs: vec!["h264".into(), "jpeg".into()],
            extensions: Some(vec!["tskb_ext_fence_v1".into()]),
            agent_boot_nonce: Some("a1b2c3d4e5f60718".into()),
        };
        let v: serde_json::Value = serde_json::to_value(&hello).unwrap();
        assert_eq!(v["type"], "node.hello");
        assert_eq!(v["protocolVersion"], 2);
        assert_eq!(v["binaryFrames"], true);
        assert_eq!(v["videoCodecs"], serde_json::json!(["h264", "jpeg"]));
        assert_eq!(v["extensions"], serde_json::json!(["tskb_ext_fence_v1"]));
        assert_eq!(v["agentBootNonce"], "a1b2c3d4e5f60718");
    }

    #[test]
    fn parses_host_command_envelopes_including_act_chunk() {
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

        let chunk_raw = r#"{
            "type": "host.command",
            "requestId": "req-chunk-1",
            "payload": {
                "command": "act.chunk",
                "targetId": "linux:display:0",
                "chunk": {
                    "fence": {
                        "agentBootNonce": "0123456789abcdef",
                        "devicePreemptSeq": 0,
                        "runnerRunEpoch": 3,
                        "topologyVersion": 1
                    },
                    "outputFrame": {
                        "outputId": "DP-1",
                        "topologyVersion": 1,
                        "physicalCaptureSize": { "width": 1920, "height": 1080 },
                        "logicalInjectSize": { "width": 1920, "height": 1080 },
                        "scaleMilli": 1000,
                        "transformRot": 0
                    },
                    "referenceFrameSeq": 12,
                    "expectedFocusWindowHash": "mock-win-1",
                    "resolvedCandidates": [
                        {
                            "id": "e001",
                            "role": "button",
                            "label": "Sign In",
                            "bbox10k": [100, 200, 800, 600],
                            "patchDhash64": "0123456789abcdef",
                            "source": "atspi",
                            "outputId": "DP-1"
                        }
                    ],
                    "resolvedTextSlots": { "username": "keiko233" },
                    "steps": [
                        { "op": "click", "outputId": "DP-1", "targetId": "e001" },
                        { "op": "type_slot", "outputId": "DP-1", "textSlotKey": "username", "method": "clipboard" }
                    ]
                }
            }
        }"#;
        let parsed_chunk: HostEnvelope = serde_json::from_str(chunk_raw).unwrap();
        match parsed_chunk {
            HostEnvelope::Command {
                request_id,
                payload: HostCommandPayload::ActChunk { target_id, chunk },
            } => {
                assert_eq!(request_id, "req-chunk-1");
                assert_eq!(target_id, "linux:display:0");
                assert_eq!(chunk.steps.len(), 2);
                assert_eq!(chunk.resolved_candidates[0].id, "e001");
            }
            other => panic!("unexpected chunk envelope: {other:?}"),
        }
    }

    #[test]
    fn forbidden_key_chord_canonicalization_matches_typescript() {
        assert_eq!(
            canonicalize_key_chord(" Alt + Control + Del "),
            "alt+ctrl+delete"
        );
        for forbidden in [
            "Ctrl+Alt+Delete",
            "Control+Alt+Del",
            "LeftCtrl+RightAlt+Delete",
            "Super+L",
            "Win+L",
            "Ctrl+Alt+BackSpace",
            "Ctrl+Alt+F2",
            "Control+LeftAlt+F12",
            "Alt+SysRq+b",
            "Alt+PrintScreen+r",
        ] {
            assert!(
                is_forbidden_key_chord(forbidden),
                "expected {forbidden} to be forbidden"
            );
        }
        assert!(!is_forbidden_key_chord("Ctrl+Shift+V"));
        assert!(!is_forbidden_key_chord("Ctrl+C"));
    }

    #[test]
    fn parses_pointer_and_touch_path_waypoints() {
        let raw = r#"{
            "targetId": "android:waydroid-1",
            "steps": [
                {
                    "kind": "touch",
                    "action": "path",
                    "durationMs": 140,
                    "waypoints": [
                        { "x": 120, "y": 860, "holdMs": 80 },
                        { "x": 520, "y": 430, "holdMs": 120 },
                        { "x": 690, "y": 360 }
                    ]
                },
                {
                    "kind": "pointer",
                    "action": "path",
                    "waypoints": [
                        { "x": 100, "y": 200 },
                        { "x": 300, "y": 400, "holdMs": 40 }
                    ]
                }
            ]
        }"#;
        let request: ActRequest = serde_json::from_str(raw).unwrap();
        assert_eq!(request.steps.len(), 2);
        match &request.steps[0] {
            ActionStep::Touch {
                action,
                duration_ms,
                waypoints,
                ..
            } => {
                assert_eq!(action, "path");
                assert_eq!(*duration_ms, Some(140));
                let waypoints = waypoints.as_ref().unwrap();
                assert_eq!(waypoints.len(), 3);
                assert_eq!(waypoints[0].hold_ms, Some(80));
                assert_eq!(waypoints[2].hold_ms, None);
                assert_eq!(waypoints[2].x, 690.0);
            }
            other => panic!("unexpected step: {other:?}"),
        }
        match &request.steps[1] {
            ActionStep::Pointer { waypoints, .. } => {
                assert_eq!(waypoints.as_ref().unwrap().len(), 2);
            }
            other => panic!("unexpected step: {other:?}"),
        }
    }

    #[test]
    fn parses_pointer_and_touch_hold_timing() {
        let raw = r#"{
            "targetId": "android:waydroid-1",
            "steps": [
                {
                    "kind": "pointer",
                    "action": "drag",
                    "x": 100,
                    "y": 800,
                    "toX": 500,
                    "toY": 500,
                    "durationMs": 400,
                    "holdStartMs": 500,
                    "holdEndMs": 250
                },
                {
                    "kind": "touch",
                    "action": "swipe",
                    "x": 200,
                    "y": 500,
                    "toX": 800,
                    "toY": 500,
                    "durationMs": 220,
                    "holdStartMs": 300
                }
            ]
        }"#;
        let request: ActRequest = serde_json::from_str(raw).unwrap();
        assert_eq!(request.steps.len(), 2);
        match &request.steps[0] {
            ActionStep::Pointer {
                hold_start_ms,
                hold_end_ms,
                ..
            } => {
                assert_eq!(*hold_start_ms, Some(500));
                assert_eq!(*hold_end_ms, Some(250));
            }
            other => panic!("unexpected step: {other:?}"),
        }
        match &request.steps[1] {
            ActionStep::Touch {
                hold_start_ms,
                hold_end_ms,
                ..
            } => {
                assert_eq!(*hold_start_ms, Some(300));
                assert_eq!(*hold_end_ms, None);
            }
            other => panic!("unexpected step: {other:?}"),
        }
    }

    #[test]
    fn serializes_observation_result_with_captured_frame() {
        let obs = ObservationResult {
            target_id: "android:waydroid-1".into(),
            captured_at_ms: 1_765_000_000_000,
            resolution: Resolution {
                width: 1920,
                height: 1080,
            },
            active_app: None,
            ui_nodes: None,
            capture_backend: Some("scrcpy".into()),
            input_backend: Some("adb-input+a11y".into()),
            frame_unavailable_reason: None,
            ui_tree_skipped_reason: None,
            frame_seq: None,
            candidates: None,
            output_frame: None,
            privacy_blocked_reason: None,
            privacy_redacted_regions: None,
            som_annotated: Some(true),
            frame: Some(CapturedFrame {
                base64_data: "iVBORw0KGgo=".into(),
                width: 1920,
                height: 1080,
                mime_type: "image/png".into(),
                som_annotated: Some(true),
            }),
        };
        let v: serde_json::Value = serde_json::to_value(&obs).unwrap();
        assert_eq!(v["frame"]["base64Data"], "iVBORw0KGgo=");
        assert_eq!(v["frame"]["mimeType"], "image/png");
        assert_eq!(v["frame"]["width"], 1920);
        assert_eq!(v["frame"]["height"], 1080);
        assert_eq!(v["frame"]["somAnnotated"], true);

        let without_frame = ObservationResult {
            frame: None,
            som_annotated: None,
            ..obs.clone()
        };
        let wv: serde_json::Value = serde_json::to_value(&without_frame).unwrap();
        assert!(wv.get("frame").is_none());
    }

    #[test]
    fn observe_binary_meta_omits_ui_tree_skipped_reason_when_none() {
        let base = ObserveBinaryMeta {
            request_id: "req-1".into(),
            target_id: "linux:display:0".into(),
            captured_at_ms: 1_765_000_000_000,
            resolution: Resolution {
                width: 1280,
                height: 720,
            },
            active_app: None,
            ui_nodes: None,
            capture_backend: Some("mock".into()),
            input_backend: Some("mock".into()),
            frame_unavailable_reason: None,
            ui_tree_skipped_reason: None,
            frame_seq: Some(1),
            candidates: None,
            output_frame: None,
            privacy_blocked_reason: None,
            privacy_redacted_regions: None,
            som_annotated: None,
        };
        let without_reason = serde_json::to_value(&base).unwrap();
        assert!(without_reason.get("uiTreeSkippedReason").is_none());

        let with_reason = ObserveBinaryMeta {
            ui_tree_skipped_reason: Some("AT-SPI2 disabled".into()),
            ..base
        };
        let v = serde_json::to_value(&with_reason).unwrap();
        assert_eq!(v["uiTreeSkippedReason"], "AT-SPI2 disabled");
    }
}
