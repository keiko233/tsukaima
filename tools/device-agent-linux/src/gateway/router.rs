//! Command & binary fast-input router for the Tsukaima Linux device agent.

use crate::a11y::AccessibilityBackend;
use crate::capture::encoder::{encode_jpeg_preview, EncoderConfig, FfmpegVideoEncoder};
use crate::capture::CaptureBackend;
use crate::exec::shell::ShellExecutor;
use crate::input::coords::InputCoordinateMapper;
use crate::input::InputBackend;
use crate::protocol::binary::{
    FastInputPayload, FrameKind, ImageMimeId, TskbFrame, VideoCodecId,
};
use crate::protocol::control::{
    now_ms, now_us, ActRequest, ActResult, ActionStep, HostCommandPayload, NodeEnvelope,
    NodeEventPayload, ObservationResult, ObserveBinaryMeta, ObserveOptions, StreamStartRequest,
    TargetDescriptor, UiSelector, VideoChunkMeta,
};
use crate::watcher::engine::EdgeWatcherEngine;
use anyhow::{anyhow, Result};
use bytes::Bytes;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, Notify};
use tokio::task::JoinHandle;

#[derive(Debug, Clone)]
pub enum OutboundWsMessage {
    Text(String),
    Binary(Bytes),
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
    shell: ShellExecutor,
    watchers: Arc<EdgeWatcherEngine>,
    outbound_tx: mpsc::UnboundedSender<OutboundWsMessage>,
    binary_frames_negotiated: AtomicBool,
    observe_seq: AtomicU32,
    streams: Mutex<HashMap<u8, ActiveStream>>,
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

