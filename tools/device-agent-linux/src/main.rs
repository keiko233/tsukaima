use anyhow::{Context, Result};
use clap::Parser;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, watch};
use tracing_subscriber::EnvFilter;
use tsukaima_device_agent_linux::a11y::atspi::AtSpiAccessibilityBackend;
use tsukaima_device_agent_linux::a11y::{
    AccessibilityBackend, MockAccessibilityBackend, NoopAccessibilityBackend,
};
use tsukaima_device_agent_linux::capture::wayland_portal::WaylandPortalCapture;
use tsukaima_device_agent_linux::capture::x11_shm::X11CaptureBackend;
use tsukaima_device_agent_linux::capture::{CaptureBackend, MockCaptureBackend};
use tsukaima_device_agent_linux::config::{
    parse_blocked_app_patterns, AgentCli, AgentCommand, BackendMode,
};
use tsukaima_device_agent_linux::doctor::run_doctor;
use tsukaima_device_agent_linux::exec::shell::ShellExecutor;
use tsukaima_device_agent_linux::gateway::client::{GatewayClient, GatewayClientConfig};
use tsukaima_device_agent_linux::gateway::router::{AgentRouter, OutboundWsMessage};
use tsukaima_device_agent_linux::input::clipboard_atomic::{
    ClipboardBackend, WaylandDataControlClipboard,
};
use tsukaima_device_agent_linux::input::coords::InputCoordinateMapper;
use tsukaima_device_agent_linux::input::cursor_probe::{CursorVelocityProbe, InFlightMotionWindow};
use tsukaima_device_agent_linux::input::preempt::PreemptCoordinator;
use tsukaima_device_agent_linux::input::uinput_evdev::UinputEvdevBackend;
use tsukaima_device_agent_linux::input::wayland_eis::WaylandPortalInput;
use tsukaima_device_agent_linux::input::x11_xtest::X11XTestBackend;
use tsukaima_device_agent_linux::input::{InputBackend, MockInputBackend};
use tsukaima_device_agent_linux::storage::portal_token::PortalTokenStore;
use tsukaima_device_agent_linux::systemd::{
    install_service_in_home, uninstall_service_in_home, user_home_dir, SERVICE_UNIT_NAME,
};

type BackendTriplet = (
    Arc<dyn CaptureBackend>,
    Arc<dyn InputBackend>,
    Arc<dyn AccessibilityBackend>,
);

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

async fn init_wayland_backends(
    scale_factor: f64,
    preempt: &Arc<PreemptCoordinator>,
) -> Result<BackendTriplet> {
    let store = PortalTokenStore::with_default_path();
    match WaylandPortalCapture::connect_unified(store).await {
        Ok((cap, rd_handle)) => {
            let res = cap.resolution();
            let mapper = InputCoordinateMapper::new(res, scale_factor);
            let inp: Arc<dyn InputBackend> =
                Arc::new(WaylandPortalInput::from_unified(rd_handle, mapper));
            let acc: Arc<dyn AccessibilityBackend> =
                Arc::new(AtSpiAccessibilityBackend::connect_or_degraded(res).await);
            tracing::info!(
                capture = cap.backend_name(),
                input = inp.backend_name(),
                width = res.width,
                height = res.height,
                "initialized unified Wayland Portal backend"
            );
            Ok((Arc::new(cap), inp, acc))
        }
        Err(portal_err) => {
            tracing::warn!(%portal_err, "Wayland portal backend unavailable; attempting grim + uinput fallback");
            let cap = WaylandPortalCapture::connect_grim_fallback().with_context(|| {
                format!("Wayland portal failed ({portal_err}) and grim fallback failed")
            })?;
            let res = cap.resolution();
            let mapper = InputCoordinateMapper::new(res, scale_factor);
            let inp: Arc<dyn InputBackend> = Arc::new(
                UinputEvdevBackend::open_with_preempt(mapper, Some(Arc::clone(preempt)))
                    .context("grim fallback requires writable /dev/uinput for input injection")?,
            );
            let acc: Arc<dyn AccessibilityBackend> =
                Arc::new(AtSpiAccessibilityBackend::connect_or_degraded(res).await);
            tracing::info!(
                capture = cap.backend_name(),
                input = inp.backend_name(),
                width = res.width,
                height = res.height,
                "initialized Wayland grim + uinput fallback backend"
            );
            Ok((Arc::new(cap), inp, acc))
        }
    }
}

