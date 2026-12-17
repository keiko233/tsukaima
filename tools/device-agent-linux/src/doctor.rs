//! System diagnostics (`tsukaima-device-agent doctor`) inspecting display server,
//! XDG Desktop Portal D-Bus, GStreamer/pipewiresrc/grim, FFmpeg encoders,
//! `/dev/uinput` permissions, and AT-SPI2 bus availability.

use std::fs::OpenOptions;
use std::path::Path;
use std::process::{Command, Stdio};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckStatus {
    Ok,
    Warn,
    Missing,
}

impl CheckStatus {
    pub fn badge(self) -> &'static str {
        match self {
            Self::Ok => "[OK]     ",
            Self::Warn => "[WARN]   ",
            Self::Missing => "[MISSING]",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DoctorCheck {
    pub name: String,
    pub status: CheckStatus,
    pub detail: String,
    pub hint: Option<String>,
}

#[derive(Debug, Clone)]
pub struct DoctorReport {
    pub checks: Vec<DoctorCheck>,
}

impl DoctorReport {
    pub fn format_checklist(&self) -> String {
        let mut out = String::new();
        out.push_str("Tsukaima Linux Device Agent — Environment Doctor\n");
        out.push_str("================================================\n");
        for check in &self.checks {
            out.push_str(&format!(
                "{} {:<24} {}\n",
                check.status.badge(),
                check.name,
                check.detail
            ));
            if let Some(ref hint) = check.hint {
                out.push_str(&format!("          hint: {hint}\n"));
            }
        }
        out
    }
}

/// Runs all Linux desktop environment checks and returns a structured report.
pub async fn run_doctor() -> DoctorReport {
    let mut checks = Vec::new();
    checks.push(check_display_env());
    checks.push(check_xdg_portal_dbus().await);
    checks.push(check_gstreamer_and_grim());
    checks.push(check_ffmpeg_encoders().await);
    checks.push(check_uinput_permissions());
    checks.push(check_atspi_bus().await);
    DoctorReport { checks }
}

fn check_display_env() -> DoctorCheck {
    let wayland = std::env::var("WAYLAND_DISPLAY")
        .ok()
        .filter(|s| !s.is_empty());
    let x11 = std::env::var("DISPLAY").ok().filter(|s| !s.is_empty());
    let desktop = std::env::var("XDG_CURRENT_DESKTOP")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown".into());
    let hypr = std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE").is_some();
    let sway = std::env::var_os("SWAYSOCK").is_some();

    match (wayland, x11) {
        (Some(w), Some(x)) => DoctorCheck {
            name: "Display Session".into(),
            status: CheckStatus::Ok,
            detail: format!(
                "Wayland ({w}) + XWayland ({x}), desktop={desktop}, hyprland={hypr}, sway={sway}"
            ),
            hint: None,
        },
        (Some(w), None) => DoctorCheck {
            name: "Display Session".into(),
            status: CheckStatus::Ok,
            detail: format!("Wayland ({w}), desktop={desktop}, hyprland={hypr}, sway={sway}"),
            hint: None,
        },
        (None, Some(x)) => DoctorCheck {
            name: "Display Session".into(),
            status: CheckStatus::Ok,
            detail: format!("X11 ({x}), desktop={desktop}"),
            hint: None,
        },
        (None, None) => DoctorCheck {
            name: "Display Session".into(),
            status: CheckStatus::Warn,
            detail: "Neither WAYLAND_DISPLAY nor DISPLAY is set (headless/TTY)".into(),
            hint: Some(
                "Run inside a graphical session or use `--backend mock` for headless testing."
                    .into(),
            ),
        },
    }
}

async fn check_xdg_portal_dbus() -> DoctorCheck {
    #[cfg(feature = "atspi")]
    {
        match zbus::Connection::session().await {
            Ok(conn) => {
                let proxy = zbus::Proxy::new(
                    &conn,
                    "org.freedesktop.DBus",
                    "/org/freedesktop/DBus",
                    "org.freedesktop.DBus",
                )
                .await;
                let has_portal = match proxy {
                    Ok(p) => p
                        .call::<_, _, bool>("NameHasOwner", &("org.freedesktop.portal.Desktop",))
                        .await
                        .unwrap_or(false),
                    Err(_) => false,
                };
                if has_portal {
                    DoctorCheck {
                        name: "XDG Desktop Portal".into(),
                        status: CheckStatus::Ok,
                        detail: "org.freedesktop.portal.Desktop is active on session D-Bus".into(),
                        hint: None,
                    }
                } else {
                    DoctorCheck {
                        name: "XDG Desktop Portal".into(),
                        status: CheckStatus::Warn,
                        detail: "Session D-Bus reachable, but org.freedesktop.portal.Desktop is not running".into(),
                        hint: Some(
                            "Install xdg-desktop-portal (+ compositor backend such as xdg-desktop-portal-kde / gnome / hyprland / wlr)."
                                .into(),
                        ),
                    }
                }
            }
            Err(err) => DoctorCheck {
                name: "XDG Desktop Portal".into(),
                status: CheckStatus::Missing,
                detail: format!("Session D-Bus unavailable: {err}"),
                hint: Some(
                    "Ensure DBUS_SESSION_BUS_ADDRESS is set in your desktop session.".into(),
                ),
            },
        }
    }
    #[cfg(not(feature = "atspi"))]
    {
        DoctorCheck {
            name: "XDG Desktop Portal".into(),
            status: CheckStatus::Warn,
            detail: "zbus feature not compiled in; skipping live D-Bus probe".into(),
            hint: None,
        }
    }
}

fn check_gstreamer_and_grim() -> DoctorCheck {
    let has_gst_launch = Command::new("gst-launch-1.0")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    let has_pw_src = Command::new("gst-inspect-1.0")
        .arg("pipewiresrc")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    let has_grim = Command::new("grim")
        .arg("-h")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok();

    if has_gst_launch && has_pw_src {
        DoctorCheck {
            name: "Wayland Capture Pump".into(),
            status: CheckStatus::Ok,
            detail: format!("gst-launch-1.0 + pipewiresrc ready (grim fallback={has_grim})"),
            hint: None,
        }
    } else if has_grim {
        DoctorCheck {
            name: "Wayland Capture Pump".into(),
            status: CheckStatus::Warn,
            detail: format!(
                "grim available for wlroots fallback, but GStreamer pipewiresrc missing (gst-launch-1.0={has_gst_launch}, pipewiresrc={has_pw_src})"
            ),
            hint: Some(
                "Install gst-launch-1.0 and gst-plugin-pipewire (Arch) or gstreamer1.0-tools + gstreamer1.0-pipewire (Debian/Ubuntu) for zero-C-dep PipeWire streaming."
                    .into(),
            ),
        }
    } else {
        DoctorCheck {
            name: "Wayland Capture Pump".into(),
            status: CheckStatus::Missing,
            detail: "Neither gst-launch-1.0 (pipewiresrc) nor grim found in PATH".into(),
            hint: Some(
                "Install gst-plugin-pipewire (Arch) or gstreamer1.0-tools + gstreamer1.0-pipewire (Debian/Ubuntu), or grim on Sway/Hyprland."
                    .into(),
            ),
        }
    }
}

async fn check_ffmpeg_encoders() -> DoctorCheck {
    let output = Command::new("ffmpeg")
        .args(["-hide_banner", "-encoders"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output();

    match output {
        Ok(out) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout);
            let mut found = Vec::new();
            for enc in [
                "h264_vaapi",
                "h264_nvenc",
                "libx264",
                "hevc_vaapi",
                "hevc_nvenc",
                "libx265",
            ] {
                if text.contains(enc) {
                    found.push(enc);
                }
            }
            let selected = crate::capture::encoder::describe_selected_encoder(
                crate::protocol::binary::VideoCodecId::H264,
            )
            .await;
            if found.is_empty() {
                DoctorCheck {
                    name: "FFmpeg Video Encoders".into(),
                    status: CheckStatus::Warn,
                    detail:
                        "ffmpeg installed, but no H.264/HEVC encoder found (JPEG fallback only)"
                            .into(),
                    hint: Some("Install ffmpeg with libx264, VA-API, or NVENC support.".into()),
                }
            } else {
                DoctorCheck {
                    name: "FFmpeg Video Encoders".into(),
                    status: if matches!(&selected, Ok(d) if d.starts_with("lib")) {
                        CheckStatus::Warn
                    } else {
                        CheckStatus::Ok
                    },
                    detail: match &selected {
                        Ok(selected) => format!("H.264 uses {selected}; available: {}", found.join(", ")),
                        Err(err) => format!("no usable H.264 encoder ({err}); listed: {}", found.join(", ")),
                    },
                    hint: matches!(&selected, Ok(d) if d.starts_with("lib")).then(|| {
                        "No usable GPU encoder was found, so video is encoded on the CPU. Install the VA-API driver (AMD: mesa, Intel: intel-media-driver) or NVIDIA drivers with NVENC, or set TSUKAIMA_DEVICE_AGENT_ENCODER=vaapi|nvenc|software.".into()
                    }),
                }
            }
        }
        _ => DoctorCheck {
            name: "FFmpeg Video Encoders".into(),
            status: CheckStatus::Warn,
            detail: "ffmpeg not found in PATH (will fall back to JPEG preview stream)".into(),
            hint: Some("Install ffmpeg for low-latency H.264/HEVC WebCodecs streaming.".into()),
        },
    }
}

fn check_uinput_permissions() -> DoctorCheck {
    let path = Path::new("/dev/uinput");
    if !path.exists() {
        return DoctorCheck {
            name: "/dev/uinput Input".into(),
            status: CheckStatus::Missing,
            detail: "/dev/uinput device node does not exist".into(),
            hint: Some("Load the uinput kernel module: `sudo modprobe uinput`.".into()),
        };
    }
    match OpenOptions::new().write(true).open(path) {
        Ok(_) => DoctorCheck {
            name: "/dev/uinput Input".into(),
            status: CheckStatus::Ok,
            detail: "/dev/uinput is writable by current user".into(),
            hint: None,
        },
        Err(err) => DoctorCheck {
            name: "/dev/uinput Input".into(),
            status: CheckStatus::Warn,
            detail: format!("/dev/uinput exists but is not writable: {err}"),
            hint: Some(
                "Add user to the `input` group and add udev rule: KERNEL==\"uinput\", GROUP=\"input\", MODE=\"0660\""
                    .into(),
            ),
        },
    }
}

async fn check_atspi_bus() -> DoctorCheck {
    #[cfg(feature = "atspi")]
    {
        match crate::a11y::atspi::connect_atspi_bus().await {
            Ok(_) => DoctorCheck {
                name: "AT-SPI2 Accessibility".into(),
                status: CheckStatus::Ok,
                detail: "AT-SPI2 accessibility bus is reachable".into(),
                hint: None,
            },
            Err(err) => DoctorCheck {
                name: "AT-SPI2 Accessibility".into(),
                status: CheckStatus::Warn,
                detail: format!("AT-SPI2 bus unavailable ({err})"),
                hint: Some(
                    "Enable desktop accessibility (`gsettings set org.gnome.desktop.interface toolkit-accessibility true` or `GTK_MODULES=gail:atk-bridge`)."
                        .into(),
                ),
            },
        }
    }
    #[cfg(not(feature = "atspi"))]
    {
        DoctorCheck {
            name: "AT-SPI2 Accessibility".into(),
            status: CheckStatus::Warn,
            detail: "atspi feature not compiled in".into(),
            hint: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn doctor_produces_all_six_diagnostic_checks() {
        let report = run_doctor().await;
        assert_eq!(report.checks.len(), 6);
        let formatted = report.format_checklist();
        assert!(formatted.contains("Display Session"));
        assert!(formatted.contains("XDG Desktop Portal"));
        assert!(formatted.contains("Wayland Capture Pump"));
        assert!(formatted.contains("FFmpeg Video Encoders"));
        assert!(formatted.contains("/dev/uinput Input"));
        assert!(formatted.contains("AT-SPI2 Accessibility"));
    }
}
