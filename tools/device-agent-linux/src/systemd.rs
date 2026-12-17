//! Systemd user service installer & uninstaller (`install-service` / `uninstall-service`).

use crate::config::InstallServiceArgs;
use anyhow::{Context, Result};
use std::path::{Path, PathBuf};

pub const SERVICE_UNIT_NAME: &str = "tsukaima-device-agent.service";

#[derive(Debug, Clone)]
pub struct InstalledServicePaths {
    pub unit_path: PathBuf,
    pub env_file_path: PathBuf,
}

/// Resolves the user's home directory from `$HOME`.
pub fn user_home_dir() -> Result<PathBuf> {
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| anyhow::anyhow!("HOME environment variable is not set"))
}

/// Renders the systemd user service unit file content.
/// Secrets (`TSUKAIMA_AUTH_TOKEN`) are placed in `env_file_path` (`0600`) rather than
/// command-line arguments so they never leak in `ps` / `/proc/*/cmdline`.
pub fn render_service_unit(args: &InstallServiceArgs, env_file_path: &Path) -> String {
    let bin = args
        .binary_path
        .as_ref()
        .map(|p| p.display().to_string())
        .or_else(|| {
            std::env::current_exe()
                .ok()
                .map(|p| p.display().to_string())
        })
        .unwrap_or_else(|| "%h/.local/bin/tsukaima-device-agent".to_string());

    let mut exec_parts = vec![
        bin,
        format!("--gateway-url {}", args.gateway_url),
        format!("--node-id {}", args.node_id),
        format!("--target-id {}", args.target_id),
        format!("--backend {}", args.backend.as_cli_str()),
        format!("--scale-factor {}", args.scale_factor),
    ];
    if let Some(ref name) = args.node_name {
        exec_parts.push(format!("--node-name {name}"));
    }
    if args.allow_query_token_fallback {
        exec_parts.push("--allow-query-token-fallback".to_string());
    }
    if args.insecure_skip_tls_verify {
        exec_parts.push("--insecure-skip-tls-verify".to_string());
    }
    if args.allow_shell_exec {
        exec_parts.push("--allow-shell-exec".to_string());
    }

    let exec_start = exec_parts.join(" \\\n  ");
    let env_path = env_file_path.display();

    format!(
        "[Unit]\n\
Description=Tsukaima Native Linux Device Agent\n\
After=graphical-session.target network-online.target\n\
Wants=network-online.target\n\
\n\
[Service]\n\
Type=simple\n\
ExecStart={exec_start}\n\
EnvironmentFile=-{env_path}\n\
Restart=on-failure\n\
RestartSec=3\n\
\n\
[Install]\n\
WantedBy=graphical-session.target\n"
    )
}

/// Writes the systemd user unit and `0600` EnvironmentFile under `home_dir`.
pub fn install_service_in_home(
    home_dir: &Path,
    args: &InstallServiceArgs,
) -> Result<InstalledServicePaths> {
    let unit_dir = home_dir.join(".config").join("systemd").join("user");
    let env_dir = home_dir.join(".config").join("tsukaima-agent");
    std::fs::create_dir_all(&unit_dir)
        .with_context(|| format!("failed to create {}", unit_dir.display()))?;
    std::fs::create_dir_all(&env_dir)
        .with_context(|| format!("failed to create {}", env_dir.display()))?;

    let env_file_path = env_dir.join("env");
    let env_content = render_env_file(&env_file_path, args.auth_token.as_deref());
    std::fs::write(&env_file_path, env_content.as_bytes())
        .with_context(|| format!("failed to write {}", env_file_path.display()))?;
    set_mode_0600(&env_file_path);

    let unit_path = unit_dir.join(SERVICE_UNIT_NAME);
    let unit_content = render_service_unit(args, &env_file_path);
    std::fs::write(&unit_path, unit_content.as_bytes())
        .with_context(|| format!("failed to write {}", unit_path.display()))?;
    set_mode_0600(&unit_path);

    Ok(InstalledServicePaths {
        unit_path,
        env_file_path,
    })
}

