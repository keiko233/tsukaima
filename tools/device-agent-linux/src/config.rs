//! CLI flags and environment configuration for `tsukaima-device-agent`.

use clap::{Parser, ValueEnum};

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum BackendMode {
    Auto,
    Mock,
    Wayland,
    X11,
    Uinput,
}

#[derive(Debug, Clone, Parser)]
#[command(
    name = "tsukaima-device-agent",
    version,
    about = "Native Linux device-control agent for Tsukaima (TSKB v1 binary streaming + low-latency input)"
)]
pub struct AgentCli {
    /// Tsukaima gateway WebSocket URL (e.g. ws://127.0.0.1:4310/api/device-control/ws)
    #[arg(long, env = "TSUKAIMA_GATEWAY_URL")]
    pub gateway_url: String,

    /// Machine bearer token for authenticating with the Tsukaima gateway
    #[arg(long, env = "TSUKAIMA_AUTH_TOKEN")]
    pub auth_token: Option<String>,

    /// Append ?access_token=... when a reverse proxy strips Authorization headers
    #[arg(long, env = "TSUKAIMA_ALLOW_QUERY_TOKEN_FALLBACK", default_value_t = false)]
    pub allow_query_token_fallback: bool,

    /// Stable node identifier
    #[arg(long, env = "TSUKAIMA_NODE_ID", default_value = "linux-desktop")]
    pub node_id: String,

    /// Human-readable node display name
    #[arg(long, env = "TSUKAIMA_NODE_NAME")]
    pub node_name: Option<String>,

    /// Target ID exposed to the gateway
    #[arg(long, env = "TSUKAIMA_TARGET_ID", default_value = "linux:display:0")]
    pub target_id: String,

    /// Capture & input backend mode
    #[arg(long, value_enum, env = "TSUKAIMA_BACKEND", default_value_t = BackendMode::Auto)]
    pub backend: BackendMode,

    /// Enable shell command execution (`exec` host command)
    #[arg(long, env = "TSUKAIMA_ALLOW_SHELL_EXEC", default_value_t = false)]
    pub allow_shell_exec: bool,

    /// Display fractional scale factor (e.g. 1.0, 1.25, 1.5, 2.0)
    #[arg(long, env = "TSUKAIMA_SCALE_FACTOR", default_value_t = 1.0)]
    pub scale_factor: f64,

    /// Mock display width when using `--backend mock`
    #[arg(long, default_value_t = 1280)]
    pub mock_width: u32,

    /// Mock display height when using `--backend mock`
    #[arg(long, default_value_t = 720)]
    pub mock_height: u32,

    /// Reconnect delay in milliseconds (0 disables auto-reconnect)
    #[arg(long, env = "TSUKAIMA_RECONNECT_DELAY_MS", default_value_t = 3_000)]
    pub reconnect_delay_ms: u64,

    /// Log filter directive (e.g. info, debug, tsukaima_device_agent_linux=trace)
    #[arg(long, env = "TSUKAIMA_LOG_LEVEL", default_value = "info")]
    pub log_level: String,
}