        // Poll physical human-intervention signals from InputBackend and emit `human.intervened`.
        let input_for_human = Arc::clone(&input);
        let node_id_for_human = node_id.clone();
        let target_id_for_human = target_id.clone();
        let out_for_human = outbound_tx.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_millis(75));
            let mut last_emitted_ms = 0u64;
            loop {
                ticker.tick().await;
                if out_for_human.is_closed() {
                    break;
                }
                if let Some(ev) = input_for_human.last_human_intervention() {
                    if ev.occurred_at_ms > last_emitted_ms {
                        last_emitted_ms = ev.occurred_at_ms;
                        let env = NodeEnvelope::Event {
                            node_id: node_id_for_human.clone(),
                            payload: NodeEventPayload::HumanIntervened {
                                target_id: target_id_for_human.clone(),
                                reason: ev.reason,
                                cooldown_ms: ev.cooldown_ms,
                                occurred_at_ms: ev.occurred_at_ms,
                            },
                        };
                        if event_tx.send(env).is_err() {
                            break;
                        }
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
            shell,
            watchers,
            outbound_tx,
            binary_frames_negotiated: AtomicBool::new(true),
            observe_seq: AtomicU32::new(0),
            streams: Mutex::new(HashMap::new()),
        })
    }

    pub fn set_binary_frames_negotiated(&self, enabled: bool) {
        self.binary_frames_negotiated
            .store(enabled, Ordering::Relaxed);
    }

    pub fn binary_frames_negotiated(&self) -> bool {
        self.binary_frames_negotiated.load(Ordering::Relaxed)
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
            active_app: self.capture.active_app().or_else(|| self.a11y.active_app()),
            human_yield_until_ms: None,
        }
    }

    pub fn send_json(&self, env: &NodeEnvelope) {
        if let Ok(text) = serde_json::to_string(env) {
            let _ = self.outbound_tx.send(OutboundWsMessage::Text(text));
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

    /// Directly decodes and injects an incoming binary `TSKB 0x03 FAST_INPUT` frame (<1ms).
    pub fn handle_binary_frame(&self, raw: Bytes) -> Result<()> {
        let frame = TskbFrame::decode(raw)?;
        match frame.kind {
            FrameKind::FastInput => {
                let action = frame.fast_input_action()?;
                let payload = FastInputPayload::decode(&frame.payload_bytes)?;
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
        let active_app = self.capture.active_app().or_else(|| self.a11y.active_app());
        let ui_nodes = if options.include_ui_tree {
            self.a11y.query_ui_tree(options.max_ui_nodes).ok()
        } else {
            None
        };

        if options.include_frame && self.binary_frames_negotiated() {
            match self.capture.capture_frame() {
                Ok(raw_frame) => {
                    let mime = if options.fast_capture.unwrap_or(false) {
                        ImageMimeId::Jpeg
                    } else {
                        ImageMimeId::Png
                    };
                    match raw_frame.encode_image(mime, options.roi, 80) {
                        Ok((w, h, payload_bytes)) => {
                            let meta = ObserveBinaryMeta {
                                request_id: request_id.clone(),
                                target_id: options.target_id.clone(),
                                captured_at_ms,
                                resolution: crate::protocol::control::Resolution {
                                    width: w,
                                    height: h,
                                },
                                active_app: active_app.clone(),
                                ui_nodes: ui_nodes.clone(),
                                capture_backend: Some(self.capture.backend_name().to_string()),
                                input_backend: Some(self.input.backend_name().to_string()),
                                frame_unavailable_reason: None,
                            };
                            if let Ok(meta_json) = serde_json::to_vec(&meta) {
                                let seq = self.observe_seq.fetch_add(1, Ordering::Relaxed) + 1;
                                let frame = TskbFrame::new_observe_binary(
                                    mime,
                                    seq,
                                    captured_at_us,
                                    Bytes::from(meta_json),
                                    payload_bytes,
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
                                ui_tree_skipped_reason: None,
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
                        ui_tree_skipped_reason: None,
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
                None
            } else {
                Some("includeUiTree=false".to_string())
            },
        };
        self.send_command_result(request_id, serde_json::to_value(obs).map_err(Into::into));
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
                    target_ref,
                } => {
                    let (rx, ry) =
                        self.resolve_target_ref_coords(*x, *y, target_ref.as_deref())?;
                    let resolved = ActionStep::Pointer {
                        action: action.clone(),
                        x: rx,
                        y: ry,
                        to_x: *to_x,
                        to_y: *to_y,
                        delta_y: *delta_y,
                        duration_ms: *duration_ms,
                        target_ref: target_ref.clone(),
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
                    scale,
                    target_ref,
                } => {
                    let (rx, ry) =
                        self.resolve_target_ref_coords(*x, *y, target_ref.as_deref())?;
                    let resolved = ActionStep::Touch {
                        action: action.clone(),
                        x: rx,
                        y: ry,
                        to_x: *to_x,
                        to_y: *to_y,
                        duration_ms: *duration_ms,
                        scale: *scale,
                        target_ref: target_ref.clone(),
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
            Some(ObservationResult {
                target_id: request.target_id.clone(),
                captured_at_ms: now_ms(),
                resolution: self.capture.resolution(),
                active_app: self.capture.active_app().or_else(|| self.a11y.active_app()),
                ui_nodes: self.a11y.query_ui_tree(80).ok(),
                capture_backend: Some(self.capture.backend_name().to_string()),
                input_backend: Some(self.input.backend_name().to_string()),
                frame_unavailable_reason: None,
                ui_tree_skipped_reason: None,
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
        // Stop any existing stream on the same slot cleanly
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

            // H.264 / HEVC via FFmpeg Annex-B pipe encoder (with JPEG preview fallback if unavailable)
            let codec_id = VideoCodecId::from_name(&codec_name).unwrap_or(VideoCodecId::H264);
            let res = capture.resolution();
            let enc_cfg = EncoderConfig {
                width: req.max_width.map(|mw| mw.min(res.width)).unwrap_or(res.width),
                height: req
                    .max_height
                    .map(|mh| mh.min(res.height))
                    .unwrap_or(res.height),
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
    use crate::input::{MockInputBackend, RecordedInputEvent};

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
    async fn emits_human_intervened_event_when_physical_input_detected() {
        let cap = Arc::new(MockCaptureBackend::new(320, 240));
        let mapper = InputCoordinateMapper::new(cap.resolution(), 1.0);
        let inp = Arc::new(MockInputBackend::new(mapper));
        let a11y = Arc::new(MockAccessibilityBackend::new());
        let (tx, mut rx) = mpsc::unbounded_channel();

        let _router = AgentRouter::new(
            "node-1".into(),
            "linux:display:0".into(),
            cap,
            inp.clone(),
            a11y,
            ShellExecutor::new(false),
            tx,
        );

        inp.simulate_human_intervention("physical_evdev_input", 4_000);

        let msg = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("should emit human.intervened event")
            .expect("channel open");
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
                    },
            } => {
                assert_eq!(node_id, "node-1");
                assert_eq!(target_id, "linux:display:0");
                assert_eq!(reason, "physical_evdev_input");
                assert_eq!(cooldown_ms, 4_000);
                assert!(occurred_at_ms > 0);
            }
            other => panic!("unexpected envelope: {other:?}"),
        }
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
                            scale: None,
                            target_ref: Some("#1".into()),
                        }],
                        observe_after: false,
                        settle_ms: 0,
                        yield_on_human_input: false,
                    },
                },
            )
            .await;

        let events = inp.recorded_events();
        assert_eq!(events.len(), 1);
        match &events[0] {
            RecordedInputEvent::ActionStep(ActionStep::Touch { x, y, .. }) => {
                assert_eq!(*x, Some(500.0));
                assert_eq!(*y, Some(490.0));
            }
            other => panic!("unexpected recorded event: {other:?}"),
        }
    }
}
