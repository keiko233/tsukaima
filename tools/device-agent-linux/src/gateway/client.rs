//! WebSocket gateway client with Bearer auth header, optional query-token fallback,
//! `node.hello` v2 capability + `tskb_ext_fence_v1` negotiation, heartbeat loop, and
//! binary/text message dispatch.

use crate::gateway::router::{AgentRouter, OutboundWsMessage};
use crate::gateway::tls;
use crate::protocol::binary::TSKB_EXT_FENCE_V1;
use crate::protocol::control::{now_ms, HostEnvelope, NodeEnvelope};
use anyhow::{anyhow, Context, Result};
use futures_util::{SinkExt, StreamExt};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;

#[derive(Debug, Clone)]
pub struct GatewayClientConfig {
    pub gateway_url: String,
    pub auth_token: Option<String>,
    pub allow_query_token_fallback: bool,
    /// Skip TLS certificate verification for `wss://` gateways (self-signed certificates).
    pub insecure_skip_tls_verify: bool,
    pub node_id: String,
    pub node_name: String,
    pub hostname: Option<String>,
    pub version: String,
    pub video_codecs: Vec<String>,
    pub reconnect_delay: Duration,
}

pub struct GatewayClient {
    config: GatewayClientConfig,
    router: Arc<AgentRouter>,
    outbound_rx: Option<mpsc::UnboundedReceiver<OutboundWsMessage>>,
}

impl GatewayClient {
    pub fn new(
        config: GatewayClientConfig,
        router: Arc<AgentRouter>,
        outbound_rx: mpsc::UnboundedReceiver<OutboundWsMessage>,
    ) -> Self {
        Self {
            config,
            router,
            outbound_rx: Some(outbound_rx),
        }
    }

    pub fn build_ws_request(
        gateway_url: &str,
        auth_token: Option<&str>,
        allow_query_token_fallback: bool,
    ) -> Result<tokio_tungstenite::tungstenite::http::Request<()>> {
        let mut final_url = gateway_url.to_string();
        if let Some(token) = auth_token.filter(|t| !t.is_empty()) {
            if allow_query_token_fallback {
                let sep = if final_url.contains('?') { '&' } else { '?' };
                final_url.push(sep);
                final_url.push_str("access_token=");
                final_url.push_str(token);
            }
        }

        let mut req = final_url
            .into_client_request()
            .context("invalid gateway WebSocket URL")?;

        if let Some(token) = auth_token.filter(|t| !t.is_empty()) {
            let header_val = HeaderValue::from_str(&format!("Bearer {token}"))
                .context("invalid auth token for Authorization header")?;
            req.headers_mut().insert("Authorization", header_val);
        }

        Ok(req)
    }

