//! Wayland toplevel & `zwlr_layer_shell_v1` overlay privacy scanner + focus window hashing.
//!
//! Enforces RFC v5 + v6 B3 invariants:
//! - Parses Hyprland `clients -j`, `monitors -j`, AND `layers -j` (`top`/`overlay` surfaces
//!   such as `notifications`, `mako`, `dunst`, `swaync`, `rofi`, `wofi`, `polkit`).
//! - Parses Sway `swaymsg -t get_tree` across all visible tiled & floating windows on the
//!   target output's active workspace.
//! - Transforms global logical window/layer rectangles into clipped physical capture-frame
//!   pixel rects via `OutputCoordinateFrame`.
//! - Blocks capture with `"PRIVACY_TOPLEVEL_BLOCKED"` if the focused window itself is sensitive;
//!   masks background/overlay sensitive rects as `REDACTED`.
//! - Fails closed with `"PRIVACY_ENUM_UNAVAILABLE_FAIL_CLOSED"` on GNOME Mutter / KDE Plasma 6
//!   (or any unknown Wayland compositor without toplevel enumeration) when `privacy_fail_closed`
//!   is `true`.

use crate::input::coords::{global_logical_rect_to_physical_px, OutputCoordinateFrame};
use crate::protocol::control::{ActiveApp, FastPathExitReason, Resolution};
use serde::Deserialize;
use std::time::Duration;
use tokio::process::Command;

pub const PRIVACY_TOPLEVEL_BLOCKED_CODE: &str = "PRIVACY_TOPLEVEL_BLOCKED";
pub const PRIVACY_ENUM_UNAVAILABLE_CODE: &str = "PRIVACY_ENUM_UNAVAILABLE_FAIL_CLOSED";

/// Physical capture-frame pixel rectangle to be blacked out (`REDACTED`) prior to dHash/SoM/JPEG.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PixelRedactionRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrivacyScanOutcome {
    Allowed {
        output_frame: OutputCoordinateFrame,
        redaction_rects_px: Vec<PixelRedactionRect>,
    },
    Blocked {
        reason: FastPathExitReason,
        code: &'static str,
        detail: String,
    },
}

const SENSITIVE_APP_PATTERNS: &[&str] = &[
    "1password",
    "bitwarden",
    "keepass",
    "keepassxc",
    "org.keepassxc",
    "polkit",
    "hyprpolkitagent",
    "lxpolkit",
    "gksudo",
    "pkexec",
    "pinentry",
    "ssh-askpass",
    "seahorse",
    "kwallet",
    "alipay",
    "wechatpay",
];

const SENSITIVE_TITLE_PATTERNS: &[&str] = &[
    "1password",
    "bitwarden",
    "keepass",
    "polkit",
    "gksudo",
    "pkexec",
    "alipay",
    "wechat pay",
    "wechatpay",
    "password",
    "passphrase",
    "authentication required",
    "authenticate",
    "unlock keyring",
    "pinentry",
    "tsukaima webui",
];

const SENSITIVE_LAYER_NAMESPACES: &[&str] = &[
    "notifications",
    "notification",
    "mako",
    "dunst",
    "swaync",
    "rofi",
    "wofi",
    "fuzzel",
    "tofi",
    "bemenu",
    "polkit",
    "hyprpolkitagent",
    "hyprlock",
    "swaylock",
    "gtklock",
];

/// Classifies whether a toplevel window (`app_id`/`class` + `title`) is a sensitive credential,
/// payment, or privilege-escalation surface.
pub fn is_sensitive_window(app_id: Option<&str>, title: Option<&str>) -> bool {
    is_sensitive_window_with_patterns(app_id, title, &[])
}

/// Same as [`is_sensitive_window`], plus extra dynamic `blockedAppPatterns` synced from the
/// gateway/plugin config. Matching is case-insensitive substring matching on app id or title.
pub fn is_sensitive_window_with_patterns(
    app_id: Option<&str>,
    title: Option<&str>,
    extra_patterns: &[String],
) -> bool {
    let app_lower = app_id.map(str::to_ascii_lowercase);
    let title_lower = title.map(str::to_ascii_lowercase);
    if let Some(ref lower) = app_lower {
        if SENSITIVE_APP_PATTERNS.iter().any(|pat| lower.contains(pat)) {
            return true;
        }
    }
    if let Some(ref lower) = title_lower {
        if SENSITIVE_TITLE_PATTERNS
            .iter()
            .any(|pat| lower.contains(pat))
        {
            return true;
        }
    }
    for pattern in extra_patterns {
        let needle = pattern.trim().to_ascii_lowercase();
        if needle.is_empty() {
            continue;
        }
        let matches_app = app_lower
            .as_deref()
            .is_some_and(|lower| lower.contains(&needle));
        let matches_title = title_lower
            .as_deref()
            .is_some_and(|lower| lower.contains(&needle));
        if matches_app || matches_title {
            return true;
        }
    }
    false
}

/// Returns `true` when a resolved `0..=10_000` point lands inside any full-frame physical
/// redaction rectangle.
pub fn point10k_in_redaction_rects(
    point10k: [u16; 2],
    frame_width: u32,
    frame_height: u32,
    rects: &[PixelRedactionRect],
) -> bool {
    if rects.is_empty() || frame_width == 0 || frame_height == 0 {
        return false;
    }
    let px = ((point10k[0].min(10_000) as u64 * frame_width as u64) / 10_000)
        .min((frame_width - 1) as u64) as u32;
    let py = ((point10k[1].min(10_000) as u64 * frame_height as u64) / 10_000)
        .min((frame_height - 1) as u64) as u32;
    rects.iter().any(|r| {
        px >= r.x
            && px < r.x.saturating_add(r.width)
            && py >= r.y
            && py < r.y.saturating_add(r.height)
    })
}

/// Classifies whether a `zwlr_layer_shell_v1` `top` (level 2) or `overlay` (level 3) surface
/// namespace should be masked (`REDACTED`) from agent vision.
pub fn is_sensitive_overlay_layer(level: u32, namespace: &str) -> bool {
    if level < 2 {
        return false;
    }
    let lower = namespace.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return level >= 3;
    }
    SENSITIVE_LAYER_NAMESPACES
        .iter()
        .any(|pat| lower.contains(pat))
}

