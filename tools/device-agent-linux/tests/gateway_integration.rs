use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::Message;
use tsukaima_device_agent_linux::a11y::MockAccessibilityBackend;
use tsukaima_device_agent_linux::capture::{CaptureBackend, MockCaptureBackend};
use tsukaima_device_agent_linux::exec::shell::ShellExecutor;
use tsukaima_device_agent_linux::gateway::client::{GatewayClient, GatewayClientConfig};
use tsukaima_device_agent_linux::gateway::router::{AgentRouter, OutboundWsMessage};
use tsukaima_device_agent_linux::input::clipboard_atomic::{MockClipboardBackend, UTF8_PLAIN_MIME};
use tsukaima_device_agent_linux::input::coords::InputCoordinateMapper;
use tsukaima_device_agent_linux::input::cursor_probe::InFlightMotionWindow;
use tsukaima_device_agent_linux::input::preempt::PreemptCoordinator;
use tsukaima_device_agent_linux::input::{MockInputBackend, RecordedInputEvent};
use tsukaima_device_agent_linux::protocol::binary::{
    is_valid_hex_nonce64, modifiers, DualFenceToken, FastInputAction, FastInputFenceMeta,
    FastInputPayload, FrameKind, ImageMimeId, TskbFrame, TSKB_EXT_FENCE_V1,
};
use tsukaima_device_agent_linux::protocol::control::{
    ActionChunk, ActionChunkResult, FastActionStep, FastPathExitReason, ObserveBinaryMeta,
    VideoChunkMeta,
};