    /// Connects once to the gateway, performs the `node.hello` -> `host.welcome` handshake,
    /// and runs until the WebSocket closes or `shutdown` triggers.
    pub async fn run_once(
        &mut self,
        mut shutdown: tokio::sync::watch::Receiver<bool>,
    ) -> Result<()> {
        let req = Self::build_ws_request(
            &self.config.gateway_url,
            self.config.auth_token.as_deref(),
            self.config.allow_query_token_fallback,
        )?;

        let connector = tls::build_connector(self.config.insecure_skip_tls_verify)?;
        let (ws_stream, _) =
            tokio_tungstenite::connect_async_tls_with_config(req, None, false, Some(connector))
                .await
                .context("WebSocket connection to Tsukaima gateway failed")?;
        let (mut ws_sink, mut ws_stream) = ws_stream.split();

        // Reset per-connection extension negotiation before awaiting host.welcome
        self.router.set_fence_ext_negotiated(false);

        let hello = NodeEnvelope::Hello {
            node_id: self.config.node_id.clone(),
            node_name: self.config.node_name.clone(),
            hostname: self.config.hostname.clone(),
            version: self.config.version.clone(),
            targets: vec![self.router.target_descriptor()],
            protocol_version: 2,
            binary_frames: true,
            video_codecs: self.config.video_codecs.clone(),
            extensions: Some(vec![TSKB_EXT_FENCE_V1.to_string()]),
            agent_boot_nonce: Some(self.router.agent_boot_nonce().to_string()),
        };
        let hello_json = serde_json::to_string(&hello)?;
        ws_sink.send(Message::Text(hello_json.into())).await?;

        let mut outbound_rx = self
            .outbound_rx
            .take()
            .ok_or_else(|| anyhow!("outbound receiver already consumed"))?;

        let mut heartbeat_interval: Option<tokio::time::Interval> = None;

        let result = loop {
            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        let _ = ws_sink.send(Message::Close(None)).await;
                        break Ok(());
                    }
                }
                Some(out_msg) = outbound_rx.recv() => {
                    let ws_msg = match out_msg {
                        OutboundWsMessage::Text(t) => Message::Text(t.into()),
                        OutboundWsMessage::Binary(b) => Message::Binary(b),
                    };
                    if let Err(err) = ws_sink.send(ws_msg).await {
                        break Err(err.into());
                    }
                }
                _ = async {
                    if let Some(ref mut iv) = heartbeat_interval {
                        iv.tick().await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => {
                    let hb = NodeEnvelope::Heartbeat {
                        node_id: self.config.node_id.clone(),
                        sent_at_ms: now_ms(),
                        targets: None,
                    };
                    if let Ok(json) = serde_json::to_string(&hb) {
                        if let Err(err) = ws_sink.send(Message::Text(json.into())).await {
                            break Err(err.into());
                        }
                    }
                }
                maybe_msg = ws_stream.next() => {
                    match maybe_msg {
                        Some(Ok(Message::Text(text))) => {
                            match serde_json::from_str::<HostEnvelope>(&text) {
                                Ok(HostEnvelope::Welcome {
                                    heartbeat_interval_ms,
                                    binary_frames,
                                    protocol_version,
                                    extensions,
                                    blocked_app_patterns,
                                    ..
                                }) => {
                                    let use_binary = binary_frames.unwrap_or(true)
                                        && protocol_version.unwrap_or(2) >= 2;
                                    self.router.set_binary_frames_negotiated(use_binary);
                                    let fence_negotiated = extensions
                                        .as_ref()
                                        .is_some_and(|exts| exts.iter().any(|e| e == TSKB_EXT_FENCE_V1));
                                    self.router.set_fence_ext_negotiated(fence_negotiated);
                                    self.router
                                        .set_synced_blocked_app_patterns(blocked_app_patterns.unwrap_or_default());
                                    let clamped = heartbeat_interval_ms.clamp(1_000, 60_000);
                                    heartbeat_interval = Some(tokio::time::interval(
                                        Duration::from_millis(clamped),
                                    ));
                                    tracing::info!(
                                        heartbeat_interval_ms = clamped,
                                        binary_frames = use_binary,
                                        tskb_ext_fence_v1 = fence_negotiated,
                                        "connected to Tsukaima gateway"
                                    );
                                }
                                Ok(HostEnvelope::Command { request_id, payload }) => {
                                    let router = Arc::clone(&self.router);
                                    tokio::spawn(async move {
                                        router.handle_command(request_id, payload).await;
                                    });
                                }
                                Ok(HostEnvelope::Ping { .. }) => {
                                    let hb = NodeEnvelope::Heartbeat {
                                        node_id: self.config.node_id.clone(),
                                        sent_at_ms: now_ms(),
                                        targets: None,
                                    };
                                    if let Ok(json) = serde_json::to_string(&hb) {
                                        let _ = ws_sink.send(Message::Text(json.into())).await;
                                    }
                                }
                                Err(err) => {
                                    tracing::debug!(%err, "ignoring unrecognized host text frame");
                                }
                            }
                        }
                        Some(Ok(Message::Binary(bin))) => {
                            if let Err(err) = self.router.handle_binary_frame(bin) {
                                tracing::warn!(%err, "rejected inbound binary frame");
                            }
                        }
                        Some(Ok(Message::Ping(p))) => {
                            let _ = ws_sink.send(Message::Pong(p)).await;
                        }
                        Some(Ok(Message::Close(_))) | None => {
                            break Ok(());
                        }
                        Some(Ok(_)) => {}
                        Some(Err(err)) => {
                            break Err(err.into());
                        }
                    }
                }
            }
        };

        self.router.stop_all_streams();
        self.outbound_rx = Some(outbound_rx);
        result
    }

    pub async fn run_with_reconnect(
        &mut self,
        shutdown: tokio::sync::watch::Receiver<bool>,
    ) -> Result<()> {
        loop {
            if *shutdown.borrow() {
                return Ok(());
            }
            if let Err(err) = self.run_once(shutdown.clone()).await {
                tracing::warn!(err = format!("{err:#}"), "gateway session ended with error");
            }
            if *shutdown.borrow() || self.config.reconnect_delay.is_zero() {
                return Ok(());
            }
            tokio::time::sleep(self.config.reconnect_delay).await;
        }
    }
}