const FNV1A64_OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
const FNV1A64_PRIME: u64 = 0x0000_0100_0000_01b3;

/// Deterministic 64-bit FNV-1a lowercase 16-hex hash over UTF-8 bytes, bit-exact with
/// TypeScript `fnv1a64Hex` (`apps/server/src/services/goals/fast-path-port-wiring.ts`).
pub fn fnv1a64_hex(input: &str) -> String {
    let mut hash = FNV1A64_OFFSET_BASIS;
    for byte in input.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(FNV1A64_PRIME);
    }
    format!("{hash:016x}")
}

/// Computes a stable focus window hash identifier used by `ActionChunk.expectedFocusWindowHash`.
/// Matches TypeScript `computeActiveAppFocusWindowHash`: `fnv1a64Hex("{appId}|{windowId}")`,
/// or `fnv1a64Hex("none")` when no active window is known.
pub fn compute_focus_window_hash(active_app: Option<&ActiveApp>) -> String {
    let Some(app) = active_app else {
        return fnv1a64_hex("none");
    };
    fnv1a64_hex(&format!(
        "{}|{}",
        app.app_id.as_deref().unwrap_or(""),
        app.window_id.as_deref().unwrap_or("")
    ))
}

/// Checks whether the currently active window matches `expected_focus_window_hash`
/// (accepting either the computed 64-bit hex hash, exact `window_id`, or exact `app_id`).
pub fn matches_focus_window_hash(
    expected_focus_window_hash: &str,
    active_app: Option<&ActiveApp>,
) -> bool {
    let expected = expected_focus_window_hash.trim();
    if expected.is_empty() || expected == "*" {
        return true;
    }
    let computed = compute_focus_window_hash(active_app);
    if computed.eq_ignore_ascii_case(expected) {
        return true;
    }
    let Some(app) = active_app else {
        return expected.eq_ignore_ascii_case("none");
    };
    app.window_id
        .as_deref()
        .is_some_and(|w| w.trim() == expected)
        || app
            .app_id
            .as_deref()
            .is_some_and(|a| a.trim().eq_ignore_ascii_case(expected))
}

#[derive(Debug, Deserialize)]
struct HyprWorkspaceRef {
    id: i64,
    #[serde(default)]
    name: String,
}

#[derive(Debug, Deserialize)]
struct HyprMonitor {
    id: i64,
    name: String,
    width: u32,
    height: u32,
    #[serde(default = "default_one_f64")]
    scale: f64,
    #[serde(default)]
    x: i32,
    #[serde(default)]
    y: i32,
    #[serde(default)]
    transform: u16,
    #[serde(rename = "activeWorkspace")]
    active_workspace: HyprWorkspaceRef,
    #[serde(default, rename = "specialWorkspace")]
    special_workspace: Option<HyprWorkspaceRef>,
}

fn default_one_f64() -> f64 {
    1.0
}

