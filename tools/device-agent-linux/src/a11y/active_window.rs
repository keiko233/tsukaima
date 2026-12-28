//! Real compositor IPC active-window detection for Hyprland, Sway, and X11.

use crate::protocol::control::ActiveApp;
use std::process::Command;

/// Detects the currently focused application window across Hyprland, Sway, and X11.
pub fn detect_active_app() -> Option<ActiveApp> {
    if std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE").is_some() {
        if let Some(app) = query_hyprland_active_window() {
            return Some(app);
        }
    }
    if std::env::var_os("SWAYSOCK").is_some() {
        if let Some(app) = query_sway_active_window() {
            return Some(app);
        }
    }
    #[cfg(feature = "x11")]
    if std::env::var_os("DISPLAY").is_some() {
        if let Ok((conn, screen_num)) = x11rb::connect(None) {
            let root = x11rb::connection::Connection::setup(&conn).roots[screen_num].root;
            if let Some(app) = query_x11_active_app(&conn, root) {
                return Some(app);
            }
        }
    }
    None
}

/// Queries `hyprctl activewindow -j` on Hyprland sessions.
pub fn query_hyprland_active_window() -> Option<ActiveApp> {
    let output = Command::new("hyprctl")
        .args(["activewindow", "-j"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_hyprland_active_window(&String::from_utf8_lossy(&output.stdout))
}

/// Parses JSON output from `hyprctl activewindow -j`.
pub fn parse_hyprland_active_window(raw: &str) -> Option<ActiveApp> {
    let val: serde_json::Value = serde_json::from_str(raw).ok()?;
    let obj = val.as_object()?;
    if obj.is_empty() {
        return None;
    }
    let class = obj
        .get("class")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let title = obj
        .get("title")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let pid = obj
        .get("pid")
        .and_then(|v| v.as_u64())
        .filter(|&p| p > 0)
        .map(|p| p as u32);
    let window_id = obj
        .get("address")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    if class.is_none() && title.is_none() && window_id.is_none() {
        return None;
    }

    Some(ActiveApp {
        app_id: class.clone(),
        package_name: class,
        pid,
        title,
        window_id,
    })
}

/// Queries `swaymsg -t get_tree` on Sway / i3 sessions.
pub fn query_sway_active_window() -> Option<ActiveApp> {
    let output = Command::new("swaymsg")
        .args(["-t", "get_tree"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_sway_tree_focused(&String::from_utf8_lossy(&output.stdout))
}

/// Recursively finds the focused window node inside `swaymsg -t get_tree` JSON.
pub fn parse_sway_tree_focused(raw: &str) -> Option<ActiveApp> {
    let val: serde_json::Value = serde_json::from_str(raw).ok()?;
    find_focused_sway_node(&val)
}

fn find_focused_sway_node(node: &serde_json::Value) -> Option<ActiveApp> {
    if node.get("focused").and_then(|v| v.as_bool()) == Some(true) {
        let app_id = node
            .get("app_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .or_else(|| {
                node.get("window_properties")
                    .and_then(|wp| wp.get("class"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
            });
        let title = node
            .get("name")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let pid = node
            .get("pid")
            .and_then(|v| v.as_u64())
            .filter(|&p| p > 0)
            .map(|p| p as u32);
        let window_id = node
            .get("id")
            .and_then(|v| v.as_i64())
            .map(|id| id.to_string());

        if app_id.is_some() || title.is_some() {
            return Some(ActiveApp {
                app_id: app_id.clone(),
                package_name: app_id,
                pid,
                title,
                window_id,
            });
        }
    }

    for key in ["nodes", "floating_nodes"] {
        if let Some(children) = node.get(key).and_then(|v| v.as_array()) {
            for child in children {
                if let Some(found) = find_focused_sway_node(child) {
                    return Some(found);
                }
            }
        }
    }
    None
}

pub(crate) const MAX_ACTIVE_APP_ID_CHARS: usize = 256;
pub(crate) const MAX_ACTIVE_APP_TITLE_CHARS: usize = 512;

/// Trims and UTF-8-safely truncates an active-window string to `max_chars`, returning `None`
/// when the trimmed input is empty (matching `deviceActiveAppSchema` contract limits).
pub(crate) fn normalize_active_app_field(raw: Option<String>, max_chars: usize) -> Option<String> {
    let trimmed = raw.as_deref()?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let truncated: String = trimmed.chars().take(max_chars).collect();
    Some(truncated)
}

/// Builds an [`ActiveApp`] from raw X11 window properties, returning `None` for zero IDs
/// and empty placeholder windows (such as Xwayland dummy focus windows on Wayland sessions).
pub fn build_x11_active_app(
    win: u32,
    title: Option<String>,
    wm_class: Option<String>,
    pid: Option<u32>,
) -> Option<ActiveApp> {
    if win == 0 {
        return None;
    }
    let title = normalize_active_app_field(title, MAX_ACTIVE_APP_TITLE_CHARS);
    let wm_class = normalize_active_app_field(wm_class, MAX_ACTIVE_APP_ID_CHARS);
    if title.is_none() && wm_class.is_none() {
        return None;
    }
    let pid = pid.filter(|&p| p > 0);
    Some(ActiveApp {
        app_id: wm_class.clone(),
        package_name: wm_class,
        pid,
        title,
        window_id: Some(format!("0x{win:x}")),
    })
}

/// Queries `_NET_ACTIVE_WINDOW`, `_NET_WM_NAME` (with `WM_NAME` fallback), `WM_CLASS`,
/// and `_NET_WM_PID` on an active X11 connection.
#[cfg(feature = "x11")]
pub fn query_x11_active_app(
    conn: &x11rb::rust_connection::RustConnection,
    root: u32,
) -> Option<ActiveApp> {
    use x11rb::protocol::xproto::{AtomEnum, ConnectionExt};

    let net_active = conn
        .intern_atom(false, b"_NET_ACTIVE_WINDOW")
        .ok()?
        .reply()
        .ok()?
        .atom;
    let prop = conn
        .get_property(false, root, net_active, AtomEnum::WINDOW, 0, 1)
        .ok()?
        .reply()
        .ok()?;
    let win = prop.value32()?.next()?;
    if win == 0 {
        return None;
    }

    let net_wm_name = conn
        .intern_atom(false, b"_NET_WM_NAME")
        .ok()
        .and_then(|c| c.reply().ok())
        .map(|r| r.atom);
    let utf8 = conn
        .intern_atom(false, b"UTF8_STRING")
        .ok()
        .and_then(|c| c.reply().ok())
        .map(|r| r.atom);

    let title = net_wm_name
        .zip(utf8)
        .and_then(|(name_atom, utf8_atom)| {
            conn.get_property(false, win, name_atom, utf8_atom, 0, 1024)
                .ok()
                .and_then(|c| c.reply().ok())
                .and_then(|r| String::from_utf8(r.value).ok())
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            conn.get_property(false, win, AtomEnum::WM_NAME, AtomEnum::STRING, 0, 1024)
                .ok()
                .and_then(|c| c.reply().ok())
                .map(|r| String::from_utf8_lossy(&r.value).trim_end_matches('\0').to_string())
                .filter(|s| !s.is_empty())
        });

    // WM_CLASS contains two NUL-terminated strings: instance\0class\0
    let wm_class = conn
        .get_property(false, win, AtomEnum::WM_CLASS, AtomEnum::STRING, 0, 512)
        .ok()
        .and_then(|c| c.reply().ok())
        .and_then(|r| {
            let parts: Vec<String> = r
                .value
                .split(|&b| b == 0)
                .filter(|s| !s.is_empty())
                .map(|s| String::from_utf8_lossy(s).to_string())
                .collect();
            parts.get(1).cloned().or_else(|| parts.first().cloned())
        });

    let pid = conn
        .intern_atom(false, b"_NET_WM_PID")
        .ok()
        .and_then(|c| c.reply().ok())
        .and_then(|atom_reply| {
            conn.get_property(false, win, atom_reply.atom, AtomEnum::CARDINAL, 0, 1)
                .ok()
                .and_then(|c| c.reply().ok())
                .and_then(|r| r.value32()?.next())
        })
        .filter(|&p| p > 0);

    build_x11_active_app(win, title, wm_class, pid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hyprland_active_window_json() {
        let json = r#"{
            "address": "0x55a1b2c3d4",
            "class": "firefox",
            "title": "Tsukaima Console — Mozilla Firefox",
            "pid": 4242
        }"#;
        let app = parse_hyprland_active_window(json).expect("should parse hyprland json");
        assert_eq!(app.app_id.as_deref(), Some("firefox"));
        assert_eq!(app.title.as_deref(), Some("Tsukaima Console — Mozilla Firefox"));
        assert_eq!(app.pid, Some(4242));
        assert_eq!(app.window_id.as_deref(), Some("0x55a1b2c3d4"));
    }

    #[test]
    fn parses_sway_tree_focused_window() {
        let json = r#"{
            "id": 1,
            "name": "root",
            "focused": false,
            "nodes": [
                {
                    "id": 10,
                    "name": "DP-1",
                    "focused": false,
                    "nodes": [
                        {
                            "id": 99,
                            "name": "Alacritty",
                            "app_id": "Alacritty",
                            "pid": 7711,
                            "focused": true,
                            "nodes": []
                        }
                    ]
                }
            ]
        }"#;
        let app = parse_sway_tree_focused(json).expect("should find focused sway node");
        assert_eq!(app.app_id.as_deref(), Some("Alacritty"));
        assert_eq!(app.title.as_deref(), Some("Alacritty"));
        assert_eq!(app.pid, Some(7711));
        assert_eq!(app.window_id.as_deref(), Some("99"));
    }

    #[test]
    fn build_x11_active_app_filters_empty_xwayland_placeholder_windows() {
        assert_eq!(build_x11_active_app(0x200000, None, None, None), None);
        assert_eq!(build_x11_active_app(0x200000, None, None, Some(1234)), None);
        assert_eq!(
            build_x11_active_app(0x200000, Some(String::new()), Some(String::new()), None),
            None
        );
        assert_eq!(
            build_x11_active_app(0x200000, Some("   \t ".into()), Some(" \n ".into()), Some(12)),
            None
        );
        assert_eq!(
            build_x11_active_app(0, Some("Title".into()), Some("Class".into()), Some(42)),
            None
        );
    }

    #[test]
    fn build_x11_active_app_trims_and_truncates_long_fields() {
        let long_class = format!("  {}  ", "c".repeat(300));
        let long_title = format!("  {}  ", "标".repeat(600));
        let app = build_x11_active_app(0x999, Some(long_title), Some(long_class), Some(5))
            .expect("should clamp long X11 metadata");
        assert_eq!(
            app.app_id.as_deref().map(|s| s.chars().count()),
            Some(MAX_ACTIVE_APP_ID_CHARS)
        );
        assert_eq!(
            app.title.as_deref().map(|s| s.chars().count()),
            Some(MAX_ACTIVE_APP_TITLE_CHARS)
        );
    }

    #[test]
    fn build_x11_active_app_constructs_valid_windows() {
        let full = build_x11_active_app(
            0x2a00042,
            Some("Editor".into()),
            Some("kate".into()),
            Some(4242),
        )
        .expect("should build valid X11 app");
        assert_eq!(full.app_id.as_deref(), Some("kate"));
        assert_eq!(full.package_name.as_deref(), Some("kate"));
        assert_eq!(full.title.as_deref(), Some("Editor"));
        assert_eq!(full.pid, Some(4242));
        assert_eq!(full.window_id.as_deref(), Some("0x2a00042"));

        let title_only = build_x11_active_app(0x123, Some("Untitled".into()), None, Some(0))
            .expect("title-only window should be retained");
        assert_eq!(title_only.app_id, None);
        assert_eq!(title_only.title.as_deref(), Some("Untitled"));
        assert_eq!(title_only.pid, None);
        assert_eq!(title_only.window_id.as_deref(), Some("0x123"));

        let class_only = build_x11_active_app(0x456, None, Some("konsole".into()), None)
            .expect("class-only window should be retained");
        assert_eq!(class_only.app_id.as_deref(), Some("konsole"));
        assert_eq!(class_only.title, None);
        assert_eq!(class_only.window_id.as_deref(), Some("0x456"));
    }
}