/// Keeps an existing token when `install-service` runs without `--auth-token`, so upgrades and
/// unit rewrites do not erase credentials. An explicit token always replaces the file.
fn render_env_file(path: &Path, explicit_token: Option<&str>) -> String {
    let header = "# Tsukaima device-agent environment secrets (mode 0600)\n";
    if let Some(token) = explicit_token.filter(|value| !value.trim().is_empty()) {
        return format!("{header}TSUKAIMA_AUTH_TOKEN={token}\n");
    }
    if let Ok(existing) = std::fs::read_to_string(path) {
        if existing
            .lines()
            .any(|line| line.trim_start().starts_with("TSUKAIMA_AUTH_TOKEN="))
        {
            return existing;
        }
    }
    header.to_string()
}

/// Removes the systemd user unit file under `home_dir`. Returns `true` if a file was removed.
pub fn uninstall_service_in_home(home_dir: &Path) -> Result<bool> {
    let unit_path = home_dir
        .join(".config")
        .join("systemd")
        .join("user")
        .join(SERVICE_UNIT_NAME);
    if unit_path.exists() {
        std::fs::remove_file(&unit_path)
            .with_context(|| format!("failed to remove {}", unit_path.display()))?;
        Ok(true)
    } else {
        Ok(false)
    }
}

fn set_mode_0600(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    let _ = path;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::BackendMode;

    #[test]
    fn install_and_uninstall_systemd_unit_with_0600_permissions() {
        let tmp_home = std::env::temp_dir().join(format!(
            "tsukaima-systemd-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp_home);
        std::fs::create_dir_all(&tmp_home).unwrap();

        let args = InstallServiceArgs {
            gateway_url: "wss://gateway.example.com/api/device-control/ws".into(),
            auth_token: Some("super-secret-token-123".into()),
            allow_query_token_fallback: false,
            insecure_skip_tls_verify: true,
            node_id: "linux-workstation".into(),
            node_name: Some("My Workstation".into()),
            target_id: "linux:display:0".into(),
            backend: BackendMode::Auto,
            allow_shell_exec: true,
            scale_factor: 1.25,
            binary_path: Some(PathBuf::from("/usr/local/bin/tsukaima-device-agent")),
        };

        let paths = install_service_in_home(&tmp_home, &args).unwrap();
        assert!(paths.unit_path.exists());
        assert!(paths.env_file_path.exists());

        let unit_text = std::fs::read_to_string(&paths.unit_path).unwrap();
        assert!(unit_text.contains("ExecStart=/usr/local/bin/tsukaima-device-agent"));
        assert!(unit_text.contains("--gateway-url wss://gateway.example.com/api/device-control/ws"));
        assert!(unit_text.contains("--node-id linux-workstation"));
        assert!(unit_text.contains("--allow-shell-exec"));
        assert!(unit_text.contains("--insecure-skip-tls-verify"));
        assert!(unit_text.contains("EnvironmentFile=-"));
        // Token must live in EnvironmentFile, not ExecStart CLI args
        assert!(!unit_text.contains("super-secret-token-123"));

        let env_text = std::fs::read_to_string(&paths.env_file_path).unwrap();
        assert!(env_text.contains("TSUKAIMA_AUTH_TOKEN=super-secret-token-123"));

        let rewrite_args = InstallServiceArgs {
            auth_token: None,
            node_id: "linux-agent-workstation".into(),
            target_id: "linux:agent:workstation".into(),
            ..args.clone()
        };
        let rewritten = install_service_in_home(&tmp_home, &rewrite_args).unwrap();
        let rewritten_unit = std::fs::read_to_string(&rewritten.unit_path).unwrap();
        assert!(rewritten_unit.contains("--target-id linux:agent:workstation"));
        let rewritten_env = std::fs::read_to_string(&rewritten.env_file_path).unwrap();
        assert!(rewritten_env.contains("TSUKAIMA_AUTH_TOKEN=super-secret-token-123"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let env_mode = std::fs::metadata(&paths.env_file_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            let unit_mode = std::fs::metadata(&paths.unit_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(env_mode, 0o600);
            assert_eq!(unit_mode, 0o600);
        }

        assert!(uninstall_service_in_home(&tmp_home).unwrap());
        assert!(!paths.unit_path.exists());
        assert!(!uninstall_service_in_home(&tmp_home).unwrap());

        let _ = std::fs::remove_dir_all(&tmp_home);
    }
}