#[derive(Debug, Deserialize)]
struct HyprClient {
    #[serde(default)]
    address: String,
    #[serde(default)]
    mapped: bool,
    #[serde(default)]
    hidden: bool,
    #[serde(default)]
    at: [i32; 2],
    #[serde(default)]
    size: [i32; 2],
    workspace: HyprWorkspaceRef,
    #[serde(default)]
    monitor: i64,
    #[serde(default)]
    class: String,
    #[serde(default, rename = "initialClass")]
    initial_class: String,
    #[serde(default)]
    title: String,
    #[serde(default, rename = "focusHistoryID")]
    focus_history_id: Option<i64>,
    #[serde(default)]
    focused: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct HyprLayerMonitorEntry {
    levels: std::collections::HashMap<String, Vec<HyprLayerSurface>>,
}

#[derive(Debug, Deserialize)]
struct HyprLayerSurface {
    #[serde(default)]
    x: i32,
    #[serde(default)]
    y: i32,
    #[serde(default)]
    w: i32,
    #[serde(default)]
    h: i32,
    #[serde(default)]
    namespace: String,
}

fn hypr_transform_to_rot(transform: u16) -> u16 {
    match transform % 4 {
        1 => 90,
        2 => 180,
        3 => 270,
        _ => 0,
    }
}

/// Evaluates Hyprland `monitors -j`, `clients -j`, and `layers -j` JSON payloads.
pub fn evaluate_hyprland_privacy_json(
    monitors_json: &str,
    clients_json: &str,
    layers_json: &str,
    requested_output_id: Option<&str>,
    topology_version: u64,
    fallback_frame: &OutputCoordinateFrame,
) -> Result<PrivacyScanOutcome, String> {
    evaluate_hyprland_privacy_json_with_patterns(
        monitors_json,
        clients_json,
        layers_json,
        requested_output_id,
        topology_version,
        fallback_frame,
        &[],
    )
}

/// Evaluates Hyprland privacy JSON with extra dynamic `blockedAppPatterns`.
#[allow(clippy::too_many_arguments)]
pub fn evaluate_hyprland_privacy_json_with_patterns(
    monitors_json: &str,
    clients_json: &str,
    layers_json: &str,
    requested_output_id: Option<&str>,
    topology_version: u64,
    fallback_frame: &OutputCoordinateFrame,
    extra_blocked_patterns: &[String],
) -> Result<PrivacyScanOutcome, String> {
    let monitors: Vec<HyprMonitor> = serde_json::from_str(monitors_json)
        .map_err(|e| format!("invalid hyprctl monitors JSON: {e}"))?;
    let clients: Vec<HyprClient> = serde_json::from_str(clients_json)
        .map_err(|e| format!("invalid hyprctl clients JSON: {e}"))?;
    let layers_by_output: std::collections::HashMap<String, HyprLayerMonitorEntry> =
        if layers_json.trim().is_empty() {
            std::collections::HashMap::new()
        } else {
            serde_json::from_str(layers_json)
                .map_err(|e| format!("invalid hyprctl layers JSON: {e}"))?
        };

    let Some(target_mon) = requested_output_id
        .and_then(|oid| monitors.iter().find(|m| m.name == oid))
        .or_else(|| monitors.first())
    else {
        return Ok(PrivacyScanOutcome::Allowed {
            output_frame: fallback_frame.clone(),
            redaction_rects_px: Vec::new(),
        });
    };

    let scale = if target_mon.scale.is_finite() && target_mon.scale > 0.0 {
        target_mon.scale
    } else {
        1.0
    };
    let rot = hypr_transform_to_rot(target_mon.transform);
    let (lw, lh) = if rot == 90 || rot == 270 {
        (
            ((target_mon.height as f64) / scale).round().max(1.0) as u32,
            ((target_mon.width as f64) / scale).round().max(1.0) as u32,
        )
    } else {
        (
            ((target_mon.width as f64) / scale).round().max(1.0) as u32,
            ((target_mon.height as f64) / scale).round().max(1.0) as u32,
        )
    };

    let global_rect = compute_monitors_global_logical_rect(&monitors);
    let output_frame = OutputCoordinateFrame {
        output_id: target_mon.name.clone(),
        topology_version,
        physical_capture_size: Resolution {
            width: target_mon.width.max(1),
            height: target_mon.height.max(1),
        },
        logical_inject_size: Resolution {
            width: lw,
            height: lh,
        },
        scale_milli: ((scale * 1_000.0).round() as u32).clamp(250, 8_000),
        transform_rot: rot,
        output_logical_origin: Some((target_mon.x, target_mon.y)),
        global_desktop_logical_rect: global_rect,
    };

    let active_ws_id = target_mon.active_workspace.id;
    let special_ws_id = target_mon
        .special_workspace
        .as_ref()
        .and_then(|ws| (ws.id != 0 && !ws.name.is_empty()).then_some(ws.id));

    let mut redaction_rects_px = Vec::new();

    for client in &clients {
        if !client.mapped || client.hidden || client.size[0] <= 0 || client.size[1] <= 0 {
            continue;
        }
        let on_active_ws = client.workspace.id == active_ws_id
            || special_ws_id.is_some_and(|sid| client.workspace.id == sid);
        if client.monitor != target_mon.id || !on_active_ws {
            continue;
        }

        let app_class = if !client.class.is_empty() {
            client.class.as_str()
        } else {
            client.initial_class.as_str()
        };
        let sensitive = is_sensitive_window_with_patterns(
            Some(app_class),
            Some(&client.title),
            extra_blocked_patterns,
        );
        if !sensitive {
            continue;
        }

        let is_focused = client.focused.unwrap_or(false) || client.focus_history_id == Some(0);
        if is_focused {
            return Ok(PrivacyScanOutcome::Blocked {
                reason: FastPathExitReason::PrivacyToplevelBlocked,
                code: PRIVACY_TOPLEVEL_BLOCKED_CODE,
                detail: format!(
                    "{PRIVACY_TOPLEVEL_BLOCKED_CODE}: focused sensitive window class='{}' addr='{}'",
                    app_class, client.address
                ),
            });
        }

        if let Some((px, py, pw, ph)) = global_logical_rect_to_physical_px(
            &output_frame,
            client.at[0],
            client.at[1],
            client.size[0] as u32,
            client.size[1] as u32,
        ) {
            redaction_rects_px.push(PixelRedactionRect {
                x: px,
                y: py,
                width: pw,
                height: ph,
            });
        }
    }

    // Inspect zwlr_layer_shell_v1 top (2) and overlay (3) surfaces on target monitor
    if let Some(layer_entry) = layers_by_output.get(&target_mon.name) {
        for (level_key, surfaces) in &layer_entry.levels {
            let level = level_key.trim().parse::<u32>().unwrap_or(0);
            if level < 2 {
                continue;
            }
            for surf in surfaces {
                if surf.w <= 0 || surf.h <= 0 {
                    continue;
                }
                if !is_sensitive_overlay_layer(level, &surf.namespace) {
                    continue;
                }
                // Polkit / lockscreen overlay layers take keyboard interactivity over everything:
                // if a polkit or lockscreen overlay covers the output, block or redact cleanly.
                let ns_lower = surf.namespace.to_ascii_lowercase();
                if level >= 3
                    && (ns_lower.contains("polkit")
                        || ns_lower.contains("hyprlock")
                        || ns_lower.contains("swaylock")
                        || ns_lower.contains("gtklock"))
                {
                    return Ok(PrivacyScanOutcome::Blocked {
                        reason: FastPathExitReason::PrivacyToplevelBlocked,
                        code: PRIVACY_TOPLEVEL_BLOCKED_CODE,
                        detail: format!(
                            "{PRIVACY_TOPLEVEL_BLOCKED_CODE}: active security overlay layer '{}'",
                            surf.namespace
                        ),
                    });
                }

                // Hyprland layer x/y can be monitor-local or global; handle both cleanly
                let (gx, gy) = if surf.x >= target_mon.x && surf.y >= target_mon.y {
                    (surf.x, surf.y)
                } else {
                    (target_mon.x + surf.x, target_mon.y + surf.y)
                };
                if let Some((px, py, pw, ph)) = global_logical_rect_to_physical_px(
                    &output_frame,
                    gx,
                    gy,
                    surf.w as u32,
                    surf.h as u32,
                ) {
                    redaction_rects_px.push(PixelRedactionRect {
                        x: px,
                        y: py,
                        width: pw,
                        height: ph,
                    });
                }
            }
        }
    }

    Ok(PrivacyScanOutcome::Allowed {
        output_frame,
        redaction_rects_px,
    })
}

fn compute_monitors_global_logical_rect(monitors: &[HyprMonitor]) -> Option<(i32, i32, u32, u32)> {
    if monitors.is_empty() {
        return None;
    }
    let mut min_x = i64::MAX;
    let mut min_y = i64::MAX;
    let mut max_x = i64::MIN;
    let mut max_y = i64::MIN;
    for m in monitors {
        let scale = if m.scale.is_finite() && m.scale > 0.0 {
            m.scale
        } else {
            1.0
        };
        let rot = hypr_transform_to_rot(m.transform);
        let (lw, lh) = if rot == 90 || rot == 270 {
            (
                ((m.height as f64) / scale).round().max(1.0) as i64,
                ((m.width as f64) / scale).round().max(1.0) as i64,
            )
        } else {
            (
                ((m.width as f64) / scale).round().max(1.0) as i64,
                ((m.height as f64) / scale).round().max(1.0) as i64,
            )
        };
        min_x = min_x.min(m.x as i64);
        min_y = min_y.min(m.y as i64);
        max_x = max_x.max((m.x as i64) + lw);
        max_y = max_y.max((m.y as i64) + lh);
    }
    let gw = (max_x - min_x).max(1) as u32;
    let gh = (max_y - min_y).max(1) as u32;
    Some((min_x as i32, min_y as i32, gw, gh))
}

#[derive(Debug, Deserialize)]
struct SwayRect {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

#[derive(Debug, Deserialize)]
struct SwayWindowProperties {
    #[serde(default)]
    class: Option<String>,
    #[serde(default)]
    title: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SwayNode {
    #[serde(default, rename = "type")]
    node_type: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    focused: bool,
    #[serde(default)]
    visible: Option<bool>,
    #[serde(default)]
    app_id: Option<String>,
    #[serde(default)]
    window_properties: Option<SwayWindowProperties>,
    #[serde(default)]
    rect: Option<SwayRect>,
    #[serde(default)]
    scale: Option<f64>,
    #[serde(default)]
    transform: Option<String>,
    #[serde(default)]
    current_workspace: Option<String>,
    #[serde(default)]
    nodes: Vec<SwayNode>,
    #[serde(default)]
    floating_nodes: Vec<SwayNode>,
}

fn sway_transform_to_rot(transform: Option<&str>) -> u16 {
    match transform.unwrap_or("normal") {
        "90" | "flipped-90" => 90,
        "180" | "flipped-180" => 180,
        "270" | "flipped-270" => 270,
        _ => 0,
    }
}

fn collect_sway_leaf_windows<'a>(node: &'a SwayNode, out: &mut Vec<&'a SwayNode>) {
    let is_leaf = node.nodes.is_empty() && node.floating_nodes.is_empty();
    let has_surface = node.app_id.is_some()
        || node.window_properties.is_some()
        || (is_leaf && matches!(node.node_type.as_str(), "con" | "floating_con"));
    if has_surface && is_leaf {
        out.push(node);
        return;
    }
    for child in &node.nodes {
        collect_sway_leaf_windows(child, out);
    }
    for child in &node.floating_nodes {
        collect_sway_leaf_windows(child, out);
    }
}

/// Evaluates Sway `swaymsg -t get_tree` JSON across all visible windows on the active workspace.
pub fn evaluate_sway_tree_privacy_json(
    tree_json: &str,
    requested_output_id: Option<&str>,
    topology_version: u64,
    fallback_frame: &OutputCoordinateFrame,
) -> Result<PrivacyScanOutcome, String> {
    evaluate_sway_tree_privacy_json_with_patterns(
        tree_json,
        requested_output_id,
        topology_version,
        fallback_frame,
        &[],
    )
}

/// Evaluates Sway privacy JSON with extra dynamic `blockedAppPatterns`.
pub fn evaluate_sway_tree_privacy_json_with_patterns(
    tree_json: &str,
    requested_output_id: Option<&str>,
    topology_version: u64,
    fallback_frame: &OutputCoordinateFrame,
    extra_blocked_patterns: &[String],
) -> Result<PrivacyScanOutcome, String> {
    let root: SwayNode =
        serde_json::from_str(tree_json).map_err(|e| format!("invalid sway tree JSON: {e}"))?;

    let outputs: Vec<&SwayNode> = root
        .nodes
        .iter()
        .filter(|n| n.node_type == "output" && n.name.as_deref() != Some("__i3"))
        .collect();

    let Some(target_out) = requested_output_id
        .and_then(|oid| {
            outputs
                .iter()
                .copied()
                .find(|n| n.name.as_deref() == Some(oid))
        })
        .or_else(|| outputs.first().copied())
    else {
        return Ok(PrivacyScanOutcome::Allowed {
            output_frame: fallback_frame.clone(),
            redaction_rects_px: Vec::new(),
        });
    };

    let scale = target_out
        .scale
        .filter(|s| s.is_finite() && *s > 0.0)
        .unwrap_or(1.0);
    let rot = sway_transform_to_rot(target_out.transform.as_deref());
    let out_rect = target_out.rect.as_ref();
    let lw = out_rect
        .map(|r| r.width.max(1) as u32)
        .unwrap_or(fallback_frame.logical_inject_size.width);
    let lh = out_rect
        .map(|r| r.height.max(1) as u32)
        .unwrap_or(fallback_frame.logical_inject_size.height);
    let ox = out_rect.map(|r| r.x).unwrap_or(0);
    let oy = out_rect.map(|r| r.y).unwrap_or(0);

    let (pw, ph) = if rot == 90 || rot == 270 {
        (
            ((lh as f64) * scale).round().max(1.0) as u32,
            ((lw as f64) * scale).round().max(1.0) as u32,
        )
    } else {
        (
            ((lw as f64) * scale).round().max(1.0) as u32,
            ((lh as f64) * scale).round().max(1.0) as u32,
        )
    };

    let output_frame = OutputCoordinateFrame {
        output_id: target_out
            .name
            .clone()
            .unwrap_or_else(|| fallback_frame.output_id.clone()),
        topology_version,
        physical_capture_size: Resolution {
            width: pw,
            height: ph,
        },
        logical_inject_size: Resolution {
            width: lw,
            height: lh,
        },
        scale_milli: ((scale * 1_000.0).round() as u32).clamp(250, 8_000),
        transform_rot: rot,
        output_logical_origin: Some((ox, oy)),
        global_desktop_logical_rect: None,
    };

    let active_ws_name = target_out.current_workspace.as_deref();
    let workspaces: Vec<&SwayNode> = target_out
        .nodes
        .iter()
        .filter(|n| {
            n.node_type == "workspace"
                && active_ws_name
                    .map(|ws| n.name.as_deref() == Some(ws))
                    .unwrap_or(true)
        })
        .collect();

    let mut leaves = Vec::new();
    for ws in workspaces {
        collect_sway_leaf_windows(ws, &mut leaves);
    }

    let mut redaction_rects_px = Vec::new();
    for win in leaves {
        if win.visible == Some(false) {
            continue;
        }
        let app_id = win.app_id.as_deref().or_else(|| {
            win.window_properties
                .as_ref()
                .and_then(|p| p.class.as_deref())
        });
        let title = win.name.as_deref().or_else(|| {
            win.window_properties
                .as_ref()
                .and_then(|p| p.title.as_deref())
        });
        if !is_sensitive_window_with_patterns(app_id, title, extra_blocked_patterns) {
            continue;
        }
        if win.focused {
            return Ok(PrivacyScanOutcome::Blocked {
                reason: FastPathExitReason::PrivacyToplevelBlocked,
                code: PRIVACY_TOPLEVEL_BLOCKED_CODE,
                detail: format!(
                    "{PRIVACY_TOPLEVEL_BLOCKED_CODE}: focused Sway window app_id='{}'",
                    app_id.unwrap_or("unknown")
                ),
            });
        }
        if let Some(ref r) = win.rect {
            if r.width > 0 && r.height > 0 {
                if let Some((px, py, rw, rh)) = global_logical_rect_to_physical_px(
                    &output_frame,
                    r.x,
                    r.y,
                    r.width as u32,
                    r.height as u32,
                ) {
                    redaction_rects_px.push(PixelRedactionRect {
                        x: px,
                        y: py,
                        width: rw,
                        height: rh,
                    });
                }
            }
        }
    }

    Ok(PrivacyScanOutcome::Allowed {
        output_frame,
        redaction_rects_px,
    })
}

/// Evaluates fail-closed behavior for Wayland compositors lacking full background toplevel +
/// layer enumeration (such as GNOME Mutter, KDE Plasma 6, or unknown Wayland sessions).
pub fn evaluate_unenumerable_wayland_compositor(
    compositor_label: &str,
    privacy_fail_closed: bool,
    active_app: Option<&ActiveApp>,
    fallback_frame: &OutputCoordinateFrame,
) -> PrivacyScanOutcome {
    evaluate_unenumerable_wayland_compositor_with_patterns(
        compositor_label,
        privacy_fail_closed,
        active_app,
        fallback_frame,
        &[],
    )
}

/// Evaluates unenumerable-wayland behavior with extra dynamic `blockedAppPatterns`.
pub fn evaluate_unenumerable_wayland_compositor_with_patterns(
    compositor_label: &str,
    privacy_fail_closed: bool,
    active_app: Option<&ActiveApp>,
    fallback_frame: &OutputCoordinateFrame,
    extra_blocked_patterns: &[String],
) -> PrivacyScanOutcome {
    if let Some(app) = active_app {
        if is_sensitive_window_with_patterns(
            app.app_id.as_deref().or(app.package_name.as_deref()),
            app.title.as_deref(),
            extra_blocked_patterns,
        ) {
            return PrivacyScanOutcome::Blocked {
                reason: FastPathExitReason::PrivacyToplevelBlocked,
                code: PRIVACY_TOPLEVEL_BLOCKED_CODE,
                detail: format!(
                    "{PRIVACY_TOPLEVEL_BLOCKED_CODE}: active window on {compositor_label} is sensitive"
                ),
            };
        }
    }

    if privacy_fail_closed {
        PrivacyScanOutcome::Blocked {
            reason: FastPathExitReason::PrivacyEnumUnavailableFailClosed,
            code: PRIVACY_ENUM_UNAVAILABLE_CODE,
            detail: format!(
                "{PRIVACY_ENUM_UNAVAILABLE_CODE}: compositor '{compositor_label}' does not expose full background/overlay toplevel enumeration"
            ),
        }
    } else {
        PrivacyScanOutcome::Allowed {
            output_frame: fallback_frame.clone(),
            redaction_rects_px: Vec::new(),
        }
    }
}

/// Live runtime scanner invoked by `AgentRouter::handle_observe` for Fast-Path observations.
pub async fn scan_live_toplevel_privacy(
    capture_backend_name: &str,
    requested_output_id: Option<&str>,
    privacy_fail_closed: bool,
    topology_version: u64,
    active_app: Option<&ActiveApp>,
    fallback_frame: &OutputCoordinateFrame,
    extra_blocked_patterns: &[String],
) -> PrivacyScanOutcome {
    // 1. Always check active focused app first across all backends (including mock & X11)
    if let Some(app) = active_app {
        if is_sensitive_window_with_patterns(
            app.app_id.as_deref().or(app.package_name.as_deref()),
            app.title.as_deref(),
            extra_blocked_patterns,
        ) {
            return PrivacyScanOutcome::Blocked {
                reason: FastPathExitReason::PrivacyToplevelBlocked,
                code: PRIVACY_TOPLEVEL_BLOCKED_CODE,
                detail: format!(
                    "{PRIVACY_TOPLEVEL_BLOCKED_CODE}: focused app {:?} is sensitive",
                    app.app_id.as_deref().or(app.title.as_deref())
                ),
            };
        }
    }

    // Deterministic synthetic mock backend in headless CI
    if capture_backend_name == "mock-synthetic" {
        return PrivacyScanOutcome::Allowed {
            output_frame: fallback_frame.clone(),
            redaction_rects_px: Vec::new(),
        };
    }

    // 2. Hyprland IPC (`monitors -j`, `clients -j`, `layers -j`)
    if std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE").is_some() {
        let mons = run_cmd_stdout("hyprctl", &["monitors", "-j"]).await;
        let clients = run_cmd_stdout("hyprctl", &["clients", "-j"]).await;
        let layers = run_cmd_stdout("hyprctl", &["layers", "-j"])
            .await
            .unwrap_or_default();
        if let (Some(m_json), Some(c_json)) = (mons, clients) {
            if let Ok(outcome) = evaluate_hyprland_privacy_json_with_patterns(
                &m_json,
                &c_json,
                &layers,
                requested_output_id,
                topology_version,
                fallback_frame,
                extra_blocked_patterns,
            ) {
                return outcome;
            }
        }
        return evaluate_unenumerable_wayland_compositor_with_patterns(
            "Hyprland (IPC failed)",
            privacy_fail_closed,
            active_app,
            fallback_frame,
            extra_blocked_patterns,
        );
    }