async fn init_x11_backends(
    scale_factor: f64,
    preempt: &Arc<PreemptCoordinator>,
) -> Result<BackendTriplet> {
    let cap = X11CaptureBackend::connect().context("failed to connect to X11 display")?;
    let res = cap.resolution();
    let mapper = InputCoordinateMapper::new(res, scale_factor);
    let inp: Arc<dyn InputBackend> = match X11XTestBackend::connect(mapper) {
        Ok(xtest) => Arc::new(xtest),
        Err(xtest_err) => {
            tracing::warn!(%xtest_err, "X11 XTest unavailable; falling back to /dev/uinput");
            Arc::new(UinputEvdevBackend::open_with_preempt(
                mapper,
                Some(Arc::clone(preempt)),
            )?)
        }
    };
    let acc: Arc<dyn AccessibilityBackend> =
        Arc::new(AtSpiAccessibilityBackend::connect_or_degraded(res).await);
    tracing::info!(
        capture = cap.backend_name(),
        input = inp.backend_name(),
        width = res.width,
        height = res.height,
        "initialized X11 desktop backend"
    );
    Ok((Arc::new(cap), inp, acc))
}

async fn init_uinput_backends(
    cli: &AgentCli,
    preempt: &Arc<PreemptCoordinator>,
) -> Result<BackendTriplet> {
    let cap: Arc<dyn CaptureBackend> = if std::env::var_os("WAYLAND_DISPLAY").is_some() {
        let store = PortalTokenStore::with_default_path();
        match WaylandPortalCapture::connect(store).await {
            Ok(c) => Arc::new(c),
            Err(err) => {
                tracing::warn!(%err, "Wayland ScreenCast portal failed; trying grim fallback");
                match WaylandPortalCapture::connect_grim_fallback() {
                    Ok(g) => Arc::new(g),
                    Err(_) => Arc::new(MockCaptureBackend::new(cli.mock_width, cli.mock_height)),
                }
            }
        }
    } else if std::env::var_os("DISPLAY").is_some() {
        match X11CaptureBackend::connect() {
            Ok(c) => Arc::new(c),
            Err(_) => Arc::new(MockCaptureBackend::new(cli.mock_width, cli.mock_height)),
        }
    } else {
        Arc::new(MockCaptureBackend::new(cli.mock_width, cli.mock_height))
    };

    let res = cap.resolution();
    let mapper = InputCoordinateMapper::new(res, cli.scale_factor);
    let inp: Arc<dyn InputBackend> = Arc::new(
        UinputEvdevBackend::open_with_preempt(mapper, Some(Arc::clone(preempt)))
            .context("failed to open /dev/uinput (check udev permissions / input group)")?,
    );
    let acc: Arc<dyn AccessibilityBackend> =
        Arc::new(AtSpiAccessibilityBackend::connect_or_degraded(res).await);
    tracing::info!(
        capture = cap.backend_name(),
        input = inp.backend_name(),
        "initialized uinput backend"
    );
    Ok((cap, inp, acc))
}

fn init_mock_backends(cli: &AgentCli) -> BackendTriplet {
    let cap = Arc::new(MockCaptureBackend::new(cli.mock_width, cli.mock_height));
    let mapper = InputCoordinateMapper::new(cap.resolution(), cli.scale_factor);
    let inp = Arc::new(MockInputBackend::new(mapper));
    let acc = Arc::new(MockAccessibilityBackend::new());
    (cap, inp, acc)
}

