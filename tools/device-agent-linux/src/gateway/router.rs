//! Command & binary fenced fast-input router for the Tsukaima Linux device agent.

use crate::a11y::toplevel_privacy::{
    is_sensitive_window_with_patterns, matches_focus_window_hash, point10k_in_redaction_rects,
    scan_live_toplevel_privacy, PixelRedactionRect, PrivacyScanOutcome,
};
use crate::a11y::AccessibilityBackend;
use crate::capture::encoder::{
    encode_jpeg_preview, fit_output_size, EncoderConfig, FfmpegVideoEncoder,
};
use crate::capture::ring_buffer::RawFrame;
use crate::capture::som_annotator::{
    annotate_som_frame, compute_patch_dhash64_on_frame, dhash64_hamming_distance,
    encode_redacted_frame, filter_ui_nodes_against_redactions, parse_dhash64_hex,
    CAS_DHASH_MAX_HAMMING_DISTANCE,
};
use crate::capture::CaptureBackend;
use crate::exec::shell::ShellExecutor;
use crate::input::clipboard_atomic::{
    execute_atomic_clipboard_paste, ClipboardBackend, ClipboardError, WaylandDataControlClipboard,
};
use crate::input::coords::{InputCoordinateMapper, OutputCoordinateFrame};
use crate::input::cursor_probe::InFlightMotionWindow;
use crate::input::preempt::PreemptCoordinator;
use crate::input::InputBackend;
use crate::protocol::binary::{
    DualFenceToken, FastInputAction, FastInputFenceMeta, FastInputPayload, FrameKind, ImageMimeId,
    TskbFrame, VideoCodecId,
};
use crate::protocol::control::{
    base64_encode, is_forbidden_key_chord, normalized_bounds_to_rect10k, now_ms, now_us,
    rect10k_center, rect10k_to_normalized_bounds, ActRequest, ActResult, ActionChunk,
    ActionChunkResult, ActionStep, ActiveApp, CapturedFrame, FastActionStep, FastPathExitReason,
    HostCommandPayload, NodeEnvelope, NodeEventPayload, NormalizedBounds, ObservationResult,
    ObserveBinaryMeta, ObserveOptions, Resolution, StreamStartRequest, TargetDescriptor, UiNode,
    UiSelector, VideoChunkMeta,
};
use crate::watcher::engine::EdgeWatcherEngine;
use anyhow::{anyhow, Result};
use bytes::Bytes;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, Notify};
use tokio::task::JoinHandle;

#[derive(Debug, Clone)]
pub enum OutboundWsMessage {
    Text(String),
    Binary(Bytes),
}

#[derive(Default)]
struct BlockedAppPatterns {
    local: Vec<String>,
    synced: Vec<String>,
}

fn normalize_blocked_patterns<I>(patterns: I) -> Vec<String>
where
    I: IntoIterator<Item = String>,
{
    let mut out = Vec::new();
    for pattern in patterns {
        let normalized = pattern.trim().to_ascii_lowercase();
        if normalized.is_empty() || out.iter().any(|existing| existing == &normalized) {
            continue;
        }
        out.push(normalized);
    }
    out
}

fn encode_unannotated_observe_frame(
    raw_frame: &RawFrame,
    roi: Option<NormalizedBounds>,
    mime: ImageMimeId,
    redaction_rects: &[PixelRedactionRect],
    privacy_scanned: bool,
) -> Result<(Resolution, Bytes, Option<usize>)> {
    let (width, height, payload_bytes, redacted_regions_applied) =
        encode_redacted_frame(raw_frame, redaction_rects, roi, mime, 80)?;
    Ok((
        Resolution { width, height },
        payload_bytes,
        privacy_scanned.then_some(redacted_regions_applied),
    ))
}

struct ActiveStream {
    stream_id: String,
    target_id: String,
    stream_slot: u8,
    keyframe_notify: Arc<Notify>,
    handle: JoinHandle<()>,
}

pub struct AgentRouter {
    pub node_id: String,
    pub target_id: String,
    capture: Arc<dyn CaptureBackend>,
    input: Arc<dyn InputBackend>,
    a11y: Arc<dyn AccessibilityBackend>,
    clipboard: Arc<dyn ClipboardBackend>,
    preempt: Arc<PreemptCoordinator>,
    motion_window: Arc<InFlightMotionWindow>,
    shell: ShellExecutor,
    watchers: Arc<EdgeWatcherEngine>,
    outbound_tx: mpsc::UnboundedSender<OutboundWsMessage>,
    binary_frames_negotiated: AtomicBool,
    fence_ext_negotiated: AtomicBool,
    active_runner_epoch: AtomicU64,
    active_takeover_epoch: AtomicU64,
    streams: Mutex<HashMap<u8, ActiveStream>>,
    blocked_app_patterns: Mutex<BlockedAppPatterns>,
    #[cfg(test)]
    privacy_scan_override: Mutex<Option<PrivacyScanOutcome>>,
}