#[tokio::test]
async fn end_to_end_gateway_handshake_binary_observe_stream_and_fast_input() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let server_task = tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        let mut captured_auth = String::new();
        let mut captured_uri = String::new();
        let mut ws = tokio_tungstenite::accept_hdr_async(tcp, |req: &Request, resp: Response| {
            captured_uri = req.uri().to_string();
            if let Some(h) = req.headers().get("Authorization") {
                captured_auth = h.to_str().unwrap_or("").to_string();
            }
            Ok(resp)
        })
        .await
        .unwrap();

        assert_eq!(captured_auth, "Bearer test-secret-token");
        assert!(captured_uri.contains("access_token=test-secret-token"));

        // 1. Expect node.hello v2 advertising tskb_ext_fence_v1 and agentBootNonce
        let hello_msg = ws.next().await.unwrap().unwrap();
        let hello_json: serde_json::Value =
            serde_json::from_str(hello_msg.to_text().unwrap()).unwrap();
        assert_eq!(hello_json["type"], "node.hello");
        assert_eq!(hello_json["protocolVersion"], 2);
        assert_eq!(hello_json["binaryFrames"], true);
        assert_eq!(
            hello_json["videoCodecs"],
            serde_json::json!(["h264", "jpeg"])
        );
        assert_eq!(
            hello_json["extensions"],
            serde_json::json!([TSKB_EXT_FENCE_V1])
        );
        let boot_nonce = hello_json["agentBootNonce"]
            .as_str()
            .expect("node.hello must advertise agentBootNonce");
        assert!(is_valid_hex_nonce64(boot_nonce));

        let caps = hello_json["targets"][0]["capabilities"]
            .as_array()
            .expect("targets[0].capabilities must be an array");
        assert!(
            caps.iter().any(|c| c == "video.stream"),
            "node.hello must advertise video.stream capability, got {caps:?}"
        );

        // 2. Send legacy host.welcome (without extensions -> backwards-compatible unfenced 0x03 allowed)
        let welcome = serde_json::json!({
            "type": "host.welcome",
            "nodeId": "test-node",
            "acceptedAtMs": 1765820000000u64,
            "heartbeatIntervalMs": 30000,
            "protocolVersion": 2,
            "binaryFrames": true,
            "blockedAppPatterns": ["acmevault", "tsukaima webui"]
        });
        ws.send(Message::Text(welcome.to_string().into()))
            .await
            .unwrap();

        // 3. Send observe (includeFrame=true) -> expect TSKB 0x02 OBSERVE_BINARY with unified seq == frameSeq
        let obs_cmd = serde_json::json!({
            "type": "host.command",
            "requestId": "req-obs-1",
            "payload": {
                "command": "observe",
                "options": {
                    "targetId": "linux:display:0",
                    "includeFrame": true,
                    "includeUiTree": true
                }
            }
        });
        ws.send(Message::Text(obs_cmd.to_string().into()))
            .await
            .unwrap();

        let obs_frame = loop {
            match ws.next().await.unwrap().unwrap() {
                Message::Binary(bin) => break TskbFrame::decode(bin).unwrap(),
                Message::Text(_) => continue,
                _ => continue,
            }
        };
        assert_eq!(obs_frame.kind, FrameKind::ObserveBinary);
        assert_eq!(obs_frame.image_mime().unwrap(), ImageMimeId::Png);
        let obs_meta: ObserveBinaryMeta = serde_json::from_slice(&obs_frame.meta_bytes).unwrap();
        assert_eq!(obs_meta.request_id, "req-obs-1");
        assert_eq!(obs_meta.target_id, "linux:display:0");
        assert_eq!(obs_meta.frame_seq, Some(obs_frame.seq as u64));
        assert_eq!(&obs_frame.payload_bytes[0..8], b"\x89PNG\r\n\x1a\n");

        // 4. Send observe (includeFrame=false) -> expect JSON node.result
        let obs_no_frame = serde_json::json!({
            "type": "host.command",
            "requestId": "req-obs-2",
            "payload": {
                "command": "observe",
                "options": {
                    "targetId": "linux:display:0",
                    "includeFrame": false,
                    "includeUiTree": true
                }
            }
        });
        ws.send(Message::Text(obs_no_frame.to_string().into()))
            .await
            .unwrap();

        let res_obs_2 = loop {
            if let Message::Text(t) = ws.next().await.unwrap().unwrap() {
                let v: serde_json::Value = serde_json::from_str(&t).unwrap();
                if v["type"] == "node.result" && v["requestId"] == "req-obs-2" {
                    break v;
                }
            }
        };
        assert_eq!(res_obs_2["ok"], true);
        assert_eq!(res_obs_2["payload"]["targetId"], "linux:display:0");

        // 5. Send incoming binary TSKB 0x03 FAST_INPUT (legacy unfenced mode)
        let fast_payload = FastInputPayload {
            x_tenths: 2_500,
            y_tenths: 7_500,
            code: 1,
            modifiers: modifiers::CTRL,
            delta_x: 0,
            delta_y: 0,
        };
        let fast_frame =
            TskbFrame::new_fast_input(0, FastInputAction::PointerDown, 1, 999_000, fast_payload);
        ws.send(Message::Binary(fast_frame.encode().unwrap()))
            .await
            .unwrap();

        // 6. Start JPEG preview stream on slot 4
        let stream_start = serde_json::json!({
            "type": "host.command",
            "requestId": "req-stream-start",
            "payload": {
                "command": "stream.start",
                "streamId": "stream-jpeg-1",
                "targetId": "linux:display:0",
                "streamSlot": 4,
                "codec": "jpeg",
                "fps": 30
            }
        });
        ws.send(Message::Text(stream_start.to_string().into()))
            .await
            .unwrap();

        let mut preview_frames = Vec::new();
        while preview_frames.len() < 2 {
            if let Message::Binary(bin) = ws.next().await.unwrap().unwrap() {
                let f = TskbFrame::decode(bin).unwrap();
                if f.kind == FrameKind::PreviewImage {
                    preview_frames.push(f);
                }
            }
        }
        assert_eq!(preview_frames[0].stream_slot(), 4);
        assert_eq!(preview_frames[0].image_mime().unwrap(), ImageMimeId::Jpeg);
        let meta: VideoChunkMeta = serde_json::from_slice(&preview_frames[0].meta_bytes).unwrap();
        assert_eq!(meta.stream_id, "stream-jpeg-1");
        assert_eq!(meta.codec, "jpeg");
        assert_eq!(&preview_frames[0].payload_bytes[0..2], &[0xFF, 0xD8]);
        assert!(
            preview_frames[1].meta_bytes.is_empty(),
            "subsequent preview frames should have meta_len=0"
        );

        // 7. Stop stream cleanly
        let stream_stop = serde_json::json!({
            "type": "host.command",
            "requestId": "req-stream-stop",
            "payload": {
                "command": "stream.stop",
                "streamSlot": 4
            }
        });
        ws.send(Message::Text(stream_stop.to_string().into()))
            .await
            .unwrap();

        let stop_res = loop {
            if let Message::Text(t) = ws.next().await.unwrap().unwrap() {
                let v: serde_json::Value = serde_json::from_str(&t).unwrap();
                if v["type"] == "node.result" && v["requestId"] == "req-stream-stop" {
                    break v;
                }
            }
        };
        assert_eq!(stop_res["ok"], true);
        assert_eq!(stop_res["payload"]["stopped"], 1);

        // 8. Send emergency_stop -> expect releasedKeys=true
        let estop = serde_json::json!({
            "type": "host.command",
            "requestId": "req-estop-1",
            "payload": {
                "command": "emergency_stop",
                "clearWatchers": true
            }
        });
        ws.send(Message::Text(estop.to_string().into()))
            .await
            .unwrap();

        let estop_res = loop {
            if let Message::Text(t) = ws.next().await.unwrap().unwrap() {
                let v: serde_json::Value = serde_json::from_str(&t).unwrap();
                if v["type"] == "node.result" && v["requestId"] == "req-estop-1" {
                    break v;
                }
            }
        };
        assert_eq!(estop_res["ok"], true);
        assert_eq!(estop_res["payload"]["releasedKeys"], true);

        let _ = ws.close(None).await;
    });

    let capture = Arc::new(MockCaptureBackend::new(128, 96));
    let mapper = InputCoordinateMapper::new(capture.resolution(), 1.0);
    let input = Arc::new(MockInputBackend::new(mapper));
    let a11y = Arc::new(MockAccessibilityBackend::new());
    let (outbound_tx, outbound_rx) = mpsc::unbounded_channel::<OutboundWsMessage>();

    let router = AgentRouter::new(
        "test-node".into(),
        "linux:display:0".into(),
        capture,
        input.clone(),
        a11y,
        ShellExecutor::new(true),
        outbound_tx,
    );
    let router_for_assert = Arc::clone(&router);

    let cfg = GatewayClientConfig {
        gateway_url: format!("ws://{addr}/api/device-control/ws"),
        auth_token: Some("test-secret-token".into()),
        allow_query_token_fallback: true,
        insecure_skip_tls_verify: false,
        node_id: "test-node".into(),
        node_name: "Test Linux Node".into(),
        hostname: Some("test-host".into()),
        version: "0.59.1".into(),
        video_codecs: vec!["h264".into(), "jpeg".into()],
        reconnect_delay: Duration::ZERO,
    };

    let mut client = GatewayClient::new(cfg, router, outbound_rx);
    let (_shutdown_tx, shutdown_rx) = watch::channel(false);

    let (client_res, server_res) = tokio::join!(client.run_once(shutdown_rx), server_task);
    client_res.unwrap();
    server_res.unwrap();

    let synced_patterns = router_for_assert.blocked_app_patterns();
    assert!(synced_patterns.iter().any(|pattern| pattern == "acmevault"));
    assert!(synced_patterns
        .iter()
        .any(|pattern| pattern == "tsukaima webui"));

    let events = input.recorded_events();
    assert!(events.iter().any(|e| matches!(
        e,
        RecordedInputEvent::FastInput {
            action: FastInputAction::PointerDown,
            payload
        } if payload.x_tenths == 2_500 && payload.y_tenths == 7_500 && payload.code == 1
    )));
    assert_eq!(
        input.release_all_keys_count(),
        1,
        "emergency_stop must call release_all_keys()"
    );
}

