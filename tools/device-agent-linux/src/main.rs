use anyhow::Result;
use clap::Parser;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, watch};
use tracing_subscriber::EnvFilter;
use tsukaima_device_agent_linux::a11y::{AccessibilityBackend, MockAccessibilityBackend};
use tsukaima_device_agent_linux::capture::{CaptureBackend, MockCaptureBackend};
use tsukaima_device_agent_linux::config::{AgentCli, BackendMode};
use tsukaima_device_agent_linux::exec::shell::ShellExecutor;
use tsukaima_device_agent_linux::gateway::client::{GatewayClient, GatewayClientConfig};
use tsukaima_device_agent_linux::gateway::router::{AgentRouter, OutboundWsMessage};
use tsukaima_device_agent_linux::input::coords::InputCoordinateMapper;
use tsukaima_device_agent_linux::input::{InputBackend, MockInputBackend};
use tsukaima_device_agent_linux::storage::portal_token::PortalTokenStore;

fn detect_hostname() -> Option<String> {
    std::env::var("HOSTNAME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::fs::read_to_string("/etc/hostname")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = AgentCli::parse();

    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new(cli.log_level.clone())),
        )
        .init();

    let (capture, input, a11y): (
        Arc<dyn CaptureBackend>,
        Arc<dyn InputBackend>,
        Arc<dyn AccessibilityBackend>,
    ) = match cli.backend {
        BackendMode::Mock => {
            let cap = Arc::new(MockCaptureBackend::new(cli.mock_width, cli.mock_height));
            let mapper = InputCoordinateMapper::new(cap.resolution(), cli.scale_factor);
            let inp = Arc::new(MockInputBackend::new(mapper));
            let acc = Arc::new(MockAccessibilityBackend::new());
            (cap, inp, acc)
        }
        BackendMode::Wayland => {
            let store = PortalTokenStore::with_default_path();
            let _ = tsukaima_device_agent_linux::capture::wayland_portal::WaylandPortalCapture::connect(store).await?;
            anyhow::bail!("wayland backend initialized; pipewire frame pump requires active compositor session")
        }
        BackendMode::X11 => {
            let _ = tsukaima_device_agent_linux::capture::x11_shm::X11CaptureBackend::connect()?;
            anyhow::bail!("x11 backend initialized; requires active X11 DISPLAY")
        }
        BackendMode::Uinput => {
            let cap = Arc::new(MockCaptureBackend::new(cli.mock_width, cli.mock_height));
            let mapper = InputCoordinateMapper::new(cap.resolution(), cli.scale_factor);
            let _ = tsukaima_device_agent_linux::input::uinput_evdev::UinputEvdevBackend::open(
                mapper,
            )?;
            anyhow::bail!("uinput backend initialized; requires /dev/uinput write permissions")
        }
        BackendMode::Auto => {
            tracing::info!("auto backend falling back to mock-synthetic backend (compile with --features full on a desktop session for native Wayland/X11/uinput)");
            let cap = Arc::new(MockCaptureBackend::new(cli.mock_width, cli.mock_height));
            let mapper = InputCoordinateMapper::new(cap.resolution(), cli.scale_factor);
            let inp = Arc::new(MockInputBackend::new(mapper));
            let acc = Arc::new(MockAccessibilityBackend::new());
            (cap, inp, acc)
        }
    };

    let (outbound_tx, outbound_rx) = mpsc::unbounded_channel::<OutboundWsMessage>();
    let shell = ShellExecutor::new(cli.allow_shell_exec);
    let router = AgentRouter::new(
        cli.node_id.clone(),
        cli.target_id.clone(),
        capture,
        input,
        a11y,
        shell,
        outbound_tx,
    );

    let cfg = GatewayClientConfig {
        gateway_url: cli.gateway_url,
        auth_token: cli.auth_token,
        allow_query_token_fallback: cli.allow_query_token_fallback,
        node_name: cli.node_name.unwrap_or_else(|| cli.node_id.clone()),
        node_id: cli.node_id,
        hostname: detect_hostname(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        video_codecs: vec!["h264".into(), "jpeg".into()],
        reconnect_delay: Duration::from_millis(cli.reconnect_delay_ms),
    };

    let mut client = GatewayClient::new(cfg, router, outbound_rx);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        tracing::info!("received SIGINT, shutting down cleanly");
        let _ = shutdown_tx.send(true);
    });

    client.run_with_reconnect(shutdown_rx).await
}