    // 3. Sway IPC (`swaymsg -t get_tree`)
    if std::env::var_os("SWAYSOCK").is_some() {
        if let Some(tree_json) = run_cmd_stdout("swaymsg", &["-t", "get_tree"]).await {
            if let Ok(outcome) = evaluate_sway_tree_privacy_json_with_patterns(
                &tree_json,
                requested_output_id,
                topology_version,
                fallback_frame,
                extra_blocked_patterns,
            ) {
                return outcome;
            }
        }
        return evaluate_unenumerable_wayland_compositor_with_patterns(
            "Sway (IPC failed)",
            privacy_fail_closed,
            active_app,
            fallback_frame,
            extra_blocked_patterns,
        );
    }

    // 4. Wayland session without Hyprland/Sway IPC (GNOME Mutter, KDE Plasma 6, etc.)
    if std::env::var_os("WAYLAND_DISPLAY").is_some() {
        let desktop = std::env::var("XDG_CURRENT_DESKTOP")
            .or_else(|_| std::env::var("DESKTOP_SESSION"))
            .unwrap_or_else(|_| "unknown-wayland".to_string());
        return evaluate_unenumerable_wayland_compositor_with_patterns(
            &desktop,
            privacy_fail_closed,
            active_app,
            fallback_frame,
            extra_blocked_patterns,
        );
    }