#[tokio::test]
async fn end_to_end_fenced_fast_path_som_act_chunk_and_preemption_over_ws() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let capture = Arc::new(MockCaptureBackend::new(320, 240));
    capture.set_solid_rgba(Some([48, 120, 200, 255]));
    let mapper = InputCoordinateMapper::new(capture.resolution(), 1.0);
    let input = Arc::new(MockInputBackend::new(mapper));
    let a11y = Arc::new(MockAccessibilityBackend::new());
    let clipboard = MockClipboardBackend::new(true);
    clipboard.seed(
        vec![UTF8_PLAIN_MIME.to_string()],
        Bytes::from_static(b"preserved-user-clipboard"),
    );
    let preempt = PreemptCoordinator::new();
    let motion = InFlightMotionWindow::new();
    let (outbound_tx, outbound_rx) = mpsc::unbounded_channel::<OutboundWsMessage>();

    let router = AgentRouter::with_runtime(
        "fast-node".into(),
        "linux:display:0".into(),
        capture.clone(),
        input.clone(),
        a11y,
        clipboard.clone(),
        preempt.clone(),
        motion,
        ShellExecutor::new(false),
        outbound_tx,
    );

    let input_for_server = Arc::clone(&input);
    let server_task = tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();

        // 1. Read node.hello and capture agentBootNonce
        let hello_msg = ws.next().await.unwrap().unwrap();
        let hello_json: serde_json::Value =
            serde_json::from_str(hello_msg.to_text().unwrap()).unwrap();
        let boot_nonce = hello_json["agentBootNonce"].as_str().unwrap().to_string();
        assert_eq!(
            hello_json["extensions"],
            serde_json::json!([TSKB_EXT_FENCE_V1])
        );

        // 2. Echo tskb_ext_fence_v1 in host.welcome to enable strict fence enforcement
        let welcome = serde_json::json!({
            "type": "host.welcome",
            "nodeId": "fast-node",
            "acceptedAtMs": 1765820000000u64,
            "heartbeatIntervalMs": 30000,
            "protocolVersion": 2,
            "binaryFrames": true,
            "extensions": [TSKB_EXT_FENCE_V1],
            "agentBootNonce": boot_nonce,
        });
        ws.send(Message::Text(welcome.to_string().into()))
            .await
            .unwrap();

        // 3. Request Fast-Path SoM observation
        let som_obs = serde_json::json!({
            "type": "host.command",
            "requestId": "req-fast-obs-1",
            "payload": {
                "command": "observe",
                "options": {
                    "targetId": "linux:display:0",
                    "fastPathSom": true,
                    "includeFrame": true,
                    "includeUiTree": false,
                    "outputId": "DP-1",
                    "privacyFailClosed": true
                }
            }
        });
        ws.send(Message::Text(som_obs.to_string().into()))
            .await
            .unwrap();

        let som_frame = loop {
            if let Message::Binary(bin) = ws.next().await.unwrap().unwrap() {
                break TskbFrame::decode(bin).unwrap();
            }
        };
        assert_eq!(som_frame.kind, FrameKind::ObserveBinary);
        assert_eq!(som_frame.image_mime().unwrap(), ImageMimeId::Jpeg);
        assert_eq!(&som_frame.payload_bytes[0..2], &[0xFF, 0xD8]);
        let som_meta: ObserveBinaryMeta = serde_json::from_slice(&som_frame.meta_bytes).unwrap();
        assert_eq!(som_meta.frame_seq, Some(som_frame.seq as u64));
        assert_eq!(som_meta.som_annotated, Some(true));
        let candidates = som_meta.candidates.unwrap();
        assert_eq!(candidates.len(), 2);
        let output_frame = som_meta.output_frame.unwrap();

        // 4. Unfenced 0x03 FAST_INPUT must be rejected when tskb_ext_fence_v1 is negotiated
        let unfenced = TskbFrame::new_fast_input(
            0,
            FastInputAction::PointerDown,
            1,
            100,
            FastInputPayload {
                x_tenths: 1_111,
                y_tenths: 2_222,
                code: 1,
                modifiers: 0,
                delta_x: 0,
                delta_y: 0,
            },
        );
        ws.send(Message::Binary(unfenced.encode().unwrap()))
            .await
            .unwrap();

        // 5. Fenced 0x03 FAST_INPUT with matching DualFenceToken must be accepted
        let fence = DualFenceToken {
            agent_boot_nonce: boot_nonce.clone(),
            device_preempt_seq: 0,
            runner_run_epoch: 1,
            topology_version: 1,
        };
        let fenced = TskbFrame::new_fenced_fast_input(
            0,
            FastInputAction::PointerMove,
            2,
            200,
            &FastInputFenceMeta::AgentFastPath {
                fence: fence.clone(),
                output_id: Some("DP-1".into()),
            },
            FastInputPayload {
                x_tenths: 4_444,
                y_tenths: 5_555,
                code: 0,
                modifiers: 0,
                delta_x: 0,
                delta_y: 0,
            },
        );
        ws.send(Message::Binary(fenced.encode().unwrap()))
            .await
            .unwrap();

        // 6. Dispatch act.chunk (CAS click + atomic clipboard paste)
        let mut slots = HashMap::new();
        slots.insert("q".to_string(), "wayland-layer-0".to_string());
        let chunk = ActionChunk {
            fence: fence.clone(),
            output_frame: output_frame.clone(),
            reference_frame_seq: som_meta.frame_seq.unwrap(),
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
                    text_slot_key: "q".into(),
                    clear_first: false,
                    method: "clipboard".into(),
                    paste_chord: "auto".into(),
                },
            ],
            abort_on_stagnation: true,
            resolved_candidates: candidates.clone(),
            resolved_text_slots: slots.clone(),
        };
        let chunk_cmd = serde_json::json!({
            "type": "host.command",
            "requestId": "req-chunk-ok",
            "payload": {
                "command": "act.chunk",
                "targetId": "linux:display:0",
                "chunk": chunk
            }
        });
        ws.send(Message::Text(chunk_cmd.to_string().into()))
            .await
            .unwrap();

        let chunk_res_val = loop {
            if let Message::Text(t) = ws.next().await.unwrap().unwrap() {
                let v: serde_json::Value = serde_json::from_str(&t).unwrap();
                if v["type"] == "node.result" && v["requestId"] == "req-chunk-ok" {
                    break v;
                }
            }
        };
        assert_eq!(chunk_res_val["ok"], true);
        let chunk_res: ActionChunkResult =
            serde_json::from_value(chunk_res_val["payload"].clone()).unwrap();
        assert!(chunk_res.ok);
        assert_eq!(chunk_res.completed_steps, 2);

        // 7. Trigger physical human preemption -> expect immediate human.intervened with devicePreemptSeq=1,
        // and any stale-fence act.chunk must abort with USER_PHYSICAL_PREEMPTED!
        input_for_server.simulate_human_intervention("physical_evdev_input", 5_000);

        let human_ev = loop {
            if let Message::Text(t) = ws.next().await.unwrap().unwrap() {
                let v: serde_json::Value = serde_json::from_str(&t).unwrap();
                if v["type"] == "node.event" && v["payload"]["event"] == "human.intervened" {
                    break v;
                }
            }
        };
        assert_eq!(human_ev["payload"]["devicePreemptSeq"], 1);
        assert_eq!(human_ev["payload"]["agentBootNonce"], boot_nonce);

        let stale_cmd = serde_json::json!({
            "type": "host.command",
            "requestId": "req-chunk-stale",
            "payload": {
                "command": "act.chunk",
                "targetId": "linux:display:0",
                "chunk": ActionChunk {
                    fence,
                    output_frame,
                    reference_frame_seq: som_meta.frame_seq.unwrap(),
                    expected_focus_window_hash: "mock-win-1".into(),
                    steps: vec![FastActionStep::Key {
                        output_id: "DP-1".into(),
                        chord: "Escape".into(),
                    }],
                    abort_on_stagnation: true,
                    resolved_candidates: candidates,
                    resolved_text_slots: HashMap::new(),
                }
            }
        });
        ws.send(Message::Text(stale_cmd.to_string().into()))
            .await
            .unwrap();

        let stale_res_val = loop {
            if let Message::Text(t) = ws.next().await.unwrap().unwrap() {
                let v: serde_json::Value = serde_json::from_str(&t).unwrap();
                if v["type"] == "node.result" && v["requestId"] == "req-chunk-stale" {
                    break v;
                }
            }
        };
        let stale_res: ActionChunkResult =
            serde_json::from_value(stale_res_val["payload"].clone()).unwrap();
        assert!(!stale_res.ok);
        assert_eq!(
            stale_res.aborted_reason,
            Some(FastPathExitReason::UserPhysicalPreempted)
        );

        let _ = ws.close(None).await;
    });

    let cfg = GatewayClientConfig {
        gateway_url: format!("ws://{addr}/api/device-control/ws"),
        auth_token: None,
        allow_query_token_fallback: false,
        insecure_skip_tls_verify: false,
        node_id: "fast-node".into(),
        node_name: "Fast Linux Node".into(),
        hostname: Some("fast-host".into()),
        version: "0.59.1".into(),
        video_codecs: vec!["h264".into(), "jpeg".into()],
        reconnect_delay: Duration::ZERO,
    };

    let mut client = GatewayClient::new(cfg, router, outbound_rx);
    let (_shutdown_tx, shutdown_rx) = watch::channel(false);

    let (client_res, server_res) = tokio::join!(client.run_once(shutdown_rx), server_task);
    client_res.unwrap();
    server_res.unwrap();

    // Verify unfenced x=1111 was dropped while fenced x=4444 was injected, and user clipboard was restored
    let events = input.recorded_events();
    assert!(!events.iter().any(|e| matches!(
        e,
        RecordedInputEvent::FastInput { payload, .. } if payload.x_tenths == 1_111
    )));
    assert!(events.iter().any(|e| matches!(
        e,
        RecordedInputEvent::FastInput {
            action: FastInputAction::PointerMove,
            payload
        } if payload.x_tenths == 4_444 && payload.y_tenths == 5_555
    )));
    assert_eq!(
        &clipboard.state_snapshot().current_payload[..],
        b"preserved-user-clipboard"
    );
}