impl AgentRouter {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        node_id: String,
        target_id: String,
        capture: Arc<dyn CaptureBackend>,
        input: Arc<dyn InputBackend>,
        a11y: Arc<dyn AccessibilityBackend>,
        shell: ShellExecutor,
        outbound_tx: mpsc::UnboundedSender<OutboundWsMessage>,
    ) -> Arc<Self> {
        let preempt = PreemptCoordinator::new();
        let motion_window = InFlightMotionWindow::new();
        let clipboard: Arc<dyn ClipboardBackend> = Arc::new(WaylandDataControlClipboard::probe());
        Self::with_runtime(
            node_id,
            target_id,
            capture,
            input,
            a11y,
            clipboard,
            preempt,
            motion_window,
            shell,
            outbound_tx,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn with_runtime(
        node_id: String,
        target_id: String,
        capture: Arc<dyn CaptureBackend>,
        input: Arc<dyn InputBackend>,
        a11y: Arc<dyn AccessibilityBackend>,
        clipboard: Arc<dyn ClipboardBackend>,
        preempt: Arc<PreemptCoordinator>,
        motion_window: Arc<InFlightMotionWindow>,
        shell: ShellExecutor,
        outbound_tx: mpsc::UnboundedSender<OutboundWsMessage>,
    ) -> Arc<Self> {
        input.set_preempt_coordinator(Arc::clone(&preempt));

        let (event_tx, mut event_rx) = mpsc::unbounded_channel::<NodeEnvelope>();
        let out_for_events = outbound_tx.clone();
        tokio::spawn(async move {
            while let Some(env) = event_rx.recv().await {
                if let Ok(json) = serde_json::to_string(&env) {
                    let _ = out_for_events.send(OutboundWsMessage::Text(json));
                }
            }
        });

        let watchers = Arc::new(EdgeWatcherEngine::new(
            node_id.clone(),
            Arc::clone(&capture),
            Arc::clone(&a11y),
            event_tx.clone(),
        ));

        // Event-driven `< 1ms` wakeup on `preempt.notified()` (no 75ms polling loop).
        let preempt_for_human = Arc::clone(&preempt);
        let input_for_human = Arc::clone(&input);
        let node_id_for_human = node_id.clone();
        let target_id_for_human = target_id.clone();
        let out_for_human = outbound_tx.clone();
        tokio::spawn(async move {
            let mut last_emitted_seq = 0u64;
            let mut last_emitted_ms = 0u64;
            loop {
                preempt_for_human.notified().await;
                if out_for_human.is_closed() {
                    break;
                }
                let snap = preempt_for_human.snapshot();
                if snap.device_preempt_seq > last_emitted_seq
                    || snap.last_human_input_ms > last_emitted_ms
                {
                    last_emitted_seq = snap.device_preempt_seq;
                    last_emitted_ms = snap.last_human_input_ms;
                    let (reason, cooldown_ms, occurred_at_ms) =
                        if let Some(ev) = input_for_human.last_human_intervention() {
                            (
                                ev.reason,
                                ev.cooldown_ms,
                                ev.occurred_at_ms.max(snap.last_human_input_ms),
                            )
                        } else {
                            (snap.reason, snap.cooldown_ms, snap.last_human_input_ms)
                        };

                    let env = NodeEnvelope::Event {
                        node_id: node_id_for_human.clone(),
                        payload: NodeEventPayload::HumanIntervened {
                            target_id: target_id_for_human.clone(),
                            reason,
                            cooldown_ms,
                            occurred_at_ms,
                            device_preempt_seq: Some(snap.device_preempt_seq),
                            agent_boot_nonce: Some(snap.agent_boot_nonce),
                        },
                    };
                    if event_tx.send(env).is_err() {
                        break;
                    }
                }
            }
        });

        Arc::new(Self {
            node_id,
            target_id,
            capture,
            input,
            a11y,
            clipboard,
            preempt,
            motion_window,
            shell,
            watchers,
            outbound_tx,
            binary_frames_negotiated: AtomicBool::new(true),
            fence_ext_negotiated: AtomicBool::new(false),
            active_runner_epoch: AtomicU64::new(0),
            active_takeover_epoch: AtomicU64::new(0),
            streams: Mutex::new(HashMap::new()),
            blocked_app_patterns: Mutex::new(BlockedAppPatterns::default()),
            #[cfg(test)]
            privacy_scan_override: Mutex::new(None),
        })
    }

    pub fn preempt_coordinator(&self) -> &Arc<PreemptCoordinator> {
        &self.preempt
    }

    pub fn agent_boot_nonce(&self) -> &str {
        self.preempt.agent_boot_nonce()
    }

    pub fn set_binary_frames_negotiated(&self, enabled: bool) {
        self.binary_frames_negotiated
            .store(enabled, Ordering::Relaxed);
    }

    pub fn binary_frames_negotiated(&self) -> bool {
        self.binary_frames_negotiated.load(Ordering::Relaxed)
    }

    pub fn set_fence_ext_negotiated(&self, enabled: bool) {
        self.fence_ext_negotiated.store(enabled, Ordering::Release);
    }

    pub fn fence_ext_negotiated(&self) -> bool {
        self.fence_ext_negotiated.load(Ordering::Acquire)
    }

    fn current_active_app(&self) -> Option<ActiveApp> {
        self.a11y.active_app().or_else(|| self.capture.active_app())
    }

    fn empty_ui_tree_unavailable_reason(
        &self,
        include_ui_tree: bool,
        ui_nodes: Option<&[UiNode]>,
    ) -> Option<String> {
        if include_ui_tree && ui_nodes.is_none_or(|nodes| nodes.is_empty()) {
            self.a11y.ui_tree_unavailable_reason()
        } else {
            None
        }
    }

    /// Adds local (CLI/env) Layer 0 blocked app/title patterns.
    pub fn add_blocked_app_patterns(&self, patterns: &[String]) {
        let normalized = normalize_blocked_patterns(patterns.iter().cloned());
        if normalized.is_empty() {
            return;
        }
        if let Ok(mut guard) = self.blocked_app_patterns.lock() {
            guard.local.extend(normalized);
            guard.local = normalize_blocked_patterns(std::mem::take(&mut guard.local));
        }
    }

    /// Replaces dynamic `blockedAppPatterns` synced from the gateway handshake/config.
    pub fn set_synced_blocked_app_patterns(&self, patterns: Vec<String>) {
        if let Ok(mut guard) = self.blocked_app_patterns.lock() {
            guard.synced = normalize_blocked_patterns(patterns);
        }
    }

    pub fn blocked_app_patterns(&self) -> Vec<String> {
        let Ok(guard) = self.blocked_app_patterns.lock() else {
            return Vec::new();
        };
        normalize_blocked_patterns(
            guard
                .local
                .iter()
                .chain(guard.synced.iter())
                .cloned()
                .collect::<Vec<_>>(),
        )
    }

    #[cfg(test)]
    fn set_privacy_scan_override(&self, outcome: Option<PrivacyScanOutcome>) {
        if let Ok(mut guard) = self.privacy_scan_override.lock() {
            *guard = outcome;
        }
    }

    async fn scan_privacy(
        &self,
        requested_output_id: Option<&str>,
        privacy_fail_closed: bool,
        active_app: Option<&ActiveApp>,
        fallback_frame: &OutputCoordinateFrame,
    ) -> PrivacyScanOutcome {
        #[cfg(test)]
        if let Some(outcome) = self
            .privacy_scan_override
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
        {
            return outcome;
        }
        let extra_blocked_patterns = self.blocked_app_patterns();
        scan_live_toplevel_privacy(
            self.capture.backend_name(),
            requested_output_id,
            privacy_fail_closed,
            self.preempt.topology_version(),
            active_app,
            fallback_frame,
            &extra_blocked_patterns,
        )
        .await
    }

    pub fn target_descriptor(&self) -> TargetDescriptor {
        let mut capabilities = vec![
            "frame.capture".to_string(),
            "video.stream".to_string(),
            "ui.tree".to_string(),
            "a11y".to_string(),
            "pointer".to_string(),
            "keyboard".to_string(),
            "system".to_string(),
            "fast_path.som".to_string(),
            "fast_path.fence_v1".to_string(),
        ];
        if self.shell.allowed {
            capabilities.push("shell".to_string());
        }
        TargetDescriptor {
            target_id: self.target_id.clone(),
            node_id: Some(self.node_id.clone()),
            label: format!("Linux Display ({})", self.capture.backend_name()),
            platform: "linux".to_string(),
            resolution: self.capture.resolution(),
            capabilities,
            capture_backend: Some(self.capture.backend_name().to_string()),
            input_backend: Some(self.input.backend_name().to_string()),
            active_app: self.current_active_app(),
            human_yield_until_ms: None,
        }
    }

    pub fn send_json(&self, env: &NodeEnvelope) {
        if let Ok(text) = serde_json::to_string(env) {
            let _ = self.outbound_tx.send(OutboundWsMessage::Text(text));
        }
    }

    fn default_output_frame(&self, requested_output_id: Option<&str>) -> OutputCoordinateFrame {
        let oid = requested_output_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("default");
        OutputCoordinateFrame::from_mapper(
            oid,
            self.preempt.topology_version(),
            self.input.coordinate_mapper(),
        )
    }

    fn advance_runner_epoch(&self, candidate_epoch: u64) -> bool {
        let mut cur = self.active_runner_epoch.load(Ordering::Acquire);
        loop {
            if candidate_epoch < cur {
                return false;
            }
            if candidate_epoch == cur {
                return true;
            }
            match self.active_runner_epoch.compare_exchange_weak(
                cur,
                candidate_epoch,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return true,
                Err(actual) => cur = actual,
            }
        }
    }

    fn validate_fast_input_fence(&self, meta: &FastInputFenceMeta) -> Result<()> {
        match meta {
            FastInputFenceMeta::AgentFastPath { fence, .. } => {
                if fence.agent_boot_nonce != self.preempt.agent_boot_nonce() {
                    return Err(anyhow!(
                        "FastInput fence agentBootNonce mismatch (expected {}, got {})",
                        self.preempt.agent_boot_nonce(),
                        fence.agent_boot_nonce
                    ));
                }
                if fence.device_preempt_seq != self.preempt.device_preempt_seq() {
                    return Err(anyhow!(
                        "FastInput fence stale devicePreemptSeq (expected {}, got {})",
                        self.preempt.device_preempt_seq(),
                        fence.device_preempt_seq
                    ));
                }
                if fence.topology_version != self.preempt.topology_version() {
                    return Err(anyhow!(
                        "FastInput fence stale topologyVersion (expected {}, got {})",
                        self.preempt.topology_version(),
                        fence.topology_version
                    ));
                }
                if !self.advance_runner_epoch(fence.runner_run_epoch) {
                    return Err(anyhow!(
                        "FastInput fence stale runnerRunEpoch {}",
                        fence.runner_run_epoch
                    ));
                }
                Ok(())
            }
            FastInputFenceMeta::OperatorTakeover {
                agent_boot_nonce,
                takeover_epoch,
            } => {
                if agent_boot_nonce != self.preempt.agent_boot_nonce() {
                    return Err(anyhow!(
                        "OperatorTakeover agentBootNonce mismatch (expected {}, got {})",
                        self.preempt.agent_boot_nonce(),
                        agent_boot_nonce
                    ));
                }
                let mut cur = self.active_takeover_epoch.load(Ordering::Acquire);
                loop {
                    if *takeover_epoch < cur {
                        return Err(anyhow!(
                            "stale OperatorTakeover takeoverEpoch {} < {}",
                            takeover_epoch,
                            cur
                        ));
                    }
                    if *takeover_epoch == cur {
                        break;
                    }
                    match self.active_takeover_epoch.compare_exchange_weak(
                        cur,
                        *takeover_epoch,
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    ) {
                        Ok(_) => {
                            // Operator takeover supersedes any in-flight agent fast-path run
                            self.preempt.record_human_preempt(
                                "operator_takeover",
                                5_000,
                                Some(self.input.as_ref()),
                            );
                            break;
                        }
                        Err(actual) => cur = actual,
                    }
                }
                Ok(())
            }
        }
    }

    fn resolve_target_ref_coords(
        &self,
        x: Option<f64>,
        y: Option<f64>,
        target_ref: Option<&str>,
    ) -> Result<(Option<f64>, Option<f64>)> {
        if x.is_some() && y.is_some() {
            return Ok((x, y));
        }
        if let Some(tref) = target_ref {
            let nodes = self.a11y.query_ui_tree(250)?;
            let node = nodes
                .iter()
                .find(|n| n.node_ref == tref)
                .ok_or_else(|| anyhow!("targetRef {tref} not found"))?;
            let (cx, cy) = InputCoordinateMapper::bounds_center(node.bounds);
            return Ok((Some(cx), Some(cy)));
        }
        Ok((x, y))
    }

    /// Decodes, fence-checks (`tskb_ext_fence_v1`), and injects an incoming binary
    /// `TSKB 0x03 FAST_INPUT` frame (`< 1ms`).
    pub fn handle_binary_frame(&self, raw: Bytes) -> Result<()> {
        let frame = TskbFrame::decode(raw)?;
        match frame.kind {
            FrameKind::FastInput => {
                if self.fence_ext_negotiated() || !frame.meta_bytes.is_empty() {
                    let fence_meta = frame.decode_fence_meta()?;
                    self.validate_fast_input_fence(&fence_meta)?;
                }

                let action = frame.fast_input_action()?;
                let payload = FastInputPayload::decode(&frame.payload_bytes)?;
                if matches!(
                    action,
                    FastInputAction::PointerMove
                        | FastInputAction::PointerDown
                        | FastInputAction::PointerUp
                ) {
                    let (lx, ly) = self
                        .input
                        .coordinate_mapper()
                        .normalized_to_logical(payload.normalized_x(), payload.normalized_y());
                    self.motion_window.mark_agent_motion(lx, ly, 60);
                }
                self.input.inject_fast_input(action, payload)?;
                Ok(())
            }
            other => {
                tracing::debug!(?other, "ignoring unexpected inbound binary frame kind");
                Ok(())
            }
        }
    }

    pub async fn handle_command(self: &Arc<Self>, request_id: String, cmd: HostCommandPayload) {
        match cmd {
            HostCommandPayload::Observe { options } => {
                self.handle_observe(request_id, options).await;
            }
            HostCommandPayload::Act { request } => {
                let res = self.handle_act(request).await;
                self.send_command_result(request_id, res);
            }
            HostCommandPayload::ActChunk { target_id, chunk } => {
                let chunk_res = self.handle_act_chunk(target_id, chunk).await;
                let val = serde_json::to_value(chunk_res).map_err(Into::into);
                self.send_command_result(request_id, val);
            }
            HostCommandPayload::Exec { request } => {
                let res = self
                    .shell
                    .execute(&request)
                    .await
                    .and_then(|r| Ok(serde_json::to_value(r)?));
                self.send_command_result(request_id, res);
            }
            HostCommandPayload::WatchUpsert { watcher } => {
                let watcher_id = watcher.watcher_id.clone();
                self.watchers.upsert(watcher);
                self.send_command_result(
                    request_id,
                    Ok(serde_json::json!({ "watcherId": watcher_id, "active": true })),
                );
            }
            HostCommandPayload::WatchRemove { watcher_id } => {
                let removed = self.watchers.remove(&watcher_id);
                self.send_command_result(
                    request_id,
                    Ok(serde_json::json!({ "watcherId": watcher_id, "removed": removed })),
                );
            }
            HostCommandPayload::StreamStart { request } => {
                let res = self.handle_stream_start(request);
                self.send_command_result(request_id, res);
            }
            HostCommandPayload::StreamKeyframe {
                stream_id,
                stream_slot,
                ..
            } => {
                let res = self.handle_stream_keyframe(stream_id.as_deref(), stream_slot);
                self.send_command_result(request_id, res);
            }
            HostCommandPayload::StreamStop {
                stream_id,
                stream_slot,
                ..
            } => {
                let res = self.handle_stream_stop(stream_id.as_deref(), stream_slot);
                self.send_command_result(request_id, res);
            }
            HostCommandPayload::EmergencyStop {
                clear_watchers,
                target_id,
            } => {
                let stopped_streams = self.stop_all_streams();
                let keys_released = match self.input.release_all_keys() {
                    Ok(()) => true,
                    Err(err) => {
                        tracing::warn!(%err, "failed to release all keys on emergency_stop");
                        false
                    }
                };
                let removed_watchers = if clear_watchers.unwrap_or(true) {
                    if let Some(ref tid) = target_id {
                        self.watchers.clear_for_target(tid)
                    } else {
                        self.watchers.clear_all()
                    }
                } else {
                    0
                };
                self.send_command_result(
                    request_id,
                    Ok(serde_json::json!({
                        "ok": true,
                        "stoppedStreams": stopped_streams,
                        "removedWatchers": removed_watchers,
                        "releasedKeys": keys_released,
                    })),
                );
            }
        }
    }

    fn send_command_result(&self, request_id: String, res: Result<serde_json::Value>) {
        match res {
            Ok(payload) => self.send_json(&NodeEnvelope::Result {
                request_id,
                ok: true,
                payload: Some(payload),
                error: None,
            }),
            Err(err) => self.send_json(&NodeEnvelope::Result {
                request_id,
                ok: false,
                payload: None,
                error: Some(err.to_string()),
            }),
        }
    }

    async fn handle_observe(&self, request_id: String, options: ObserveOptions) {
        let captured_at_ms = now_ms();
        let captured_at_us = now_us();
        let active_app = self.current_active_app();
        let max_nodes = if options.fast_path_som.unwrap_or(false) {
            options.max_ui_nodes.max(240)
        } else {
            options.max_ui_nodes
        };
        let mut ui_nodes = if options.include_ui_tree || options.fast_path_som.unwrap_or(false) {
            self.a11y.query_ui_tree(max_nodes).ok()
        } else {
            None
        };

        let want_fast_som = options.fast_path_som.unwrap_or(false);
        let privacy_scanned = want_fast_som || options.privacy_fail_closed.is_some();
        let fallback_frame = self.default_output_frame(options.output_id.as_deref());

        let (resolved_output_frame, redaction_rects) = if privacy_scanned {
            let privacy_fail_closed = options.privacy_fail_closed.unwrap_or(true);
            match self
                .scan_privacy(
                    options.output_id.as_deref(),
                    privacy_fail_closed,
                    active_app.as_ref(),
                    &fallback_frame,
                )
                .await
            {
                PrivacyScanOutcome::Allowed {
                    output_frame,
                    redaction_rects_px,
                } => (Some(output_frame), redaction_rects_px),
                PrivacyScanOutcome::Blocked { code, detail, .. } => {
                    let obs = ObservationResult {
                        target_id: options.target_id,
                        captured_at_ms,
                        resolution: self.capture.resolution(),
                        active_app,
                        ui_nodes: None,
                        capture_backend: Some(self.capture.backend_name().to_string()),
                        input_backend: Some(self.input.backend_name().to_string()),
                        frame_unavailable_reason: Some(detail),
                        ui_tree_skipped_reason: Some(code.to_string()),
                        frame_seq: None,
                        candidates: None,
                        output_frame: Some(fallback_frame),
                        privacy_blocked_reason: Some(code.to_string()),
                        privacy_redacted_regions: None,
                        som_annotated: Some(false),
                        frame: None,
                    };
                    self.send_command_result(
                        request_id,
                        serde_json::to_value(obs).map_err(Into::into),
                    );
                    return;
                }
            }
        } else {
            (None, Vec::new())
        };

        if !redaction_rects.is_empty() {
            if let Some(nodes) = ui_nodes.as_mut() {
                let (frame_width, frame_height) = resolved_output_frame
                    .as_ref()
                    .map(|frame| {
                        (
                            frame.physical_capture_size.width,
                            frame.physical_capture_size.height,
                        )
                    })
                    .unwrap_or_else(|| {
                        let resolution = self.capture.resolution();
                        (resolution.width, resolution.height)
                    });
                filter_ui_nodes_against_redactions(
                    nodes,
                    frame_width,
                    frame_height,
                    &redaction_rects,
                );
            }
        }

        let unavailable_ui_tree_reason =
            self.empty_ui_tree_unavailable_reason(options.include_ui_tree, ui_nodes.as_deref());

        if options.include_frame && self.binary_frames_negotiated() {
            match self.capture.capture_frame() {
                Ok(raw_frame) => {
                    let unified_seq_u32 = raw_frame.seq as u32;
                    let unified_seq_u64 = raw_frame.seq;

                    if want_fast_som {
                        let out_frame = resolved_output_frame.clone().unwrap_or_else(|| {
                            self.default_output_frame(options.output_id.as_deref())
                        });
                        match annotate_som_frame(
                            &raw_frame,
                            ui_nodes.as_deref().unwrap_or(&[]),
                            &redaction_rects,
                            &out_frame.output_id,
                            options.som_grid,
                            options.roi,
                            82,
                        ) {
                            Ok(som) => {
                                let meta = ObserveBinaryMeta {
                                    request_id: request_id.clone(),
                                    target_id: options.target_id.clone(),
                                    captured_at_ms,
                                    resolution: Resolution {
                                        width: som.width,
                                        height: som.height,
                                    },
                                    active_app: active_app.clone(),
                                    ui_nodes: if options.include_ui_tree {
                                        ui_nodes.clone()
                                    } else {
                                        None
                                    },
                                    capture_backend: Some(self.capture.backend_name().to_string()),
                                    input_backend: Some(self.input.backend_name().to_string()),
                                    frame_unavailable_reason: None,
                                    ui_tree_skipped_reason: unavailable_ui_tree_reason.clone(),
                                    frame_seq: Some(unified_seq_u64),
                                    candidates: Some(som.candidates),
                                    output_frame: Some(out_frame),
                                    privacy_blocked_reason: None,
                                    privacy_redacted_regions: Some(som.redacted_regions_applied),
                                    som_annotated: Some(true),
                                };
                                if let Ok(meta_json) = serde_json::to_vec(&meta) {
                                    let frame = TskbFrame::new_observe_binary(
                                        ImageMimeId::Jpeg,
                                        unified_seq_u32,
                                        captured_at_us,
                                        Bytes::from(meta_json),
                                        som.jpeg_bytes,
                                    );
                                    if let Ok(encoded) = frame.encode() {
                                        let _ = self
                                            .outbound_tx
                                            .send(OutboundWsMessage::Binary(encoded));
                                        return;
                                    }
                                }
                            }
                            Err(err) => {
                                let obs = ObservationResult {
                                    target_id: options.target_id,
                                    captured_at_ms,
                                    resolution: self.capture.resolution(),
                                    active_app,
                                    ui_nodes,
                                    capture_backend: Some(self.capture.backend_name().to_string()),
                                    input_backend: Some(self.input.backend_name().to_string()),
                                    frame_unavailable_reason: Some(err.to_string()),
                                    ui_tree_skipped_reason: unavailable_ui_tree_reason,
                                    frame_seq: Some(unified_seq_u64),
                                    candidates: None,
                                    output_frame: Some(out_frame),
                                    privacy_blocked_reason: None,
                                    privacy_redacted_regions: None,
                                    som_annotated: Some(false),
                                    frame: None,
                                };
                                self.send_command_result(
                                    request_id,
                                    serde_json::to_value(obs).map_err(Into::into),
                                );
                                return;
                            }
                        }
                    }

                    let mime = if options.fast_capture.unwrap_or(false) {
                        ImageMimeId::Jpeg
                    } else {
                        ImageMimeId::Png
                    };
                    match encode_unannotated_observe_frame(
                        &raw_frame,
                        options.roi,
                        mime,
                        &redaction_rects,
                        privacy_scanned,
                    ) {
                        Ok((resolution, payload_bytes, privacy_redacted_regions)) => {
                            let meta = ObserveBinaryMeta {
                                request_id: request_id.clone(),
                                target_id: options.target_id.clone(),
                                captured_at_ms,
                                resolution,
                                active_app: active_app.clone(),
                                ui_nodes: ui_nodes.clone(),
                                capture_backend: Some(self.capture.backend_name().to_string()),
                                input_backend: Some(self.input.backend_name().to_string()),
                                frame_unavailable_reason: None,
                                ui_tree_skipped_reason: unavailable_ui_tree_reason.clone(),
                                frame_seq: Some(unified_seq_u64),
                                candidates: None,
                                output_frame: resolved_output_frame.clone(),
                                privacy_blocked_reason: None,
                                privacy_redacted_regions,
                                som_annotated: None,
                            };
                            if let Ok(meta_json) = serde_json::to_vec(&meta) {
                                let frame = TskbFrame::new_observe_binary(
                                    mime,
                                    unified_seq_u32,
                                    captured_at_us,
                                    Bytes::from(meta_json),
                                    payload_bytes,
                                );
                                if let Ok(encoded) = frame.encode() {
                                    let _ =
                                        self.outbound_tx.send(OutboundWsMessage::Binary(encoded));
                                    return;
                                }
                            }
                        }
                        Err(err) => {
                            let obs = ObservationResult {
                                target_id: options.target_id,
                                captured_at_ms,
                                resolution: self.capture.resolution(),
                                active_app,
                                ui_nodes,
                                capture_backend: Some(self.capture.backend_name().to_string()),
                                input_backend: Some(self.input.backend_name().to_string()),
                                frame_unavailable_reason: Some(err.to_string()),
                                ui_tree_skipped_reason: unavailable_ui_tree_reason,
                                frame_seq: Some(unified_seq_u64),
                                candidates: None,
                                output_frame: resolved_output_frame,
                                privacy_blocked_reason: None,
                                privacy_redacted_regions: None,
                                som_annotated: None,
                                frame: None,
                            };
                            self.send_command_result(
                                request_id,
                                serde_json::to_value(obs).map_err(Into::into),
                            );
                            return;
                        }
                    }
                }
                Err(err) => {
                    let obs = ObservationResult {
                        target_id: options.target_id,
                        captured_at_ms,
                        resolution: self.capture.resolution(),
                        active_app,
                        ui_nodes,
                        capture_backend: Some(self.capture.backend_name().to_string()),
                        input_backend: Some(self.input.backend_name().to_string()),
                        frame_unavailable_reason: Some(err.to_string()),
                        ui_tree_skipped_reason: unavailable_ui_tree_reason,
                        frame_seq: None,
                        candidates: None,
                        output_frame: resolved_output_frame,
                        privacy_blocked_reason: None,
                        privacy_redacted_regions: None,
                        som_annotated: None,
                        frame: None,
                    };
                    self.send_command_result(
                        request_id,
                        serde_json::to_value(obs).map_err(Into::into),
                    );
                    return;
                }
            }
        }

        // Standard JSON node.result when includeFrame == false or binaryFrames not negotiated.
        let obs = ObservationResult {
            target_id: options.target_id,
            captured_at_ms,
            resolution: self.capture.resolution(),
            active_app,
            ui_nodes,
            capture_backend: Some(self.capture.backend_name().to_string()),
            input_backend: Some(self.input.backend_name().to_string()),
            frame_unavailable_reason: if options.include_frame {
                Some("binaryFrames not negotiated".to_string())
            } else {
                None
            },
            ui_tree_skipped_reason: if options.include_ui_tree {
                unavailable_ui_tree_reason
            } else {
                Some("includeUiTree=false".to_string())
            },
            frame_seq: None,
            candidates: None,
            output_frame: resolved_output_frame,
            privacy_blocked_reason: None,
            privacy_redacted_regions: None,
            som_annotated: None,
            frame: None,
        };
        self.send_command_result(request_id, serde_json::to_value(obs).map_err(Into::into));
    }

    fn abort_action_chunk(
        &self,
        target_id: String,
        completed_steps: usize,
        total_steps: usize,
        runner_run_epoch: u64,
        reason: FastPathExitReason,
        detail: impl Into<String>,
    ) -> ActionChunkResult {
        ActionChunkResult {
            ok: false,
            target_id,
            completed_steps,
            total_steps,
            aborted_reason: Some(reason),
            detail: Some(detail.into().chars().take(512).collect()),
            latest_fence: Some(self.preempt.current_fence(runner_run_epoch)),
            settled_frame_seq: None,
        }
    }

    fn check_chunk_fence(
        &self,
        fence: &DualFenceToken,
        frame_topology: u64,
    ) -> Result<(), (FastPathExitReason, String)> {
        if fence.agent_boot_nonce != self.preempt.agent_boot_nonce() {
            let _ = self.input.release_all_keys();
            return Err((
                FastPathExitReason::UserPhysicalPreempted,
                format!(
                    "agentBootNonce mismatch (expected {}, got {})",
                    self.preempt.agent_boot_nonce(),
                    fence.agent_boot_nonce
                ),
            ));
        }
        if fence.device_preempt_seq != self.preempt.device_preempt_seq() {
            let _ = self.input.release_all_keys();
            return Err((
                FastPathExitReason::UserPhysicalPreempted,
                format!(
                    "devicePreemptSeq advanced ({} -> {})",
                    fence.device_preempt_seq,
                    self.preempt.device_preempt_seq()
                ),
            ));
        }
        let live_topo = self.preempt.topology_version();
        if fence.topology_version != live_topo || frame_topology != live_topo {
            return Err((
                FastPathExitReason::DisplayTopologyChanged,
                format!(
                    "display topologyVersion changed (chunk={}, live={})",
                    fence.topology_version, live_topo
                ),
            ));
        }
        if !self.advance_runner_epoch(fence.runner_run_epoch) {
            return Err((
                FastPathExitReason::UnknownInflightEscalated,
                format!("stale runnerRunEpoch {}", fence.runner_run_epoch),
            ));
        }
        Ok(())
    }

    fn find_semantic_uid_follow_node<'a>(
        nodes: &'a [UiNode],
        expected_uid: &str,
    ) -> Option<&'a UiNode> {
        nodes.iter().find(|n| {
            if !n.interactive || !n.enabled.unwrap_or(true) {
                return false;
            }
            let rid = n.resource_id.as_deref().unwrap_or("");
            let lbl = n.label.as_deref().unwrap_or("");
            let uid = if !rid.is_empty() {
                format!("{}:{}:{}", n.role, rid, lbl)
            } else if !lbl.is_empty() {
                format!("{}:{}:{}", n.role, n.node_ref, lbl)
            } else {
                format!("{}:{}", n.role, n.node_ref)
            };
            uid == expected_uid
        })
    }

    async fn preemptible_sleep(&self, dur: Duration) -> bool {
        tokio::select! {
            biased;
            _ = self.preempt.notified() => {
                let _ = self.input.release_all_keys();
                true
            }
            _ = tokio::time::sleep(dur) => false,
        }
    }

    /// Executes an atomic `act.chunk` batch with per-step dual-fence validation, focus window
    /// drift checking (`FOCUS_WINDOW_DRIFT_ABORT`), 64-bit `dHash` CAS (`HammingDistance <= 10`,
    /// with `semantic_node_uid` follow fallback before `CAS_FRAME_DRIFT_ABORT`), terminal-aware
    /// atomic clipboard slot paste, and `< 1ms` mid-chunk `USER_PHYSICAL_PREEMPTED` abort.
    async fn handle_act_chunk(&self, target_id: String, chunk: ActionChunk) -> ActionChunkResult {
        let total_steps = chunk.steps.len();
        let runner_epoch = chunk.fence.runner_run_epoch;
        let mut completed_steps = 0usize;
        let mut last_settled_seq: Option<u64> = None;

        if let Err((reason, detail)) =
            self.check_chunk_fence(&chunk.fence, chunk.output_frame.topology_version)
        {
            return self.abort_action_chunk(
                target_id,
                0,
                total_steps,
                runner_epoch,
                reason,
                detail,
            );
        }

        let blocked_patterns = self.blocked_app_patterns();
        let scan_active_app = self.current_active_app();
        let privacy_redaction_rects = match self
            .scan_privacy(
                Some(&chunk.output_frame.output_id),
                false,
                scan_active_app.as_ref(),
                &chunk.output_frame,
            )
            .await
        {
            PrivacyScanOutcome::Allowed {
                redaction_rects_px, ..
            } => redaction_rects_px,
            PrivacyScanOutcome::Blocked { code, detail, .. } => {
                return self.abort_action_chunk(
                    target_id,
                    0,
                    total_steps,
                    runner_epoch,
                    FastPathExitReason::PrivacyToplevelBlocked,
                    format!("{code}: {detail}"),
                );
            }
        };

        for step in &chunk.steps {
            // Re-verify fence & focus window hash prior to every step
            if let Err((reason, detail)) =
                self.check_chunk_fence(&chunk.fence, chunk.output_frame.topology_version)
            {
                return self.abort_action_chunk(
                    target_id,
                    completed_steps,
                    total_steps,
                    runner_epoch,
                    reason,
                    detail,
                );
            }

            let active_app = self.current_active_app();
            if !matches_focus_window_hash(&chunk.expected_focus_window_hash, active_app.as_ref()) {
                return self.abort_action_chunk(
                    target_id,
                    completed_steps,
                    total_steps,
                    runner_epoch,
                    FastPathExitReason::FocusWindowDriftAbort,
                    format!(
                        "focused window drifted away from expected '{}'",
                        chunk.expected_focus_window_hash
                    ),
                );
            }

            let focused_sensitive = active_app.as_ref().is_some_and(|app| {
                is_sensitive_window_with_patterns(
                    app.app_id.as_deref(),
                    app.title.as_deref(),
                    &blocked_patterns,
                ) || is_sensitive_window_with_patterns(
                    app.package_name.as_deref(),
                    None,
                    &blocked_patterns,
                )
            });
            if focused_sensitive {
                return self.abort_action_chunk(
                    target_id,
                    completed_steps,
                    total_steps,
                    runner_epoch,
                    FastPathExitReason::PrivacyToplevelBlocked,
                    "focused window is a sensitive or self-UI surface",
                );
            }

            match step {
                FastActionStep::Click {
                    output_id,
                    target_id: cand_target_id,
                    point10k,
                    button,
                    require_cas_lock,
                } => {
                    if output_id != &chunk.output_frame.output_id {
                        return self.abort_action_chunk(
                            target_id,
                            completed_steps,
                            total_steps,
                            runner_epoch,
                            FastPathExitReason::DisplayTopologyChanged,
                            format!(
                                "step outputId '{}' != chunk outputFrame.outputId '{}'",
                                output_id, chunk.output_frame.output_id
                            ),
                        );
                    }

                    let resolved_pt10k: [u16; 2] = if let Some(ref cid) = cand_target_id {
                        let Some(cand) = chunk.resolved_candidates.iter().find(|c| &c.id == cid)
                        else {
                            return self.abort_action_chunk(
                                target_id,
                                completed_steps,
                                total_steps,
                                runner_epoch,
                                FastPathExitReason::LowConfidenceEscalate,
                                format!("candidate '{cid}' missing from resolvedCandidates"),
                            );
                        };

                        if *require_cas_lock {
                            let Ok(live_frame) = self.capture.capture_frame() else {
                                return self.abort_action_chunk(
                                    target_id,
                                    completed_steps,
                                    total_steps,
                                    runner_epoch,
                                    FastPathExitReason::CasFrameDriftAbort,
                                    "unable to capture live frame for CAS verification",
                                );
                            };
                            last_settled_seq = Some(live_frame.seq);

                            let Some(expected_hash) = parse_dhash64_hex(&cand.patch_dhash64) else {
                                return self.abort_action_chunk(
                                    target_id,
                                    completed_steps,
                                    total_steps,
                                    runner_epoch,
                                    FastPathExitReason::CasFrameDriftAbort,
                                    "invalid candidate patchDhash64 hex",
                                );
                            };
                            let Ok(live_hash) =
                                compute_patch_dhash64_on_frame(&live_frame, cand.bbox10k)
                            else {
                                return self.abort_action_chunk(
                                    target_id,
                                    completed_steps,
                                    total_steps,
                                    runner_epoch,
                                    FastPathExitReason::CasFrameDriftAbort,
                                    "failed to compute live patch dHash",
                                );
                            };

                            let dist = dhash64_hamming_distance(expected_hash, live_hash);
                            if dist <= CAS_DHASH_MAX_HAMMING_DISTANCE {
                                point10k.unwrap_or_else(|| rect10k_center(cand.bbox10k))
                            } else {
                                // Visual patch drifted (HammingDistance > 10): attempt semantic_node_uid follow fallback
                                let followed = cand.semantic_node_uid.as_deref().and_then(|uid| {
                                    self.a11y.query_ui_tree(240).ok().and_then(|nodes| {
                                        Self::find_semantic_uid_follow_node(&nodes, uid)
                                            .map(|n| normalized_bounds_to_rect10k(n.bounds))
                                    })
                                });
                                let Some(new_bbox) = followed else {
                                    return self.abort_action_chunk(
                                        target_id,
                                        completed_steps,
                                        total_steps,
                                        runner_epoch,
                                        FastPathExitReason::CasFrameDriftAbort,
                                        format!(
                                            "CAS dHash drift on '{cid}': hamming_distance={dist} > {CAS_DHASH_MAX_HAMMING_DISTANCE}"
                                        ),
                                    );
                                };
                                rect10k_center(new_bbox)
                            }
                        } else {
                            point10k.unwrap_or_else(|| rect10k_center(cand.bbox10k))
                        }
                    } else if let Some(pt) = point10k {
                        *pt
                    } else {
                        return self.abort_action_chunk(
                            target_id,
                            completed_steps,
                            total_steps,
                            runner_epoch,
                            FastPathExitReason::LowConfidenceEscalate,
                            "click step missing both targetId and point10k",
                        );
                    };

                    if point10k_in_redaction_rects(
                        resolved_pt10k,
                        chunk.output_frame.physical_capture_size.width,
                        chunk.output_frame.physical_capture_size.height,
                        &privacy_redaction_rects,
                    ) {
                        return self.abort_action_chunk(
                            target_id,
                            completed_steps,
                            total_steps,
                            runner_epoch,
                            FastPathExitReason::PrivacyToplevelBlocked,
                            format!(
                                "resolved click point ({}, {}) lands inside a redacted Layer 0 region",
                                resolved_pt10k[0], resolved_pt10k[1]
                            ),
                        );
                    }

                    let (lx, ly) = chunk
                        .output_frame
                        .norm10k_to_logical_inject(resolved_pt10k[0], resolved_pt10k[1]);
                    self.motion_window.mark_agent_motion(lx, ly, 60);

                    let (btn_code, clicks) = match button.to_ascii_lowercase().as_str() {
                        "right" => (3u16, 1usize),
                        "middle" => (2u16, 1usize),
                        "double" => (1u16, 2usize),
                        _ => (1u16, 1usize),
                    };
                    let payload = FastInputPayload {
                        x_tenths: resolved_pt10k[0].min(10_000),
                        y_tenths: resolved_pt10k[1].min(10_000),
                        code: btn_code,
                        modifiers: 0,
                        delta_x: 0,
                        delta_y: 0,
                    };

                    if let Err(err) = self
                        .input
                        .inject_fast_input(FastInputAction::PointerMove, payload)
                    {
                        return self.abort_action_chunk(
                            target_id,
                            completed_steps,
                            total_steps,
                            runner_epoch,
                            FastPathExitReason::UnknownInflightEscalated,
                            err.to_string(),
                        );
                    }

                    for click_idx in 0..clicks {
                        if let Err(err) = self
                            .input
                            .inject_fast_input(FastInputAction::PointerDown, payload)
                        {
                            let _ = self.input.release_all_keys();
                            return self.abort_action_chunk(
                                target_id,
                                completed_steps,
                                total_steps,
                                runner_epoch,
                                FastPathExitReason::UnknownInflightEscalated,
                                err.to_string(),
                            );
                        }
                        let preempted = self.preemptible_sleep(Duration::from_millis(16)).await;
                        let _ = self
                            .input
                            .inject_fast_input(FastInputAction::PointerUp, payload);
                        if preempted {
                            return self.abort_action_chunk(
                                target_id,
                                completed_steps,
                                total_steps,
                                runner_epoch,
                                FastPathExitReason::UserPhysicalPreempted,
                                "aborted mid-click on physical human preemption",
                            );
                        }
                        if click_idx + 1 < clicks
                            && self.preemptible_sleep(Duration::from_millis(35)).await
                        {
                            return self.abort_action_chunk(
                                target_id,
                                completed_steps,
                                total_steps,
                                runner_epoch,
                                FastPathExitReason::UserPhysicalPreempted,
                                "aborted mid-double-click on physical human preemption",
                            );
                        }
                    }
                }
                FastActionStep::TypeSlot {
                    output_id,
                    text_slot_key,
                    clear_first,
                    method,
                    paste_chord,
                } => {
                    if output_id != &chunk.output_frame.output_id {
                        return self.abort_action_chunk(
                            target_id,
                            completed_steps,
                            total_steps,
                            runner_epoch,
                            FastPathExitReason::DisplayTopologyChanged,
                            "type_slot outputId mismatch",
                        );
                    }
                    let Some(slot_text) = chunk.resolved_text_slots.get(text_slot_key) else {
                        return self.abort_action_chunk(
                            target_id,
                            completed_steps,
                            total_steps,
                            runner_epoch,
                            FastPathExitReason::LowConfidenceEscalate,
                            format!("textSlotKey '{text_slot_key}' missing from resolvedTextSlots"),
                        );
                    };

                    let app_id = active_app.as_ref().and_then(|a| a.app_id.as_deref());
                    let method_norm = method.trim().to_ascii_lowercase();

                    let type_fut = async {
                        match method_norm.as_str() {
                            "keystroke" | "xkb_raw" => {
                                if *clear_first {
                                    self.input.hotkey(&["ctrl".into(), "a".into()]).map_err(
                                        |e| {
                                            (
                                                FastPathExitReason::UnknownInflightEscalated,
                                                e.to_string(),
                                            )
                                        },
                                    )?;
                                    self.input.hotkey(&["backspace".into()]).map_err(|e| {
                                        (
                                            FastPathExitReason::UnknownInflightEscalated,
                                            e.to_string(),
                                        )
                                    })?;
                                }
                                self.input.type_text(slot_text).map_err(|e| {
                                    (FastPathExitReason::UnknownInflightEscalated, e.to_string())
                                })
                            }
                            "clipboard" | "clipboard_atomic" => execute_atomic_clipboard_paste(
                                self.clipboard.as_ref(),
                                self.input.as_ref(),
                                slot_text,
                                *clear_first,
                                paste_chord,
                                app_id,
                            )
                            .await
                            .map(|_| ())
                            .map_err(|e| match e {
                                ClipboardError::BackendUnavailable(msg) => {
                                    (FastPathExitReason::ClipboardBackendUnavailable, msg)
                                }
                                ClipboardError::OperationFailed(msg) => {
                                    (FastPathExitReason::UnknownInflightEscalated, msg)
                                }
                            }),
                            _ => {
                                if self.clipboard.is_available() {
                                    execute_atomic_clipboard_paste(
                                        self.clipboard.as_ref(),
                                        self.input.as_ref(),
                                        slot_text,
                                        *clear_first,
                                        paste_chord,
                                        app_id,
                                    )
                                    .await
                                    .map(|_| ())
                                    .map_err(|e| match e {
                                        ClipboardError::BackendUnavailable(msg) => {
                                            (FastPathExitReason::ClipboardBackendUnavailable, msg)
                                        }
                                        ClipboardError::OperationFailed(msg) => {
                                            (FastPathExitReason::UnknownInflightEscalated, msg)
                                        }
                                    })
                                } else if slot_text.is_ascii() {
                                    if *clear_first {
                                        let _ = self.input.hotkey(&["ctrl".into(), "a".into()]);
                                        let _ = self.input.hotkey(&["backspace".into()]);
                                    }
                                    self.input.type_text(slot_text).map_err(|e| {
                                        (
                                            FastPathExitReason::UnknownInflightEscalated,
                                            e.to_string(),
                                        )
                                    })
                                } else {
                                    Err((
                                        FastPathExitReason::ClipboardBackendUnavailable,
                                        "non-ASCII slot requires atomic clipboard backend".into(),
                                    ))
                                }
                            }
                        }
                    };

                    let step_outcome = tokio::select! {
                        biased;
                        _ = self.preempt.notified() => {
                            let _ = self.input.release_all_keys();
                            Err((
                                FastPathExitReason::UserPhysicalPreempted,
                                "aborted mid-type_slot on physical human preemption".to_string(),
                            ))
                        }
                        res = type_fut => res,
                    };

                    if let Err((reason, detail)) = step_outcome {
                        return self.abort_action_chunk(
                            target_id,
                            completed_steps,
                            total_steps,
                            runner_epoch,
                            reason,
                            detail,
                        );
                    }
                }
                FastActionStep::Key { output_id, chord } => {
                    if output_id != &chunk.output_frame.output_id {
                        return self.abort_action_chunk(
                            target_id,
                            completed_steps,
                            total_steps,
                            runner_epoch,
                            FastPathExitReason::DisplayTopologyChanged,
                            "key step outputId mismatch",
                        );
                    }
                    if is_forbidden_key_chord(chord) {
                        return self.abort_action_chunk(
                            target_id,
                            completed_steps,
                            total_steps,
                            runner_epoch,
                            FastPathExitReason::RiskConfirmationRequired,
                            format!("forbidden high-risk key chord '{chord}'"),
                        );
                    }
                    let keys: Vec<String> = chord
                        .split('+')
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .collect();
                    if let Err(err) = self.input.hotkey(&keys) {
                        let _ = self.input.release_all_keys();
                        return self.abort_action_chunk(
                            target_id,
                            completed_steps,
                            total_steps,
                            runner_epoch,
                            FastPathExitReason::UnknownInflightEscalated,
                            err.to_string(),
                        );
                    }
                }
                FastActionStep::Scroll {
                    output_id,
                    anchor10k,
                    dx10k,
                    dy10k,
                } => {
                    if output_id != &chunk.output_frame.output_id {
                        return self.abort_action_chunk(
                            target_id,
                            completed_steps,
                            total_steps,
                            runner_epoch,
                            FastPathExitReason::DisplayTopologyChanged,
                            "scroll step outputId mismatch",
                        );
                    }
                    let scale_wheel = |d: i32| -> i32 {
                        if d == 0 {
                            0
                        } else {
                            let scaled = d / 10;
                            if scaled == 0 {
                                d.signum()
                            } else {
                                scaled.clamp(-1_200, 1_200)
                            }
                        }
                    };
                    let p = FastInputPayload {
                        x_tenths: anchor10k[0].min(10_000),
                        y_tenths: anchor10k[1].min(10_000),
                        code: 0,
                        modifiers: 0,
                        delta_x: scale_wheel(*dx10k),
                        delta_y: scale_wheel(*dy10k),
                    };
                    let (lx, ly) = chunk
                        .output_frame
                        .norm10k_to_logical_inject(p.x_tenths, p.y_tenths);
                    self.motion_window.mark_agent_motion(lx, ly, 60);
                    let move_p = FastInputPayload {
                        delta_x: 0,
                        delta_y: 0,
                        ..p
                    };
                    let _ = self
                        .input
                        .inject_fast_input(FastInputAction::PointerMove, move_p);
                    if let Err(err) = self.input.inject_fast_input(FastInputAction::Wheel, p) {
                        return self.abort_action_chunk(
                            target_id,
                            completed_steps,
                            total_steps,
                            runner_epoch,
                            FastPathExitReason::UnknownInflightEscalated,
                            err.to_string(),
                        );
                    }
                }
                FastActionStep::WaitSettled {
                    output_id,
                    max_wait_ms,
                    quiet_diff_ratio,
                    region10k,
                } => {
                    if output_id != &chunk.output_frame.output_id {
                        return self.abort_action_chunk(
                            target_id,
                            completed_steps,
                            total_steps,
                            runner_epoch,
                            FastPathExitReason::DisplayTopologyChanged,
                            "wait_settled outputId mismatch",
                        );
                    }
                    let roi = region10k.map(rect10k_to_normalized_bounds);
                    let deadline =
                        Instant::now() + Duration::from_millis((*max_wait_ms).clamp(20, 5_000));
                    let mut prev_frame = self.capture.capture_frame().ok();
                    if let Some(ref f) = prev_frame {
                        last_settled_seq = Some(f.seq);
                    }
                    while Instant::now() < deadline {
                        if self.preemptible_sleep(Duration::from_millis(35)).await {
                            return self.abort_action_chunk(
                                target_id,
                                completed_steps,
                                total_steps,
                                runner_epoch,
                                FastPathExitReason::UserPhysicalPreempted,
                                "aborted wait_settled on physical human preemption",
                            );
                        }
                        if let Ok(cur_frame) = self.capture.capture_frame() {
                            last_settled_seq = Some(cur_frame.seq);
                            if let Some(ref prev) = prev_frame {
                                if let Ok(delta) = cur_frame.compute_frame_delta(prev, roi) {
                                    if delta <= *quiet_diff_ratio {
                                        break;
                                    }
                                }
                            }
                            prev_frame = Some(cur_frame);
                        }
                    }
                }
            }

            completed_steps += 1;
        }

        if last_settled_seq.is_none() {
            if let Ok(f) = self.capture.capture_frame() {
                last_settled_seq = Some(f.seq);
            }
        }

        ActionChunkResult {
            ok: true,
            target_id,
            completed_steps,
            total_steps,
            aborted_reason: None,
            detail: None,
            latest_fence: Some(self.preempt.current_fence(runner_epoch)),
            settled_frame_seq: last_settled_seq,
        }
    }

    async fn handle_act(&self, request: ActRequest) -> Result<serde_json::Value> {
        let total_steps = request.steps.len();
        let mut completed_steps = 0usize;

        for step in &request.steps {
            match step {
                ActionStep::WaitUi {
                    role,
                    resource_id,
                    text_contains,
                    checked,
                    enabled,
                    focused,
                    negate,
                    timeout_ms,
                } => {
                    let selector = UiSelector {
                        role: role.clone(),
                        resource_id: resource_id.clone(),
                        text_contains: text_contains.clone(),
                        checked: *checked,
                        enabled: *enabled,
                        focused: *focused,
                        ..Default::default()
                    };
                    let deadline = Instant::now() + Duration::from_millis(*timeout_ms);
                    let want_negate = negate.unwrap_or(false);
                    loop {
                        let nodes = self.a11y.query_ui_tree(250)?;
                        let matched = nodes.iter().any(|n| selector.matches(n));
                        if matched != want_negate {
                            break;
                        }
                        if Instant::now() >= deadline {
                            let result = ActResult {
                                ok: false,
                                target_id: request.target_id,
                                completed_steps,
                                total_steps,
                                aborted_reason: Some("wait_ui timed out".into()),
                                observation: None,
                            };
                            return Ok(serde_json::to_value(result)?);
                        }
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
                ActionStep::AssertText {
                    text_contains,
                    role,
                    resource_id,
                    checked,
                    negate,
                } => {
                    let selector = UiSelector {
                        text_contains: Some(text_contains.clone()),
                        role: role.clone(),
                        resource_id: resource_id.clone(),
                        checked: *checked,
                        ..Default::default()
                    };
                    let nodes = self.a11y.query_ui_tree(250)?;
                    let matched = nodes.iter().any(|n| selector.matches(n));
                    let want_negate = negate.unwrap_or(false);
                    if matched == want_negate {
                        let result = ActResult {
                            ok: false,
                            target_id: request.target_id,
                            completed_steps,
                            total_steps,
                            aborted_reason: Some(format!(
                                "assert_text failed for '{text_contains}'"
                            )),
                            observation: None,
                        };
                        return Ok(serde_json::to_value(result)?);
                    }
                }
                ActionStep::A11y {
                    action,
                    selector,
                    target_ref,
                    text,
                    ..
                } => {
                    let resolved_ref = if let Some(r) = target_ref {
                        Some(r.clone())
                    } else if let Some(sel) = selector {
                        self.a11y
                            .query_ui_tree(250)?
                            .into_iter()
                            .find(|n| sel.matches(n))
                            .map(|n| n.node_ref)
                    } else {
                        None
                    };
                    if let Some(node_ref) = resolved_ref {
                        self.a11y
                            .perform_action(&node_ref, action, text.as_deref())?;
                    } else {
                        return Err(anyhow!("a11y step target not found"));
                    }
                }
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
                    target_ref,
                    waypoints,
                } => {
                    let (rx, ry) = self.resolve_target_ref_coords(*x, *y, target_ref.as_deref())?;
                    let resolved = ActionStep::Pointer {
                        action: action.clone(),
                        x: rx,
                        y: ry,
                        to_x: *to_x,
                        to_y: *to_y,
                        delta_y: *delta_y,
                        duration_ms: *duration_ms,
                        hold_start_ms: *hold_start_ms,
                        hold_end_ms: *hold_end_ms,
                        target_ref: target_ref.clone(),
                        waypoints: waypoints.clone(),
                    };
                    self.input.execute_step(&resolved)?;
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
                    scale,
                    target_ref,
                    waypoints,
                } => {
                    let (rx, ry) = self.resolve_target_ref_coords(*x, *y, target_ref.as_deref())?;
                    let resolved = ActionStep::Touch {
                        action: action.clone(),
                        x: rx,
                        y: ry,
                        to_x: *to_x,
                        to_y: *to_y,
                        duration_ms: *duration_ms,
                        hold_start_ms: *hold_start_ms,
                        hold_end_ms: *hold_end_ms,
                        scale: *scale,
                        target_ref: target_ref.clone(),
                        waypoints: waypoints.clone(),
                    };
                    self.input.execute_step(&resolved)?;
                }
                other => {
                    self.input.execute_step(other)?;
                }
            }
            completed_steps += 1;
        }

        if request.settle_ms > 0 {
            tokio::time::sleep(Duration::from_millis(request.settle_ms.min(5_000))).await;
        }

        let observation = if request.observe_after {
            let captured_at_ms = now_ms();
            let mut resolution = self.capture.resolution();
            let mut frame_seq = None;
            let mut frame = None;
            let mut frame_unavailable_reason = None;

            match self.capture.capture_frame() {
                Ok(raw_frame) => {
                    frame_seq = Some(raw_frame.seq);
                    match raw_frame.encode_image(ImageMimeId::Png, None, 82) {
                        Ok((width, height, png_bytes)) => {
                            resolution = Resolution { width, height };
                            frame = Some(CapturedFrame {
                                base64_data: base64_encode(&png_bytes),
                                width,
                                height,
                                mime_type: "image/png".to_string(),
                                som_annotated: Some(false),
                            });
                        }
                        Err(err) => {
                            resolution = raw_frame.resolution();
                            frame_unavailable_reason = Some(err.to_string());
                        }
                    }
                }
                Err(err) => {
                    frame_unavailable_reason = Some(err.to_string());
                }
            }

            let ui_nodes = self.a11y.query_ui_tree(80).ok();
            let ui_tree_skipped_reason =
                self.empty_ui_tree_unavailable_reason(true, ui_nodes.as_deref());
            Some(ObservationResult {
                target_id: request.target_id.clone(),
                captured_at_ms,
                resolution,
                active_app: self.current_active_app(),
                ui_nodes,
                capture_backend: Some(self.capture.backend_name().to_string()),
                input_backend: Some(self.input.backend_name().to_string()),
                frame_unavailable_reason,
                ui_tree_skipped_reason,
                frame_seq,
                candidates: None,
                output_frame: None,
                privacy_blocked_reason: None,
                privacy_redacted_regions: None,
                som_annotated: Some(false),
                frame,
            })
        } else {
            None
        };

        let result = ActResult {
            ok: true,
            target_id: request.target_id,
            completed_steps,
            total_steps,
            aborted_reason: None,
            observation,
        };
        Ok(serde_json::to_value(result)?)
    }

    fn handle_stream_start(&self, req: StreamStartRequest) -> Result<serde_json::Value> {
        let slot = req.stream_slot;
        let _ = self.handle_stream_stop(None, Some(slot));

        let keyframe_notify = Arc::new(Notify::new());
        let kf_clone = Arc::clone(&keyframe_notify);
        let capture = Arc::clone(&self.capture);
        let outbound = self.outbound_tx.clone();
        let stream_id = req.stream_id.clone();
        let target_id = req.target_id.clone();
        let codec_name = req.codec.to_ascii_lowercase();
        let fps = req.fps.clamp(1, 60);
        self.capture.set_target_fps(fps.max(30));
        let bitrate_kbps = req.bitrate_kbps.unwrap_or(2_500);
        let jpeg_quality = req.jpeg_quality.unwrap_or(75);

        let handle = tokio::spawn(async move {
            let interval = Duration::from_millis((1000 / fps.max(1)) as u64);
            let mut ticker = tokio::time::interval(interval);
            let mut seq: u32 = 0;

            if codec_name == "jpeg" {
                let mut sent_first = false;
                loop {
                    tokio::select! {
                        _ = ticker.tick() => {}
                        _ = kf_clone.notified() => {
                            sent_first = false;
                        }
                    }
                    let Ok(frame) = capture.capture_frame() else {
                        continue;
                    };
                    let Ok((w, h, jpg)) = encode_jpeg_preview(&frame, jpeg_quality) else {
                        continue;
                    };
                    seq = seq.wrapping_add(1);
                    let meta_bytes = if !sent_first {
                        sent_first = true;
                        let meta = VideoChunkMeta {
                            stream_id: stream_id.clone(),
                            target_id: target_id.clone(),
                            width: w,
                            height: h,
                            codec: "jpeg".into(),
                            codec_string: None,
                        };
                        Bytes::from(serde_json::to_vec(&meta).unwrap_or_default())
                    } else {
                        Bytes::new()
                    };
                    let tskb = TskbFrame::new_preview_image(
                        slot,
                        ImageMimeId::Jpeg,
                        seq,
                        now_us(),
                        meta_bytes,
                        jpg,
                    );
                    if let Ok(encoded) = tskb.encode() {
                        if outbound.send(OutboundWsMessage::Binary(encoded)).is_err() {
                            break;
                        }
                    }
                }
                return;
            }

            let codec_id = VideoCodecId::from_name(&codec_name).unwrap_or(VideoCodecId::H264);
            let res = capture.resolution();
            let (out_width, out_height) =
                fit_output_size(res.width, res.height, req.max_width, req.max_height);
            let enc_cfg = EncoderConfig {
                input_width: res.width,
                input_height: res.height,
                width: out_width,
                height: out_height,
                fps,
                bitrate_kbps,
                codec: codec_id,
                keyint_frames: fps * 2,
            };

            let mut encoder = match FfmpegVideoEncoder::spawn(enc_cfg).await {
                Ok(enc) => enc,
                Err(err) => {
                    tracing::warn!(%err, "FFmpeg encoder unavailable, falling back to JPEG preview stream");
                    let mut sent_first = false;
                    loop {
                        ticker.tick().await;
                        let Ok(frame) = capture.capture_frame() else {
                            continue;
                        };
                        let Ok((w, h, jpg)) = encode_jpeg_preview(&frame, jpeg_quality) else {
                            continue;
                        };
                        seq = seq.wrapping_add(1);
                        let meta_bytes = if !sent_first {
                            sent_first = true;
                            let meta = VideoChunkMeta {
                                stream_id: stream_id.clone(),
                                target_id: target_id.clone(),
                                width: w,
                                height: h,
                                codec: "jpeg".into(),
                                codec_string: None,
                            };
                            Bytes::from(serde_json::to_vec(&meta).unwrap_or_default())
                        } else {
                            Bytes::new()
                        };
                        let tskb = TskbFrame::new_preview_image(
                            slot,
                            ImageMimeId::Jpeg,
                            seq,
                            now_us(),
                            meta_bytes,
                            jpg,
                        );
                        if let Ok(encoded) = tskb.encode() {
                            if outbound.send(OutboundWsMessage::Binary(encoded)).is_err() {
                                break;
                            }
                        }
                    }
                    return;
                }
            };

            let mut sent_first = false;
            loop {
                tokio::select! {
                    _ = kf_clone.notified() => {
                        if let Err(err) = encoder.force_keyframe().await {
                            tracing::warn!(%err, "failed to force IDR keyframe");
                        }
                    }
                    _ = ticker.tick() => {
                        if let Ok(frame) = capture.capture_frame() {
                            if let Ok((_, _, rgba)) = frame.to_rgba_bytes(None) {
                                let _ = encoder.push_rgba_frame(&rgba).await;
                            }
                        }
                        while let Some(unit) = encoder.try_recv_unit() {
                            seq = seq.wrapping_add(1);
                            let include_meta = !sent_first || unit.keyframe;
                            if include_meta {
                                sent_first = true;
                            }
                            let meta_bytes = if include_meta {
                                let meta = VideoChunkMeta {
                                    stream_id: stream_id.clone(),
                                    target_id: target_id.clone(),
                                    width: encoder.width(),
                                    height: encoder.height(),
                                    codec: unit.codec.as_str().to_string(),
                                    codec_string: unit.codec_string.clone(),
                                };
                                Bytes::from(serde_json::to_vec(&meta).unwrap_or_default())
                            } else {
                                Bytes::new()
                            };
                            let tskb = TskbFrame::new_video_chunk(
                                slot,
                                unit.keyframe,
                                unit.codec,
                                seq,
                                now_us(),
                                meta_bytes,
                                unit.data,
                            );
                            if let Ok(encoded) = tskb.encode() {
                                if outbound.send(OutboundWsMessage::Binary(encoded)).is_err() {
                                    encoder.stop().await;
                                    return;
                                }
                            }
                        }
                    }
                }
            }
        });

        if let Ok(mut map) = self.streams.lock() {
            map.insert(
                slot,
                ActiveStream {
                    stream_id: req.stream_id.clone(),
                    target_id: req.target_id.clone(),
                    stream_slot: slot,
                    keyframe_notify,
                    handle,
                },
            );
        }

        Ok(serde_json::json!({
            "ok": true,
            "streamId": req.stream_id,
            "targetId": req.target_id,
            "streamSlot": slot,
            "codec": req.codec,
            "fps": fps,
        }))
    }

    fn handle_stream_keyframe(
        &self,
        stream_id: Option<&str>,
        stream_slot: Option<u8>,
    ) -> Result<serde_json::Value> {
        let mut triggered = 0usize;
        if let Ok(map) = self.streams.lock() {
            for active in map.values() {
                let matches = stream_slot.is_some_and(|s| s == active.stream_slot)
                    || stream_id.is_some_and(|id| id == active.stream_id)
                    || (stream_slot.is_none() && stream_id.is_none());
                if matches {
                    active.keyframe_notify.notify_one();
                    triggered += 1;
                }
            }
        }
        Ok(serde_json::json!({ "ok": true, "triggered": triggered }))
    }

    fn handle_stream_stop(
        &self,
        stream_id: Option<&str>,
        stream_slot: Option<u8>,
    ) -> Result<serde_json::Value> {
        let mut stopped = 0usize;
        if let Ok(mut map) = self.streams.lock() {
            let slots: Vec<u8> = map
                .values()
                .filter(|a| {
                    stream_slot.is_some_and(|s| s == a.stream_slot)
                        || stream_id.is_some_and(|id| id == a.stream_id)
                        || (stream_slot.is_none() && stream_id.is_none())
                })
                .map(|a| a.stream_slot)
                .collect();
            for s in slots {
                if let Some(active) = map.remove(&s) {
                    active.handle.abort();
                    let _ = active.target_id;
                    stopped += 1;
                }
            }
            if map.is_empty() {
                self.capture.set_target_fps(2);
            }
        }
        Ok(serde_json::json!({ "ok": true, "stopped": stopped }))
    }

    pub fn stop_all_streams(&self) -> usize {
        let mut stopped = 0usize;
        if let Ok(mut map) = self.streams.lock() {
            for (_, active) in map.drain() {
                active.handle.abort();
                stopped += 1;
            }
        }
        self.capture.set_target_fps(2);
        stopped
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::a11y::MockAccessibilityBackend;
    use crate::capture::MockCaptureBackend;
    use crate::input::clipboard_atomic::MockClipboardBackend;
    use crate::input::{MockInputBackend, RecordedInputEvent};

    struct FailingCaptureBackend {
        resolution: Resolution,
    }

    fn make_test_ui_node(node_ref: &str, label: &str, bounds: NormalizedBounds) -> UiNode {
        UiNode {
            actions: Some(vec!["click".into()]),
            bounds,
            checkable: None,
            checked: None,
            content_description: None,
            depth: Some(1),
            editable: Some(false),
            enabled: Some(true),
            focused: Some(false),
            interactive: true,
            label: Some(label.to_string()),
            package_name: None,
            password: None,
            node_ref: node_ref.to_string(),
            resource_id: Some(format!("id_{node_ref}")),
            role: "button".to_string(),
            scrollable: None,
            selected: None,
            value: None,
        }
    }

    impl CaptureBackend for FailingCaptureBackend {
        fn backend_name(&self) -> &'static str {
            "failing-test"
        }

        fn resolution(&self) -> Resolution {
            self.resolution
        }

        fn capture_frame(&self) -> Result<crate::capture::ring_buffer::RawFrame> {
            anyhow::bail!("synthetic capture failure")
        }
    }

    #[tokio::test]
    async fn target_descriptor_advertises_video_stream() {
        let cap = Arc::new(MockCaptureBackend::new(640, 360));
        let mapper = InputCoordinateMapper::new(cap.resolution(), 1.0);
        let inp = Arc::new(MockInputBackend::new(mapper));
        let a11y = Arc::new(MockAccessibilityBackend::new());
        let (tx, _rx) = mpsc::unbounded_channel();

        let router = AgentRouter::new(
            "node-1".into(),
            "linux:display:0".into(),
            cap,
            inp,
            a11y,
            ShellExecutor::new(false),
            tx,
        );
        let desc = router.target_descriptor();
        assert!(
            desc.capabilities.iter().any(|c| c == "video.stream"),
            "capabilities must include video.stream, got {:?}",
            desc.capabilities
        );
    }

    #[tokio::test]
    async fn emergency_stop_releases_all_keys() {
        let cap = Arc::new(MockCaptureBackend::new(320, 240));
        let mapper = InputCoordinateMapper::new(cap.resolution(), 1.0);
        let inp = Arc::new(MockInputBackend::new(mapper));
        let a11y = Arc::new(MockAccessibilityBackend::new());
        let (tx, mut rx) = mpsc::unbounded_channel();

        let router = AgentRouter::new(
            "node-1".into(),
            "linux:display:0".into(),
            cap,
            inp.clone(),
            a11y,
            ShellExecutor::new(false),
            tx,
        );

        router
            .handle_command(
                "req-estop".into(),
                HostCommandPayload::EmergencyStop {
                    clear_watchers: Some(true),
                    target_id: None,
                },
            )
            .await;

        assert_eq!(inp.release_all_keys_count(), 1);
        let msg = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("should receive result")
            .expect("channel open");
        let OutboundWsMessage::Text(txt) = msg else {
            panic!("expected JSON text result");
        };
        let v: serde_json::Value = serde_json::from_str(&txt).unwrap();
        assert_eq!(v["requestId"], "req-estop");
        assert_eq!(v["ok"], true);
        assert_eq!(v["payload"]["releasedKeys"], true);
    }

    #[tokio::test]
    async fn emits_human_intervened_event_with_fence_seq_and_nonce_immediately() {
        let cap = Arc::new(MockCaptureBackend::new(320, 240));
        let mapper = InputCoordinateMapper::new(cap.resolution(), 1.0);
        let inp = Arc::new(MockInputBackend::new(mapper));
        let a11y = Arc::new(MockAccessibilityBackend::new());
        let (tx, mut rx) = mpsc::unbounded_channel();

        let router = AgentRouter::new(
            "node-1".into(),
            "linux:display:0".into(),
            cap,
            inp.clone(),
            a11y,
            ShellExecutor::new(false),
            tx,
        );
        tokio::task::yield_now().await;

        let t0 = Instant::now();
        inp.simulate_human_intervention("physical_evdev_input", 4_000);

        let msg = tokio::time::timeout(Duration::from_millis(30), rx.recv())
            .await
            .expect("should emit human.intervened event in < 30ms without 75ms polling delay")
            .expect("channel open");
        assert!(t0.elapsed() < Duration::from_millis(30));

        let OutboundWsMessage::Text(txt) = msg else {
            panic!("expected JSON text event");
        };
        let env: NodeEnvelope = serde_json::from_str(&txt).unwrap();
        match env {
            NodeEnvelope::Event {
                node_id,
                payload:
                    NodeEventPayload::HumanIntervened {
                        target_id,
                        reason,
                        cooldown_ms,
                        occurred_at_ms,
                        device_preempt_seq,
                        agent_boot_nonce,
                    },
            } => {
                assert_eq!(node_id, "node-1");
                assert_eq!(target_id, "linux:display:0");
                assert_eq!(reason, "physical_evdev_input");
                assert_eq!(cooldown_ms, 4_000);
                assert!(occurred_at_ms > 0);
                assert_eq!(device_preempt_seq, Some(1));
                assert_eq!(agent_boot_nonce.as_deref(), Some(router.agent_boot_nonce()));
            }
            other => panic!("unexpected envelope: {other:?}"),
        }
    }

    #[tokio::test]
    async fn fenced_fast_input_enforces_fence_when_negotiated_and_allows_legacy_when_unnegotiated()
    {
        let cap = Arc::new(MockCaptureBackend::new(320, 240));
        let mapper = InputCoordinateMapper::new(cap.resolution(), 1.0);
        let inp = Arc::new(MockInputBackend::new(mapper));
        let a11y = Arc::new(MockAccessibilityBackend::new());
        let (tx, _rx) = mpsc::unbounded_channel();

        let router = AgentRouter::new(
            "node-1".into(),
            "linux:display:0".into(),
            cap,
            inp.clone(),
            a11y,
            ShellExecutor::new(false),
            tx,
        );

        let payload = FastInputPayload {
            x_tenths: 3_000,
            y_tenths: 4_000,
            code: 1,
            modifiers: 0,
            delta_x: 0,
            delta_y: 0,
        };

        // 1. Legacy unfenced fast input works when tskb_ext_fence_v1 is NOT negotiated
        assert!(!router.fence_ext_negotiated());
        let unfenced = TskbFrame::new_fast_input(0, FastInputAction::PointerMove, 1, 100, payload);
        router
            .handle_binary_frame(unfenced.encode().unwrap())
            .expect("legacy unfenced fast input must succeed when unnegotiated");
        assert_eq!(inp.recorded_events().len(), 1);

        // 2. Negotiate tskb_ext_fence_v1 -> unfenced frame MUST be rejected
        router.set_fence_ext_negotiated(true);
        assert!(router
            .handle_binary_frame(unfenced.encode().unwrap())
            .is_err());
        assert_eq!(inp.recorded_events().len(), 1);

        // 3. Valid fenced frame succeeds
        let valid_meta = FastInputFenceMeta::AgentFastPath {
            fence: router.preempt_coordinator().current_fence(1),
            output_id: Some("default".into()),
        };
        let fenced = TskbFrame::new_fenced_fast_input(
            0,
            FastInputAction::PointerDown,
            2,
            200,
            &valid_meta,
            payload,
        );
        router
            .handle_binary_frame(fenced.encode().unwrap())
            .expect("valid fenced fast input must succeed");
        assert_eq!(inp.recorded_events().len(), 2);

        // 4. Physical human preemption bumps device_preempt_seq -> stale fenced frame is dropped!
        inp.simulate_human_intervention("physical_evdev_input", 5_000);
        let before_count = inp.recorded_events().len();
        assert!(router
            .handle_binary_frame(fenced.encode().unwrap())
            .is_err());
        assert_eq!(inp.recorded_events().len(), before_count);
    }

    #[tokio::test]
    async fn act_chunk_executes_cas_click_clipboard_slot_and_aborts_on_drift_or_preempt() {
        let cap = Arc::new(MockCaptureBackend::new(320, 240));
        cap.set_solid_rgba(Some([32, 96, 180, 255]));
        let mapper = InputCoordinateMapper::new(cap.resolution(), 1.0);
        let inp = Arc::new(MockInputBackend::new(mapper));
        let a11y = Arc::new(MockAccessibilityBackend::new());
        let clip = MockClipboardBackend::new(true);
        let preempt = PreemptCoordinator::new();
        let motion = InFlightMotionWindow::new();
        let (tx, mut rx) = mpsc::unbounded_channel();

        let router = AgentRouter::with_runtime(
            "node-1".into(),
            "linux:display:0".into(),
            cap.clone(),
            inp.clone(),
            a11y.clone(),
            clip.clone(),
            preempt.clone(),
            motion,
            ShellExecutor::new(false),
            tx,
        );

        // Step 1: Perform Fast-Path SoM observe to obtain live frame_seq, candidates, and outputFrame
        router
            .handle_command(
                "req-som-obs".into(),
                HostCommandPayload::Observe {
                    options: ObserveOptions {
                        target_id: "linux:display:0".into(),
                        fast_capture: Some(true),
                        fast_path_som: Some(true),
                        include_frame: true,
                        include_ui_tree: false,
                        max_ui_nodes: 80,
                        output_id: Some("DP-1".into()),
                        privacy_fail_closed: Some(true),
                        roi: None,
                        som_grid: true,
                    },
                },
            )
            .await;

        let msg = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .unwrap()
            .unwrap();
        let OutboundWsMessage::Binary(bin) = msg else {
            panic!("expected TSKB OBSERVE_BINARY");
        };
        let tskb = TskbFrame::decode(bin).unwrap();
        let meta: ObserveBinaryMeta = serde_json::from_slice(&tskb.meta_bytes).unwrap();
        assert_eq!(meta.som_annotated, Some(true));
        assert_eq!(meta.frame_seq, Some(tskb.seq as u64));
        let cands = meta.candidates.unwrap();
        assert_eq!(cands.len(), 2);
        let out_frame = meta.output_frame.unwrap();

        // Step 2: Execute valid ActionChunk (CAS click on e001 + atomic clipboard paste into slot)
        let mut slots = HashMap::new();
        slots.insert("search_query".to_string(), "tsukaima fast-path".to_string());
        let chunk = ActionChunk {
            fence: preempt.current_fence(1),
            output_frame: out_frame.clone(),
            reference_frame_seq: meta.frame_seq.unwrap(),
            expected_focus_window_hash: "mock-win-1".into(),
            steps: vec![
                FastActionStep::Click {
                    output_id: "DP-1".into(),
                    target_id: Some("e001".into()),
                    point10k: None,
                    button: "left".into(),
                    require_cas_lock: true,
                },
                FastActionStep::TypeSlot {
                    output_id: "DP-1".into(),
                    text_slot_key: "search_query".into(),
                    clear_first: false,
                    method: "clipboard".into(),
                    paste_chord: "auto".into(),
                },
            ],
            abort_on_stagnation: true,
            resolved_candidates: cands.clone(),
            resolved_text_slots: slots.clone(),
        };

        let res = router
            .handle_act_chunk("linux:display:0".into(), chunk.clone())
            .await;
        assert!(res.ok, "chunk failed: {:?}", res);
        assert_eq!(res.completed_steps, 2);

        // Step 3: Change focused window -> must abort with FOCUS_WINDOW_DRIFT_ABORT
        a11y.set_active_app(Some(ActiveApp {
            app_id: Some("org.mozilla.firefox".into()),
            title: Some("Other Window".into()),
            pid: Some(999),
            window_id: Some("different-win-99".into()),
            package_name: None,
        }));
        let drift_res = router
            .handle_act_chunk("linux:display:0".into(), chunk)
            .await;
        assert!(!drift_res.ok);
        assert_eq!(
            drift_res.aborted_reason,
            Some(FastPathExitReason::FocusWindowDriftAbort)
        );
    }

    #[tokio::test]
    async fn resolves_touch_target_ref_to_bounds_center() {
        let cap = Arc::new(MockCaptureBackend::new(320, 240));
        let mapper = InputCoordinateMapper::new(cap.resolution(), 1.0);
        let inp = Arc::new(MockInputBackend::new(mapper));
        let a11y = Arc::new(MockAccessibilityBackend::new());
        let (tx, _rx) = mpsc::unbounded_channel();

        let router = AgentRouter::new(
            "node-1".into(),
            "linux:display:0".into(),
            cap,
            inp.clone(),
            a11y,
            ShellExecutor::new(false),
            tx,
        );

        router
            .handle_command(
                "req-touch".into(),
                HostCommandPayload::Act {
                    request: ActRequest {
                        target_id: "linux:display:0".into(),
                        steps: vec![ActionStep::Touch {
                            action: "tap".into(),
                            x: None,
                            y: None,
                            to_x: None,
                            to_y: None,
                            duration_ms: None,
                            hold_start_ms: Some(123),
                            hold_end_ms: Some(456),
                            scale: None,
                            target_ref: Some("#1".into()),
                            waypoints: None,
                        },
                        ActionStep::Pointer {
                            action: "drag".into(),
                            x: Some(100.0),
                            y: Some(200.0),
                            to_x: Some(300.0),
                            to_y: Some(400.0),
                            delta_y: None,
                            duration_ms: Some(120),
                            hold_start_ms: Some(234),
                            hold_end_ms: Some(345),
                            target_ref: None,
                            waypoints: None,
                        }],
                        observe_after: false,
                        settle_ms: 0,
                        yield_on_human_input: false,
                    },
                },
            )
            .await;

        let events = inp.recorded_events();
        assert_eq!(events.len(), 2);
        match &events[0] {
            RecordedInputEvent::ActionStep(ActionStep::Touch {
                x,
                y,
                hold_start_ms,
                hold_end_ms,
                ..
            }) => {
                assert_eq!(*x, Some(500.0));
                assert_eq!(*y, Some(490.0));
                assert_eq!(*hold_start_ms, Some(123));
                assert_eq!(*hold_end_ms, Some(456));
            }
            other => panic!("unexpected recorded event: {other:?}"),
        }
        match &events[1] {
            RecordedInputEvent::ActionStep(ActionStep::Pointer {
                hold_start_ms,
                hold_end_ms,
                ..
            }) => {
                assert_eq!(*hold_start_ms, Some(234));
                assert_eq!(*hold_end_ms, Some(345));
            }
            other => panic!("unexpected recorded event: {other:?}"),
        }
    }

    #[tokio::test]
    async fn act_observe_after_captures_png_frame_and_frame_seq() {
        let cap = Arc::new(MockCaptureBackend::new(64, 48));
        let mapper = InputCoordinateMapper::new(cap.resolution(), 1.0);
        let inp = Arc::new(MockInputBackend::new(mapper));
        let a11y = Arc::new(MockAccessibilityBackend::new());
        let (tx, _rx) = mpsc::unbounded_channel();

        let router = AgentRouter::new(
            "node-1".into(),
            "linux:display:0".into(),
            cap.clone(),
            inp,
            a11y,
            ShellExecutor::new(false),
            tx,
        );

        let value = router
            .handle_act(ActRequest {
                target_id: "linux:display:0".into(),
                steps: vec![],
                observe_after: true,
                settle_ms: 0,
                yield_on_human_input: false,
            })
            .await
            .unwrap();
        let result: ActResult = serde_json::from_value(value).unwrap();
        assert!(result.ok);
        let observation = result
            .observation
            .expect("observe_after must attach observation");
        assert_eq!(
            observation.resolution,
            Resolution {
                width: 64,
                height: 48
            }
        );
        let captured_seq = cap
            .ring()
            .latest()
            .expect("capture must populate ring buffer")
            .seq;
        assert_eq!(observation.frame_seq, Some(captured_seq));
        assert_eq!(observation.som_annotated, Some(false));
        let frame = observation
            .frame
            .expect("observe_after must attach captured frame");
        assert_eq!(frame.width, 64);
        assert_eq!(frame.height, 48);
        assert_eq!(frame.mime_type, "image/png");
        assert_eq!(frame.som_annotated, Some(false));
        assert!(
            frame.base64_data.starts_with(concat!("iVBOR", "w0KGgo")),
            "frame payload must start with the PNG signature"
        );
    }

    #[tokio::test]
    async fn act_observe_after_reports_unavailable_frame_without_failing() {
        let cap: Arc<dyn CaptureBackend> = Arc::new(FailingCaptureBackend {
            resolution: Resolution {
                width: 64,
                height: 48,
            },
        });
        let mapper = InputCoordinateMapper::new(
            Resolution {
                width: 64,
                height: 48,
            },
            1.0,
        );
        let inp = Arc::new(MockInputBackend::new(mapper));
        let a11y = Arc::new(MockAccessibilityBackend::new());
        let (tx, _rx) = mpsc::unbounded_channel();

        let router = AgentRouter::new(
            "node-1".into(),
            "linux:display:0".into(),
            cap,
            inp,
            a11y,
            ShellExecutor::new(false),
            tx,
        );

        let value = router
            .handle_act(ActRequest {
                target_id: "linux:display:0".into(),
                steps: vec![],
                observe_after: true,
                settle_ms: 0,
                yield_on_human_input: false,
            })
            .await
            .expect("capture failure must not fail the act response");
        let result: ActResult = serde_json::from_value(value).unwrap();
        assert!(result.ok);
        let observation = result
            .observation
            .expect("observe_after must attach observation");
        assert!(observation.frame.is_none());
        assert_eq!(
            observation.frame_unavailable_reason.as_deref(),
            Some("synthetic capture failure")
        );
        assert_eq!(observation.frame_seq, None);
        assert_eq!(
            observation.resolution,
            Resolution {
                width: 64,
                height: 48
            }
        );
    }

    #[tokio::test]
    async fn unannotated_observe_applies_full_frame_redaction_before_roi_crop() {
        let cap = Arc::new(MockCaptureBackend::new(200, 100));
        cap.set_solid_rgba(Some([180, 80, 40, 255]));
        let mapper = InputCoordinateMapper::new(cap.resolution(), 1.0);
        let inp = Arc::new(MockInputBackend::new(mapper));
        let a11y = Arc::new(MockAccessibilityBackend::new());
        a11y.set_nodes(vec![
            make_test_ui_node(
                "#redacted",
                "Redacted Entry",
                NormalizedBounds {
                    x: 600.0,
                    y: 300.0,
                    width: 200.0,
                    height: 200.0,
                },
            ),
            make_test_ui_node(
                "#visible",
                "Visible Button",
                NormalizedBounds {
                    x: 100.0,
                    y: 100.0,
                    width: 200.0,
                    height: 200.0,
                },
            ),
        ]);
        let (tx, mut rx) = mpsc::unbounded_channel();
        let router = AgentRouter::new(
            "node-1".into(),
            "linux:display:0".into(),
            cap.clone(),
            inp,
            a11y,
            ShellExecutor::new(false),
            tx,
        );
        let output_frame = OutputCoordinateFrame {
            output_id: "DP-1".into(),
            topology_version: 1,
            physical_capture_size: Resolution {
                width: 200,
                height: 100,
            },
            logical_inject_size: Resolution {
                width: 200,
                height: 100,
            },
            scale_milli: 1_000,
            transform_rot: 0,
            output_logical_origin: Some((0, 0)),
            global_desktop_logical_rect: None,
        };
        router.set_privacy_scan_override(Some(PrivacyScanOutcome::Allowed {
            output_frame,
            redaction_rects_px: vec![PixelRedactionRect {
                x: 120,
                y: 20,
                width: 40,
                height: 40,
            }],
        }));

        router
            .handle_command(
                "req-unannotated".into(),
                HostCommandPayload::Observe {
                    options: ObserveOptions {
                        target_id: "linux:display:0".into(),
                        fast_capture: Some(false),
                        fast_path_som: Some(false),
                        include_frame: true,
                        include_ui_tree: true,
                        max_ui_nodes: 80,
                        output_id: Some("DP-1".into()),
                        privacy_fail_closed: Some(true),
                        roi: Some(NormalizedBounds {
                            x: 500.0,
                            y: 0.0,
                            width: 500.0,
                            height: 1_000.0,
                        }),
                        som_grid: false,
                    },
                },
            )
            .await;

        let msg = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .unwrap()
            .unwrap();
        let OutboundWsMessage::Binary(bin) = msg else {
            panic!("expected TSKB OBSERVE_BINARY");
        };
        let tskb = TskbFrame::decode(bin).unwrap();
        let meta: ObserveBinaryMeta = serde_json::from_slice(&tskb.meta_bytes).unwrap();
        assert_eq!(meta.som_annotated, None);
        assert_eq!(meta.privacy_redacted_regions, Some(1));
        assert_eq!(
            meta.resolution,
            Resolution {
                width: 100,
                height: 100,
            }
        );
        let ui_nodes = meta.ui_nodes.expect("ui tree must be included");
        assert_eq!(ui_nodes.len(), 1);
        assert_eq!(ui_nodes[0].label.as_deref(), Some("Visible Button"));

        let decoded = image::load_from_memory(&tskb.payload_bytes)
            .unwrap()
            .to_rgba8();
        assert_eq!(decoded.dimensions(), (100, 100));
        let redacted = decoded.get_pixel(30, 30);
        assert_eq!(redacted.0, [0, 0, 0, 255]);
        let untouched = decoded.get_pixel(5, 5);
        assert_eq!(untouched.0, [180, 80, 40, 255]);
    }

    fn test_output_frame(width: u32, height: u32) -> OutputCoordinateFrame {
        OutputCoordinateFrame {
            output_id: "DP-1".into(),
            topology_version: 1,
            physical_capture_size: Resolution { width, height },
            logical_inject_size: Resolution { width, height },
            scale_milli: 1_000,
            transform_rot: 0,
            output_logical_origin: Some((0, 0)),
            global_desktop_logical_rect: None,
        }
    }

    fn click_chunk(
        fence: DualFenceToken,
        output_frame: OutputCoordinateFrame,
        point10k: [u16; 2],
    ) -> ActionChunk {
        ActionChunk {
            fence,
            output_frame,
            reference_frame_seq: 1,
            expected_focus_window_hash: "mock-win-1".into(),
            steps: vec![FastActionStep::Click {
                output_id: "DP-1".into(),
                target_id: None,
                point10k: Some(point10k),
                button: "left".into(),
                require_cas_lock: false,
            }],
            abort_on_stagnation: true,
            resolved_candidates: Vec::new(),
            resolved_text_slots: HashMap::new(),
        }
    }

    #[tokio::test]
    async fn act_chunk_rejects_sensitive_focused_window_and_synced_blocked_app() {
        let cap = Arc::new(MockCaptureBackend::new(200, 100));
        let mapper = InputCoordinateMapper::new(cap.resolution(), 1.0);
        let inp = Arc::new(MockInputBackend::new(mapper));
        let a11y = Arc::new(MockAccessibilityBackend::new());
        let preempt = PreemptCoordinator::new();
        let (tx, _rx) = mpsc::unbounded_channel();
        let router = AgentRouter::with_runtime(
            "node-1".into(),
            "linux:display:0".into(),
            cap,
            inp.clone(),
            a11y.clone(),
            MockClipboardBackend::new(true),
            preempt.clone(),
            InFlightMotionWindow::new(),
            ShellExecutor::new(false),
            tx,
        );
        let output_frame = test_output_frame(200, 100);

        a11y.set_active_app(Some(ActiveApp {
            app_id: Some("firefox".into()),
            package_name: Some("firefox".into()),
            pid: Some(1),
            title: Some("Tsukaima WebUI".into()),
            window_id: Some("mock-win-1".into()),
        }));
        let webui_res = router
            .handle_act_chunk(
                "linux:display:0".into(),
                click_chunk(preempt.current_fence(1), output_frame.clone(), [500, 500]),
            )
            .await;
        assert!(!webui_res.ok);
        assert_eq!(
            webui_res.aborted_reason,
            Some(FastPathExitReason::PrivacyToplevelBlocked)
        );
        assert!(inp.recorded_events().is_empty());

        router.set_synced_blocked_app_patterns(vec!["acmevault".into()]);
        a11y.set_active_app(Some(ActiveApp {
            app_id: Some("AcmeVault".into()),
            package_name: Some("AcmeVault".into()),
            pid: Some(2),
            title: Some("Synthetic Vault".into()),
            window_id: Some("mock-win-1".into()),
        }));
        let blocked_res = router
            .handle_act_chunk(
                "linux:display:0".into(),
                click_chunk(preempt.current_fence(1), output_frame, [500, 500]),
            )
            .await;
        assert!(!blocked_res.ok);
        assert_eq!(
            blocked_res.aborted_reason,
            Some(FastPathExitReason::PrivacyToplevelBlocked)
        );
        assert!(inp.recorded_events().is_empty());
    }

    #[tokio::test]
    async fn act_chunk_rejects_resolved_points_inside_redacted_rects() {
        let cap = Arc::new(MockCaptureBackend::new(200, 100));
        let mapper = InputCoordinateMapper::new(cap.resolution(), 1.0);
        let inp = Arc::new(MockInputBackend::new(mapper));
        let a11y = Arc::new(MockAccessibilityBackend::new());
        let preempt = PreemptCoordinator::new();
        let (tx, _rx) = mpsc::unbounded_channel();
        let router = AgentRouter::with_runtime(
            "node-1".into(),
            "linux:display:0".into(),
            cap,
            inp.clone(),
            a11y,
            MockClipboardBackend::new(true),
            preempt.clone(),
            InFlightMotionWindow::new(),
            ShellExecutor::new(false),
            tx,
        );
        let output_frame = test_output_frame(200, 100);
        router.set_privacy_scan_override(Some(PrivacyScanOutcome::Allowed {
            output_frame: output_frame.clone(),
            redaction_rects_px: vec![PixelRedactionRect {
                x: 120,
                y: 20,
                width: 40,
                height: 40,
            }],
        }));

        // Normalized (7000, 4000) -> physical (140, 40), inside the redacted rect.
        let rejected = router
            .handle_act_chunk(
                "linux:display:0".into(),
                click_chunk(preempt.current_fence(1), output_frame.clone(), [7000, 4000]),
            )
            .await;
        assert!(!rejected.ok);
        assert_eq!(
            rejected.aborted_reason,
            Some(FastPathExitReason::PrivacyToplevelBlocked)
        );
        assert!(inp.recorded_events().is_empty());

        // Normalized (2000, 2000) -> physical (40, 20), outside the redacted rect.
        let allowed = router
            .handle_act_chunk(
                "linux:display:0".into(),
                click_chunk(preempt.current_fence(1), output_frame, [2000, 2000]),
            )
            .await;
        assert!(allowed.ok, "safe click should proceed: {allowed:?}");
        assert!(!inp.recorded_events().is_empty());
    }

    #[tokio::test]
    async fn observe_populates_ui_tree_skipped_reason_when_atspi_unavailable() {
        let cap = Arc::new(MockCaptureBackend::new(200, 100));
        let mapper = InputCoordinateMapper::new(cap.resolution(), 1.0);
        let inp = Arc::new(MockInputBackend::new(mapper));
        let a11y = Arc::new(MockAccessibilityBackend::new());
        let reason = "AT-SPI2 desktop accessibility is disabled (org.a11y.Status.IsEnabled=false)";
        a11y.set_nodes(Vec::new());
        a11y.set_unavailable_reason(Some(reason.to_string()));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let router = AgentRouter::with_runtime(
            "node-1".into(),
            "linux:display:0".into(),
            cap,
            inp,
            a11y.clone(),
            MockClipboardBackend::new(true),
            PreemptCoordinator::new(),
            InFlightMotionWindow::new(),
            ShellExecutor::new(false),
            tx,
        );

        // JSON observe path (include_frame = false, include_ui_tree = true)
        router
            .handle_command(
                "obs-json".into(),
                HostCommandPayload::Observe {
                    options: ObserveOptions {
                        target_id: "linux:display:0".into(),
                        fast_capture: None,
                        fast_path_som: None,
                        include_frame: false,
                        include_ui_tree: true,
                        max_ui_nodes: 80,
                        output_id: None,
                        privacy_fail_closed: None,
                        roi: None,
                        som_grid: false,
                    },
                },
            )
            .await;
        let OutboundWsMessage::Text(json_msg) = rx.recv().await.unwrap() else {
            panic!("expected JSON node.result");
        };
        let env: serde_json::Value = serde_json::from_str(&json_msg).unwrap();
        assert_eq!(env["payload"]["uiTreeSkippedReason"], reason);

        // Binary unannotated observe path (include_frame = true, include_ui_tree = true)
        router
            .handle_command(
                "obs-bin".into(),
                HostCommandPayload::Observe {
                    options: ObserveOptions {
                        target_id: "linux:display:0".into(),
                        fast_capture: Some(true),
                        fast_path_som: None,
                        include_frame: true,
                        include_ui_tree: true,
                        max_ui_nodes: 80,
                        output_id: None,
                        privacy_fail_closed: None,
                        roi: None,
                        som_grid: false,
                    },
                },
            )
            .await;
        let OutboundWsMessage::Binary(bin_msg) = rx.recv().await.unwrap() else {
            panic!("expected TSKB OBSERVE_BINARY");
        };
        let tskb = TskbFrame::decode(bin_msg).unwrap();
        let meta: ObserveBinaryMeta = serde_json::from_slice(&tskb.meta_bytes).unwrap();
        assert_eq!(meta.ui_tree_skipped_reason.as_deref(), Some(reason));

        // When include_ui_tree = false, JSON reports includeUiTree=false and binary omits reason.
        router
            .handle_command(
                "obs-no-tree".into(),
                HostCommandPayload::Observe {
                    options: ObserveOptions {
                        target_id: "linux:display:0".into(),
                        fast_capture: None,
                        fast_path_som: None,
                        include_frame: false,
                        include_ui_tree: false,
                        max_ui_nodes: 80,
                        output_id: None,
                        privacy_fail_closed: None,
                        roi: None,
                        som_grid: false,
                    },
                },
            )
            .await;
        let OutboundWsMessage::Text(no_tree_msg) = rx.recv().await.unwrap() else {
            panic!("expected JSON node.result");
        };
        let no_tree_env: serde_json::Value = serde_json::from_str(&no_tree_msg).unwrap();
        assert_eq!(
            no_tree_env["payload"]["uiTreeSkippedReason"],
            "includeUiTree=false"
        );

        // When ui_nodes is non-empty, ui_tree_skipped_reason is None even if backend cached a reason.
        let sample_nodes = MockAccessibilityBackend::new().query_ui_tree(1).unwrap();
        a11y.set_nodes(sample_nodes);
        router
            .handle_command(
                "obs-with-nodes".into(),
                HostCommandPayload::Observe {
                    options: ObserveOptions {
                        target_id: "linux:display:0".into(),
                        fast_capture: Some(true),
                        fast_path_som: None,
                        include_frame: true,
                        include_ui_tree: true,
                        max_ui_nodes: 80,
                        output_id: None,
                        privacy_fail_closed: None,
                        roi: None,
                        som_grid: false,
                    },
                },
            )
            .await;
        let OutboundWsMessage::Binary(with_nodes_msg) = rx.recv().await.unwrap() else {
            panic!("expected TSKB OBSERVE_BINARY");
        };
        let tskb = TskbFrame::decode(with_nodes_msg).unwrap();
        let meta: ObserveBinaryMeta = serde_json::from_slice(&tskb.meta_bytes).unwrap();
        assert_eq!(meta.ui_tree_skipped_reason, None);
    }
}