    PrivacyScanOutcome::Allowed {
        output_frame: fallback_frame.clone(),
        redaction_rects_px: Vec::new(),
    }
}

async fn run_cmd_stdout(bin: &str, args: &[&str]) -> Option<String> {
    let out = tokio::time::timeout(
        Duration::from_millis(120),
        Command::new(bin).args(args).output(),
    )
    .await
    .ok()?
    .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_fallback_frame() -> OutputCoordinateFrame {
        OutputCoordinateFrame {
            output_id: "DP-1".into(),
            topology_version: 1,
            physical_capture_size: Resolution {
                width: 1920,
                height: 1080,
            },
            logical_inject_size: Resolution {
                width: 1920,
                height: 1080,
            },
            scale_milli: 1_000,
            transform_rot: 0,
            output_logical_origin: Some((0, 0)),
            global_desktop_logical_rect: None,
        }
    }

    #[test]
    fn hyprland_privacy_redacts_background_1password_and_mako_notification_layer() {
        let monitors = r#"[{
            "id": 0,
            "name": "DP-1",
            "width": 2560,
            "height": 1440,
            "scale": 1.25,
            "x": 0,
            "y": 0,
            "transform": 0,
            "activeWorkspace": { "id": 1, "name": "1" }
        }]"#;

        // Browser is focused (focusHistoryID=0), 1Password is visible in background (focusHistoryID=1)
        let clients = r#"[
            {
                "address": "0x111",
                "mapped": true,
                "hidden": false,
                "at": [0, 0],
                "size": [1200, 900],
                "workspace": { "id": 1, "name": "1" },
                "monitor": 0,
                "class": "firefox",
                "title": "GitHub - Mozilla Firefox",
                "focusHistoryID": 0
            },
            {
                "address": "0x222",
                "mapped": true,
                "hidden": false,
                "at": [1024, 0],
                "size": [1024, 576],
                "workspace": { "id": 1, "name": "1" },
                "monitor": 0,
                "class": "1Password",
                "title": "1Password - Vault",
                "focusHistoryID": 1
            }
        ]"#;

        // Mako notification toast at top-right on zwlr_layer_shell_v1 level 2 ("top")
        let layers = r#"{
            "DP-1": {
                "levels": {
                    "2": [
                        { "x": 1648, "y": 16, "w": 384, "h": 96, "namespace": "notifications" }
                    ]
                }
            }
        }"#;

        let outcome = evaluate_hyprland_privacy_json(
            monitors,
            clients,
            layers,
            Some("DP-1"),
            3,
            &sample_fallback_frame(),
        )
        .unwrap();

        match outcome {
            PrivacyScanOutcome::Allowed {
                output_frame,
                redaction_rects_px,
            } => {
                assert_eq!(output_frame.output_id, "DP-1");
                assert_eq!(output_frame.scale_milli, 1_250);
                assert_eq!(redaction_rects_px.len(), 2);
                // 1Password logical (1024, 0, 1024, 576) at 1.25x -> physical (1280, 0, 1280, 720)
                assert_eq!(
                    redaction_rects_px[0],
                    PixelRedactionRect {
                        x: 1280,
                        y: 0,
                        width: 1280,
                        height: 720,
                    }
                );
                // Notification overlay layer also redacted
                assert_eq!(redaction_rects_px[1].width, 480);
                assert_eq!(redaction_rects_px[1].height, 120);
            }
            other => panic!("expected Allowed with redaction rects, got {other:?}"),
        }
    }

    #[test]
    fn hyprland_privacy_blocks_when_focused_window_or_polkit_overlay_is_sensitive() {
        let monitors = r#"[{
            "id": 0,
            "name": "DP-1",
            "width": 1920,
            "height": 1080,
            "scale": 1.0,
            "x": 0,
            "y": 0,
            "transform": 0,
            "activeWorkspace": { "id": 1, "name": "1" }
        }]"#;
        let clients = r#"[{
            "address": "0x999",
            "mapped": true,
            "hidden": false,
            "at": [400, 300],
            "size": [600, 400],
            "workspace": { "id": 1, "name": "1" },
            "monitor": 0,
            "class": "Bitwarden",
            "title": "Unlock Vault",
            "focusHistoryID": 0
        }]"#;

        let outcome = evaluate_hyprland_privacy_json(
            monitors,
            clients,
            "{}",
            Some("DP-1"),
            1,
            &sample_fallback_frame(),
        )
        .unwrap();

        match outcome {
            PrivacyScanOutcome::Blocked { reason, code, .. } => {
                assert_eq!(reason, FastPathExitReason::PrivacyToplevelBlocked);
                assert_eq!(code, "PRIVACY_TOPLEVEL_BLOCKED");
            }
            other => panic!("expected PRIVACY_TOPLEVEL_BLOCKED, got {other:?}"),
        }
    }

    #[test]
    fn sway_tree_privacy_redacts_background_keepass_and_blocks_focused_polkit() {
        let sway_bg = r#"{
            "type": "root",
            "nodes": [{
                "type": "output",
                "name": "eDP-1",
                "scale": 1.0,
                "transform": "normal",
                "current_workspace": "2",
                "rect": { "x": 0, "y": 0, "width": 1920, "height": 1080 },
                "nodes": [{
                    "type": "workspace",
                    "name": "2",
                    "nodes": [
                        {
                            "type": "con",
                            "focused": true,
                            "visible": true,
                            "app_id": "Alacritty",
                            "name": "zsh",
                            "rect": { "x": 0, "y": 0, "width": 960, "height": 1080 }
                        },
                        {
                            "type": "con",
                            "focused": false,
                            "visible": true,
                            "app_id": "org.keepassxc.KeePassXC",
                            "name": "Passwords.kdbx",
                            "rect": { "x": 960, "y": 0, "width": 960, "height": 1080 }
                        }
                    ],
                    "floating_nodes": []
                }]
            }]
        }"#;

        let res =
            evaluate_sway_tree_privacy_json(sway_bg, Some("eDP-1"), 2, &sample_fallback_frame())
                .unwrap();
        match res {
            PrivacyScanOutcome::Allowed {
                redaction_rects_px, ..
            } => {
                assert_eq!(
                    redaction_rects_px,
                    vec![PixelRedactionRect {
                        x: 960,
                        y: 0,
                        width: 960,
                        height: 1080,
                    }]
                );
            }
            other => panic!("expected Allowed with redaction on Sway, got {other:?}"),
        }

        // Now flip focus onto polkit agent
        let sway_focused_polkit = sway_bg
            .replace(r#""focused": true"#, r#""focused": false"#)
            .replace(
                r#""focused": false,
                            "visible": true,
                            "app_id": "org.keepassxc.KeePassXC""#,
                r#""focused": true,
                            "visible": true,
                            "app_id": "polkit-gnome-authentication-agent-1""#,
            );
        let blocked = evaluate_sway_tree_privacy_json(
            &sway_focused_polkit,
            Some("eDP-1"),
            2,
            &sample_fallback_frame(),
        )
        .unwrap();
        assert!(matches!(
            blocked,
            PrivacyScanOutcome::Blocked {
                reason: FastPathExitReason::PrivacyToplevelBlocked,
                code: "PRIVACY_TOPLEVEL_BLOCKED",
                ..
            }
        ));
    }

    #[test]
    fn gnome_mutter_and_kde_plasma_fail_closed_when_privacy_fail_closed_is_true() {
        for desktop in ["GNOME", "KDE", "plasma", "unknown-wayland"] {
            let blocked = evaluate_unenumerable_wayland_compositor(
                desktop,
                true,
                None,
                &sample_fallback_frame(),
            );
            match blocked {
                PrivacyScanOutcome::Blocked { reason, code, .. } => {
                    assert_eq!(reason, FastPathExitReason::PrivacyEnumUnavailableFailClosed);
                    assert_eq!(code, "PRIVACY_ENUM_UNAVAILABLE_FAIL_CLOSED");
                }
                other => panic!("expected fail-closed on {desktop}, got {other:?}"),
            }

            let allowed_opt_out = evaluate_unenumerable_wayland_compositor(
                desktop,
                false,
                None,
                &sample_fallback_frame(),
            );
            assert!(matches!(
                allowed_opt_out,
                PrivacyScanOutcome::Allowed { .. }
            ));
        }
    }

    #[test]
    fn tsukaima_webui_and_dynamic_blocked_patterns_are_sensitive() {
        assert!(is_sensitive_window(
            Some("firefox"),
            Some("Tsukaima WebUI — Co-Pilot")
        ));
        assert!(is_sensitive_window(Some("firefox"), Some("Tsukaima WebUI")));
        assert!(!is_sensitive_window(
            Some("firefox"),
            Some("Synthetic Documentation")
        ));
        assert!(is_sensitive_window_with_patterns(
            Some("AcmeVault"),
            None,
            &["acmevault".to_string()]
        ));
        assert!(is_sensitive_window_with_patterns(
            None,
            Some("Acme Vault Login"),
            &["acme vault".to_string()]
        ));
        assert!(!is_sensitive_window_with_patterns(
            Some("firefox"),
            Some("Synthetic Documentation"),
            &["acmevault".to_string()]
        ));
    }

    #[test]
    fn hyprland_redacts_unfocused_self_webui_and_dynamic_blocked_panes() {
        let monitors = r#"[{
            "id": 0,
            "name": "DP-1",
            "width": 1920,
            "height": 1080,
            "scale": 1.0,
            "x": 0,
            "y": 0,
            "transform": 0,
            "activeWorkspace": { "id": 1, "name": "1" }
        }]"#;
        let clients = r#"[
            {
                "address": "0x101",
                "mapped": true,
                "hidden": false,
                "at": [0, 0],
                "size": [960, 1080],
                "workspace": { "id": 1, "name": "1" },
                "monitor": 0,
                "class": "firefox",
                "title": "Synthetic Documentation",
                "focused": true,
                "focusHistoryID": 0
            },
            {
                "address": "0x102",
                "mapped": true,
                "hidden": false,
                "at": [960, 0],
                "size": [960, 1080],
                "workspace": { "id": 1, "name": "1" },
                "monitor": 0,
                "class": "firefox",
                "title": "Tsukaima WebUI",
                "focused": false,
                "focusHistoryID": 1
            },
            {
                "address": "0x103",
                "mapped": true,
                "hidden": false,
                "at": [0, 0],
                "size": [480, 480],
                "workspace": { "id": 1, "name": "1" },
                "monitor": 0,
                "class": "AcmeVault",
                "title": "Synthetic Vault",
                "focused": false,
                "focusHistoryID": 2
            }
        ]"#;
        let patterns = vec!["acmevault".to_string()];
        let outcome = evaluate_hyprland_privacy_json_with_patterns(
            monitors,
            clients,
            "{}",
            Some("DP-1"),
            4,
            &sample_fallback_frame(),
            &patterns,
        )
        .unwrap();
        match outcome {
            PrivacyScanOutcome::Allowed {
                redaction_rects_px, ..
            } => {
                assert!(redaction_rects_px.contains(&PixelRedactionRect {
                    x: 960,
                    y: 0,
                    width: 960,
                    height: 1080,
                }));
                assert!(redaction_rects_px.contains(&PixelRedactionRect {
                    x: 0,
                    y: 0,
                    width: 480,
                    height: 480,
                }));
            }
            other => panic!("expected Allowed with redactions, got {other:?}"),
        }

        let focused_webui = clients
            .replace(r#""focused": true,"#, r#""focused": false,"#)
            .replace(
                r#""title": "Tsukaima WebUI",
                "focused": false"#,
                r#""title": "Tsukaima WebUI",
                "focused": true"#,
            );
        let blocked = evaluate_hyprland_privacy_json_with_patterns(
            monitors,
            &focused_webui,
            "{}",
            Some("DP-1"),
            4,
            &sample_fallback_frame(),
            &patterns,
        )
        .unwrap();
        assert!(matches!(
            blocked,
            PrivacyScanOutcome::Blocked {
                reason: FastPathExitReason::PrivacyToplevelBlocked,
                code: "PRIVACY_TOPLEVEL_BLOCKED",
                ..
            }
        ));
    }

    #[test]
    fn sway_redacts_unfocused_self_webui_pane() {
        let sway_tree = r#"{
            "type": "root",
            "nodes": [{
                "type": "output",
                "name": "eDP-1",
                "scale": 1.0,
                "transform": "normal",
                "current_workspace": "2",
                "rect": { "x": 0, "y": 0, "width": 1920, "height": 1080 },
                "nodes": [{
                    "type": "workspace",
                    "name": "2",
                    "nodes": [
                        {
                            "type": "con",
                            "focused": true,
                            "visible": true,
                            "app_id": "Alacritty",
                            "name": "synthetic-shell",
                            "rect": { "x": 0, "y": 0, "width": 960, "height": 1080 }
                        },
                        {
                            "type": "con",
                            "focused": false,
                            "visible": true,
                            "app_id": "firefox",
                            "name": "Tsukaima WebUI",
                            "rect": { "x": 960, "y": 0, "width": 960, "height": 1080 }
                        }
                    ],
                    "floating_nodes": []
                }]
            }]
        }"#;
        let outcome =
            evaluate_sway_tree_privacy_json(sway_tree, Some("eDP-1"), 2, &sample_fallback_frame())
                .unwrap();
        match outcome {
            PrivacyScanOutcome::Allowed {
                redaction_rects_px, ..
            } => {
                assert_eq!(
                    redaction_rects_px,
                    vec![PixelRedactionRect {
                        x: 960,
                        y: 0,
                        width: 960,
                        height: 1080,
                    }]
                );
            }
            other => panic!("expected Allowed with self-WebUI redaction, got {other:?}"),
        }
    }

    #[test]
    fn point10k_in_redaction_rects_checks_clipped_full_frame_bounds() {
        let rect = PixelRedactionRect {
            x: 120,
            y: 20,
            width: 40,
            height: 40,
        };
        assert!(point10k_in_redaction_rects([7000, 4000], 200, 100, &[rect]));
        assert!(point10k_in_redaction_rects([6000, 2000], 200, 100, &[rect]));
        assert!(!point10k_in_redaction_rects([200, 200], 200, 100, &[rect]));
        assert!(!point10k_in_redaction_rects(
            [8000, 2000],
            200,
            100,
            &[rect]
        ));
        assert!(!point10k_in_redaction_rects(
            [6000, 6000],
            200,
            100,
            &[rect]
        ));
        assert!(!point10k_in_redaction_rects([7000, 4000], 200, 100, &[]));
    }

    #[test]
    fn fnv1a64_hex_matches_typescript_known_vectors() {
        // Expected hex values were produced by running `fnv1a64Hex` from
        // `apps/server/src/services/goals/fast-path-port-wiring.ts` with Bun.
        let vectors = [
            ("", "cbf29ce484222325"),
            ("none", "3c0d17bad169557b"),
            ("synthetic-app|synthetic-window", "33de1ce031bebdec"),
            ("synthetic-app|", "7702448421a16152"),
            ("|synthetic-window", "693e24b7af875261"),
            ("|", "af63f14c8602103b"),
            ("应用|窗口", "872673856eb00a7a"),
            ("org.example.app|0xdeadbeef", "9582062ab68a091c"),
            ("synthetic-app| synthetic-window ", "e324867a5c48a480"),
        ];
        for (input, expected) in vectors {
            assert_eq!(fnv1a64_hex(input), expected, "input={input:?}");
        }
    }

    #[test]
    fn compute_focus_window_hash_matches_typescript_app_id_and_window_id_tuple() {
        assert_eq!(compute_focus_window_hash(None), "3c0d17bad169557b");

        let app = ActiveApp {
            app_id: Some("synthetic-app".into()),
            package_name: Some("ignored.package".into()),
            pid: Some(4242),
            title: Some("Synthetic Window Title".into()),
            window_id: Some("synthetic-window".into()),
        };
        assert_eq!(compute_focus_window_hash(Some(&app)), "33de1ce031bebdec");
        assert_eq!(
            compute_focus_window_hash(Some(&ActiveApp {
                app_id: Some("synthetic-app".into()),
                window_id: Some(" synthetic-window ".into()),
                ..app.clone()
            })),
            "e324867a5c48a480",
            "window_id must not be trimmed"
        );
        assert_eq!(
            compute_focus_window_hash(Some(&ActiveApp {
                app_id: Some("synthetic-app".into()),
                window_id: None,
                ..app.clone()
            })),
            "7702448421a16152"
        );
        assert_eq!(
            compute_focus_window_hash(Some(&ActiveApp {
                app_id: None,
                window_id: Some("synthetic-window".into()),
                ..app.clone()
            })),
            "693e24b7af875261"
        );
        assert_eq!(
            compute_focus_window_hash(Some(&ActiveApp {
                app_id: Some("synthetic-app".into()),
                package_name: None,
                pid: None,
                title: None,
                window_id: Some("synthetic-window".into()),
            })),
            "33de1ce031bebdec",
            "hash must depend only on app_id and window_id"
        );
    }

    #[test]
    fn fnv1a64_hex_matches_geometry_stamp_golden_vectors() {
        assert_eq!(
            fnv1a64_hex("0|1080|2400|0|0,0,1080,2400|1.0000|0"),
            "d9fb0556ad36ec96"
        );
        assert_eq!(
            fnv1a64_hex("1|1920|1080|90|100,50,1720,980|1.2500|0"),
            "2b1c44716da74d4f"
        );
        assert_eq!(
            fnv1a64_hex("0|1280|720|270|0,0,1280,720|1.5000|1"),
            "ef34819df4ad04e5"
        );
    }
}