async fn init_auto_backends(cli: &AgentCli, preempt: &Arc<PreemptCoordinator>) -> BackendTriplet {
    let has_wayland = std::env::var("WAYLAND_DISPLAY")
        .ok()
        .is_some_and(|v| !v.is_empty());
    let has_x11 = std::env::var("DISPLAY").ok().is_some_and(|v| !v.is_empty());

    if has_wayland {
        tracing::info!("WAYLAND_DISPLAY detected; initializing Wayland backend");
        match init_wayland_backends(cli.scale_factor, preempt).await {
            Ok(triplet) => return triplet,
            Err(err) => {
                tracing::warn!(%err, "Wayland backend initialization failed");
                if has_x11 {
                    tracing::info!("falling back to X11/XWayland backend");
                    if let Ok(triplet) = init_x11_backends(cli.scale_factor, preempt).await {
                        return triplet;
                    }
                }
            }
        }
    } else if has_x11 {
        tracing::info!("DISPLAY detected; initializing X11 backend");
        match init_x11_backends(cli.scale_factor, preempt).await {
            Ok(triplet) => return triplet,
            Err(err) => {
                tracing::warn!(%err, "X11 backend initialization failed");
            }
        }
    }

    tracing::warn!(
        "no usable Wayland or X11 display session detected; falling back to mock-synthetic backend"
    );
    let (cap, inp, _) = init_mock_backends(cli);
    let acc: Arc<dyn AccessibilityBackend> = Arc::new(NoopAccessibilityBackend);
    (cap, inp, acc)
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = AgentCli::parse();

    if let Some(cmd) = cli.command {
        match cmd {
            AgentCommand::Doctor => {
                let report = run_doctor().await;
                print!("{}", report.format_checklist());
                return Ok(());
            }
            AgentCommand::InstallService(args) => {
                let home = user_home_dir()?;
                let installed = install_service_in_home(&home, &args)?;
                println!(
                    "Installed systemd user unit: {}",
                    installed.unit_path.display()
                );
                println!(
                    "Wrote secret environment file (0600): {}",
                    installed.env_file_path.display()
                );
                println!("\nEnable and start the service with:");
                println!("  systemctl --user daemon-reload");
                println!("  systemctl --user enable --now {SERVICE_UNIT_NAME}");
                return Ok(());
            }
            AgentCommand::UninstallService => {
                let home = user_home_dir()?;
                if uninstall_service_in_home(&home)? {
                    println!("Removed systemd user unit: {SERVICE_UNIT_NAME}");
                    println!("Run `systemctl --user daemon-reload` to refresh systemd.");
                } else {
                    println!("No installed systemd user unit found ({SERVICE_UNIT_NAME}).");
                }
                return Ok(());
            }
        }
    }

    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new(cli.log_level.clone())),
        )
        .init();

    let gateway_url = cli
        .gateway_url
        .clone()
        .filter(|s| !s.trim().is_empty())
        .context("missing required --gateway-url (or TSUKAIMA_GATEWAY_URL)")?;

    let preempt = PreemptCoordinator::new();
    let motion_window = InFlightMotionWindow::new();

    let (capture, input, a11y): BackendTriplet = match cli.backend {
        BackendMode::Mock => init_mock_backends(&cli),
        BackendMode::Wayland => init_wayland_backends(cli.scale_factor, &preempt).await?,
        BackendMode::X11 => init_x11_backends(cli.scale_factor, &preempt).await?,
        BackendMode::Uinput => init_uinput_backends(&cli, &preempt).await?,
        BackendMode::Auto => init_auto_backends(&cli, &preempt).await,
    };

    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    // Mount standalone async physical /dev/input/event* monitor across ALL backends
    // (including WaylandPortalInput); fall back to CursorVelocityProbe only when 0 evdev
    // streams are readable.
    if cli.backend != BackendMode::Mock {
        let monitored_evdev = preempt.spawn_evdev_monitor(Arc::clone(&input), shutdown_rx.clone());
        if monitored_evdev == 0 {
            let probe = CursorVelocityProbe::new(
                Arc::clone(&preempt),
                Arc::clone(&input),
                Arc::clone(&motion_window),
            );
            drop(probe.spawn(shutdown_rx.clone()));
        }
    }

    let (outbound_tx, outbound_rx) = mpsc::unbounded_channel::<OutboundWsMessage>();
    let shell = ShellExecutor::new(cli.allow_shell_exec);
    let clipboard: Arc<dyn ClipboardBackend> = Arc::new(WaylandDataControlClipboard::probe());
    let router = AgentRouter::with_runtime(
        cli.node_id.clone(),
        cli.target_id.clone(),
        capture,
        input,
        a11y,
        clipboard,
        preempt,
        motion_window,
        shell,
        outbound_tx,
    );
    router.add_blocked_app_patterns(&parse_blocked_app_patterns(&cli.blocked_app_patterns));

    let cfg = GatewayClientConfig {
        gateway_url,
        auth_token: cli.auth_token,
        allow_query_token_fallback: cli.allow_query_token_fallback,
        insecure_skip_tls_verify: cli.insecure_skip_tls_verify,
        node_name: cli.node_name.unwrap_or_else(|| cli.node_id.clone()),
        node_id: cli.node_id,
        hostname: detect_hostname(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        video_codecs: vec!["h264".into(), "jpeg".into()],
        reconnect_delay: Duration::from_millis(cli.reconnect_delay_ms),
    };

    let mut client = GatewayClient::new(cfg, router, outbound_rx);

    tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        tracing::info!("received SIGINT, shutting down cleanly");
        let _ = shutdown_tx.send(true);
    });

    client.run_with_reconnect(shutdown_rx).await
}
