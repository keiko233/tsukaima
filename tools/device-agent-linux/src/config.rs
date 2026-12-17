//! CLI flags, subcommands, and environment configuration for `tsukaima-device-agent`.

use clap::{Args, Parser, Subcommand, ValueEnum};
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum BackendMode {
    Auto,
    Mock,
    Wayland,
    X11,
    Uinput,
}

impl BackendMode {
    pub fn as_cli_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Mock => "mock",
            Self::Wayland => "wayland",
            Self::X11 => "x11",
            Self::Uinput => "uinput",
        }
    }
}

/// Parses comma/newline-separated `blockedAppPatterns` into normalized lowercase tokens.
pub fn parse_blocked_app_patterns(raw: &str) -> Vec<String> {
    raw.split([',', '\n'])
        .map(|item| item.trim().to_ascii_lowercase())
        .filter(|item| !item.is_empty())
        .collect()
}

#[derive(Debug, Clone, Subcommand)]
pub enum AgentCommand {
    /// Inspect display server, Portal D-Bus, GStreamer/grim, FFmpeg encoders, /dev/uinput, and AT-SPI2
    Doctor,
    /// Install a systemd user service (`~/.config/systemd/user/tsukaima-device-agent.service`)
    InstallService(InstallServiceArgs),
    /// Remove the installed systemd user service unit
    UninstallService,
}

#[derive(Debug, Clone, Args)]
pub struct InstallServiceArgs {
    /// Tsukaima gateway WebSocket URL (e.g. wss://gateway.example.com/api/device-control/ws)
    #[arg(long, env = "TSUKAIMA_GATEWAY_URL")]
    pub gateway_url: String,

    /// Machine bearer token stored in `~/.config/tsukaima-agent/env` (`0600` permissions)
    #[arg(long, env = "TSUKAIMA_AUTH_TOKEN")]
    pub auth_token: Option<String>,

    /// Append ?access_token=... when a reverse proxy strips Authorization headers
    #[arg(long, default_value_t = false)]
    pub allow_query_token_fallback: bool,

    /// Skip TLS certificate verification for wss:// gateways (self-signed certificates)
    #[arg(long, default_value_t = false)]
    pub insecure_skip_tls_verify: bool,

    /// Stable node identifier
    #[arg(long, default_value = "linux-desktop")]
    pub node_id: String,

    /// Human-readable node display name
    #[arg(long)]
    pub node_name: Option<String>,

    /// Target ID exposed to the gateway
    #[arg(long, default_value = "linux:display:0")]
    pub target_id: String,

    /// Capture & input backend mode
    #[arg(long, value_enum, default_value_t = BackendMode::Auto)]
    pub backend: BackendMode,

    /// Enable shell command execution (`exec` host command)
    #[arg(long, default_value_t = false)]
    pub allow_shell_exec: bool,

    /// Display fractional scale factor (e.g. 1.0, 1.25, 1.5, 2.0)
    #[arg(long, default_value_t = 1.0)]
    pub scale_factor: f64,

    /// Override path to the `tsukaima-device-agent` executable in `ExecStart`
    #[arg(long)]
    pub binary_path: Option<PathBuf>,
}

#[derive(Debug, Clone, Parser)]
#[command(
    name = "tsukaima-device-agent",
    version,
    about = "Native Linux device-control agent for Tsukaima (TSKB v1 binary streaming + low-latency input)"
)]
pub struct AgentCli {
    #[command(subcommand)]
    pub command: Option<AgentCommand>,

    /// Tsukaima gateway WebSocket URL (e.g. ws://127.0.0.1:4310/api/device-control/ws)
    #[arg(long, env = "TSUKAIMA_GATEWAY_URL")]
    pub gateway_url: Option<String>,

    /// Machine bearer token for authenticating with the Tsukaima gateway
    #[arg(long, env = "TSUKAIMA_AUTH_TOKEN")]
    pub auth_token: Option<String>,

    /// Append ?access_token=... when a reverse proxy strips Authorization headers
    #[arg(long, env = "TSUKAIMA_ALLOW_QUERY_TOKEN_FALLBACK", default_value_t = false)]
    pub allow_query_token_fallback: bool,

    /// Skip TLS certificate verification for wss:// gateways (self-signed certificates)
    #[arg(long, env = "TSUKAIMA_INSECURE_SKIP_TLS_VERIFY", default_value_t = false)]
    pub insecure_skip_tls_verify: bool,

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

    /// Extra comma-separated app/title substrings redacted and blocked at Layer 0
    #[arg(long, env = "TSUKAIMA_BLOCKED_APP_PATTERNS", default_value = "")]
    pub blocked_app_patterns: String,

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_top_level_and_subcommands() {
        let top = AgentCli::try_parse_from([
            "tsukaima-device-agent",
            "--gateway-url",
            "ws://127.0.0.1:4310/ws",
            "--backend",
            "mock",
        ])
        .unwrap();
        assert!(top.command.is_none());
        assert_eq!(top.gateway_url.as_deref(), Some("ws://127.0.0.1:4310/ws"));
        assert_eq!(top.backend, BackendMode::Mock);
        assert!(top.blocked_app_patterns.is_empty());

        let doc = AgentCli::try_parse_from(["tsukaima-device-agent", "doctor"]).unwrap();
        assert!(matches!(doc.command, Some(AgentCommand::Doctor)));

        let inst = AgentCli::try_parse_from([
            "tsukaima-device-agent",
            "install-service",
            "--gateway-url",
            "wss://gw.example.com/ws",
            "--auth-token",
            "secret-tok",
            "--node-id",
            "workstation-1",
        ])
        .unwrap();
        match inst.command {
            Some(AgentCommand::InstallService(args)) => {
                assert_eq!(args.gateway_url, "wss://gw.example.com/ws");
                assert_eq!(args.auth_token.as_deref(), Some("secret-tok"));
                assert_eq!(args.node_id, "workstation-1");
            }
            other => panic!("expected InstallService, got {other:?}"),
        }

        let uninst =
            AgentCli::try_parse_from(["tsukaima-device-agent", "uninstall-service"]).unwrap();
        assert!(matches!(uninst.command, Some(AgentCommand::UninstallService)));
    }

    #[test]
    fn parses_blocked_app_patterns_from_commas_and_newlines() {
        assert_eq!(
            parse_blocked_app_patterns(" AcmeVault, acme-vault\n ,"),
            vec!["acmevault".to_string(), "acme-vault".to_string()]
        );
        assert!(parse_blocked_app_patterns(" , \n ").is_empty());
    }
}
