//! Persistent D-Bus AT-SPI2 accessibility backend via `zbus`.
//!
//! Connects to `org.a11y.Bus` (`GetAddress`) on the session bus, opens the AT-SPI2
//! accessibility bus, traverses the active application's `org.a11y.atspi.Accessible` /
//! `org.a11y.atspi.Component` tree (bounded by `max_nodes` and `depth <= 12`), normalizes
//! pixel extents to `[0..1000]` with `#ref` labels, and degrades gracefully if AT-SPI2
//! is disabled or unreachable.

use crate::a11y::active_window::{
    detect_active_app, normalize_active_app_field, MAX_ACTIVE_APP_ID_CHARS,
    MAX_ACTIVE_APP_TITLE_CHARS,
};
use crate::a11y::AccessibilityBackend;
use crate::input::coords::InputCoordinateMapper;
use crate::protocol::control::{ActiveApp, NormalizedBounds, Resolution, UiNode};
use anyhow::Result;
use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

const MAX_TRAVERSAL_DEPTH: u32 = 12;
#[cfg(feature = "atspi")]
const ATSPI_STATUS_RECHECK_INTERVAL: Duration = Duration::from_secs(5);
#[cfg(feature = "atspi")]
const ATSPI_ACTIVE_PROBE_BUDGET: Duration = Duration::from_millis(200);
#[cfg(feature = "atspi")]
const MAX_TOPLEVEL_CHILDREN_PER_APP: i32 = 12;
#[cfg(any(feature = "atspi", test))]
const ATSPI_DISABLED_REASON: &str = "AT-SPI2 desktop accessibility is disabled (org.a11y.Status.IsEnabled=false); enable desktop accessibility to expose UI trees";
#[cfg(any(feature = "atspi", test))]
const ATSPI_DISCONNECTED_REASON: &str = "AT-SPI2 accessibility bus is not connected; desktop accessibility may be disabled or unavailable";

#[cfg(any(feature = "atspi", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct AtspiWindowCandidate {
    app_index: usize,
    bus_name: String,
    app_name: String,
    window_name: String,
    is_active: bool,
    is_focused: bool,
}

#[cfg(any(feature = "atspi", test))]
fn is_atspi_toplevel_window_role(role: &str) -> bool {
    matches!(
        role.trim().to_ascii_lowercase().as_str(),
        "frame"
            | "window"
            | "dialog"
            | "alert"
            | "file chooser"
            | "color chooser"
            | "font chooser"
            | "application"
    )
}

#[cfg(any(feature = "atspi", test))]
fn select_atspi_active_candidate(
    candidates: &[AtspiWindowCandidate],
) -> Option<&AtspiWindowCandidate> {
    candidates
        .iter()
        .find(|c| c.is_active && (!c.app_name.trim().is_empty() || !c.window_name.trim().is_empty()))
        .or_else(|| {
            candidates.iter().find(|c| {
                c.is_focused && (!c.app_name.trim().is_empty() || !c.window_name.trim().is_empty())
            })
        })
}

#[cfg(any(feature = "atspi", test))]
fn build_atspi_active_app(
    app_name: &str,
    window_name: &str,
    pid: Option<u32>,
) -> Option<ActiveApp> {
    let app_id = normalize_active_app_field(Some(app_name.to_string()), MAX_ACTIVE_APP_ID_CHARS);
    let win_title =
        normalize_active_app_field(Some(window_name.to_string()), MAX_ACTIVE_APP_TITLE_CHARS);
    if app_id.is_none() && win_title.is_none() {
        return None;
    }
    let title = win_title.or_else(|| app_id.clone());
    Some(ActiveApp {
        app_id: app_id.clone(),
        package_name: app_id,
        pid: pid.filter(|&p| p > 0),
        title,
        window_id: None,
    })
}

#[cfg(any(feature = "atspi", test))]
fn atspi_unavailable_reason(connected: bool, is_enabled: Option<bool>) -> Option<String> {
    if !connected {
        return Some(if is_enabled == Some(false) {
            ATSPI_DISABLED_REASON.to_string()
        } else {
            ATSPI_DISCONNECTED_REASON.to_string()
        });
    }
    if is_enabled == Some(false) {
        return Some(ATSPI_DISABLED_REASON.to_string());
    }
    None
}

#[cfg(feature = "atspi")]
async fn role_proxy<'a>(
    conn: &zbus::Connection,
    destination: &'a str,
    path: &'a str,
    interface: &'a str,
) -> Result<zbus::Proxy<'a>> {
    use zbus::proxy::CacheProperties;

    zbus::proxy::Builder::new(conn)
        .destination(destination)?
        .path(path)?
        .interface(interface)?
        .cache_properties(CacheProperties::No)
        .build()
        .await
        .map_err(Into::into)
}

/// AT-SPI2 state bit indices (`AtspiStateType` bitset across two `u32` words).
/// Bit `n` lives in `states[n / 32] & (1 << (n % 32))`.
#[cfg(feature = "atspi")]
mod atspi_states {
    pub const ACTIVE: usize = 1;
    pub const CHECKED: usize = 4;
    pub const EDITABLE: usize = 7;
    pub const ENABLED: usize = 8;
    pub const FOCUSABLE: usize = 10;
    pub const FOCUSED: usize = 11;
    pub const SELECTED: usize = 21;
    pub const SENSITIVE: usize = 22;
    pub const SHOWING: usize = 23;
    pub const VISIBLE: usize = 28;
    pub const CHECKABLE: usize = 41;

    pub fn has_state(words: &[u32], bit: usize) -> bool {
        let word = bit / 32;
        let offset = bit % 32;
        words
            .get(word)
            .map(|&w| (w & (1u32 << offset)) != 0)
            .unwrap_or(false)
    }
}

#[cfg(feature = "atspi")]
#[derive(Debug, Clone)]
struct CachedNodeTarget {
    bus_name: String,
    object_path: String,
}

#[cfg(feature = "atspi")]
struct AtspiTraversalResult {
    nodes: Vec<UiNode>,
    targets: HashMap<String, CachedNodeTarget>,
    active_app: Option<ActiveApp>,
}

#[cfg(feature = "atspi")]
pub struct AtSpiAccessibilityBackend {
    a11y_conn: Option<zbus::Connection>,
    session_conn: Option<zbus::Connection>,
    runtime: tokio::runtime::Handle,
    mapper: InputCoordinateMapper,
    cached_nodes: Arc<RwLock<Vec<UiNode>>>,
    cached_targets: Arc<RwLock<HashMap<String, CachedNodeTarget>>>,
    cached_active_app: Arc<RwLock<Option<ActiveApp>>>,
    a11y_disabled_reason: Arc<RwLock<Option<String>>>,
    stop_flag: Arc<std::sync::atomic::AtomicBool>,
}

#[cfg(feature = "atspi")]
impl AtSpiAccessibilityBackend {
    /// Connects to the AT-SPI2 accessibility bus via `org.a11y.Bus` (`GetAddress`)
    /// and starts a background tree refresher.
    pub async fn connect(resolution: Resolution) -> Result<Self> {
        let session_conn = zbus::Connection::session().await.ok();
        let is_enabled = match session_conn.as_ref() {
            Some(session) => query_atspi_is_enabled_on_session(session).await.ok(),
            None => None,
        };
        let a11y_conn = match session_conn.as_ref() {
            Some(session) => connect_atspi_bus_on_session(session).await?,
            None => connect_atspi_bus().await?,
        };
        let reason = atspi_unavailable_reason(true, is_enabled);
        Ok(Self::from_connection(
            Some(a11y_conn),
            session_conn,
            resolution,
            reason,
        ))
    }

    /// Connects to AT-SPI2 if available, or returns a gracefully degraded instance
    /// that still reports active windows via compositor IPC without failing startup.
    pub async fn connect_or_degraded(resolution: Resolution) -> Self {
        let session_conn = zbus::Connection::session().await.ok();
        let is_enabled = match session_conn.as_ref() {
            Some(session) => query_atspi_is_enabled_on_session(session).await.ok(),
            None => None,
        };
        if is_enabled == Some(false) {
            tracing::warn!(
                "AT-SPI2 desktop accessibility is disabled (org.a11y.Status.IsEnabled=false); \
                 most GUI toolkits will not expose UI trees until desktop accessibility is enabled"
            );
        }
        let connect_result = match session_conn.as_ref() {
            Some(session) => connect_atspi_bus_on_session(session).await,
            None => connect_atspi_bus().await,
        };
        match connect_result {
            Ok(conn) => {
                tracing::info!("AT-SPI2 accessibility bus connected");
                let reason = atspi_unavailable_reason(true, is_enabled);
                Self::from_connection(Some(conn), session_conn, resolution, reason)
            }
            Err(err) => {
                tracing::warn!(%err, "AT-SPI2 bus unavailable; continuing with degraded accessibility");
                let reason = atspi_unavailable_reason(false, is_enabled);
                Self::from_connection(None, session_conn, resolution, reason)
            }
        }
    }

    fn from_connection(
        a11y_conn: Option<zbus::Connection>,
        session_conn: Option<zbus::Connection>,
        resolution: Resolution,
        initial_disabled_reason: Option<String>,
    ) -> Self {
        let runtime = tokio::runtime::Handle::current();
        let mapper = InputCoordinateMapper::new(resolution, 1.0);
        let cached_nodes = Arc::new(RwLock::new(Vec::new()));
        let cached_targets = Arc::new(RwLock::new(HashMap::new()));
        let cached_active_app = Arc::new(RwLock::new(detect_active_app()));
        let a11y_disabled_reason = Arc::new(RwLock::new(initial_disabled_reason));
        let stop_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));

        if let Some(ref conn) = a11y_conn {
            let conn_bg = conn.clone();
            let mut session_bg = session_conn.clone();
            let nodes_bg = Arc::clone(&cached_nodes);
            let targets_bg = Arc::clone(&cached_targets);
            let app_bg = Arc::clone(&cached_active_app);
            let reason_bg = Arc::clone(&a11y_disabled_reason);
            let stop_bg = Arc::clone(&stop_flag);
            runtime.spawn(async move {
                let mut ticker = tokio::time::interval(Duration::from_millis(750));
                let mut last_status_check: Option<Instant> = None;
                loop {
                    ticker.tick().await;
                    if stop_bg.load(std::sync::atomic::Ordering::Relaxed) {
                        break;
                    }
                    let active = detect_active_app();
                    if let Ok(traversal) =
                        traverse_atspi_tree(&conn_bg, mapper, 120, active.as_ref()).await
                    {
                        let nodes_empty = traversal.nodes.is_empty();
                        let resolved_active = active.or(traversal.active_app);
                        if let Ok(mut g) = app_bg.write() {
                            *g = resolved_active;
                        }
                        if let Ok(mut g) = nodes_bg.write() {
                            *g = traversal.nodes;
                        }
                        if let Ok(mut g) = targets_bg.write() {
                            *g = traversal.targets;
                        }
                        if !nodes_empty
                            || last_status_check
                                .is_none_or(|t| t.elapsed() >= ATSPI_STATUS_RECHECK_INTERVAL)
                        {
                            update_disabled_reason(nodes_empty, &mut session_bg, &reason_bg).await;
                            if nodes_empty {
                                last_status_check = Some(Instant::now());
                            }
                        }
                    } else if active.is_some() {
                        if let Ok(mut g) = app_bg.write() {
                            *g = active;
                        }
                    }
                }
            });
        }

        Self {
            a11y_conn,
            session_conn,
            runtime,
            mapper,
            cached_nodes,
            cached_targets,
            cached_active_app,
            a11y_disabled_reason,
            stop_flag,
        }
    }

    pub fn is_connected(&self) -> bool {
        self.a11y_conn.is_some()
    }
}

#[cfg(feature = "atspi")]
impl Drop for AtSpiAccessibilityBackend {
    fn drop(&mut self) {
        self.stop_flag
            .store(true, std::sync::atomic::Ordering::Relaxed);
    }
}

#[cfg(feature = "atspi")]
impl AccessibilityBackend for AtSpiAccessibilityBackend {
    fn query_ui_tree(&self, max_nodes: usize) -> Result<Vec<UiNode>> {
        let cached = self
            .cached_nodes
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();
        if !cached.is_empty() {
            return Ok(cached.into_iter().take(max_nodes).collect());
        }

        // On-demand refresh if cache is empty and we have an AT-SPI2 connection.
        if let Some(ref conn) = self.a11y_conn {
            let conn = conn.clone();
            let mut session = self.session_conn.clone();
            let mapper = self.mapper;
            let active = detect_active_app();
            let active_for_store = active.clone();
            let nodes_store = Arc::clone(&self.cached_nodes);
            let targets_store = Arc::clone(&self.cached_targets);
            let app_store = Arc::clone(&self.cached_active_app);
            let reason_store = Arc::clone(&self.a11y_disabled_reason);
            let handle = self.runtime.clone();
            let fetched = tokio::task::block_in_place(|| {
                handle.block_on(async move {
                    let result = tokio::time::timeout(
                        Duration::from_millis(800),
                        traverse_atspi_tree(&conn, mapper, max_nodes.max(1), active.as_ref()),
                    )
                    .await;
                    let nodes_empty = match &result {
                        Ok(Ok(traversal)) => traversal.nodes.is_empty(),
                        _ => true,
                    };
                    let _ = tokio::time::timeout(
                        Duration::from_millis(200),
                        update_disabled_reason(nodes_empty, &mut session, &reason_store),
                    )
                    .await;
                    result
                })
            });
            if let Ok(Ok(traversal)) = fetched {
                if let Ok(mut g) = app_store.write() {
                    *g = active_for_store.or(traversal.active_app);
                }
                if let Ok(mut g) = nodes_store.write() {
                    *g = traversal.nodes.clone();
                }
                if let Ok(mut g) = targets_store.write() {
                    *g = traversal.targets;
                }
                return Ok(traversal.nodes.into_iter().take(max_nodes).collect());
            }
        }

        Ok(Vec::new())
    }

    fn active_app(&self) -> Option<ActiveApp> {
        detect_active_app().or_else(|| {
            self.cached_active_app
                .read()
                .ok()
                .and_then(|g| g.clone())
        })
    }

    fn ui_tree_unavailable_reason(&self) -> Option<String> {
        if self.a11y_conn.is_none() {
            return self
                .a11y_disabled_reason
                .read()
                .ok()
                .and_then(|g| g.clone())
                .or_else(|| Some(ATSPI_DISCONNECTED_REASON.to_string()));
        }
        self.a11y_disabled_reason
            .read()
            .ok()
            .and_then(|g| g.clone())
    }

    fn perform_action(&self, node_ref: &str, action: &str, text: Option<&str>) -> Result<()> {
        let Some(ref conn) = self.a11y_conn else {
            anyhow::bail!("AT-SPI2 accessibility bus is not connected");
        };
        let target = self
            .cached_targets
            .read()
            .ok()
            .and_then(|m| m.get(node_ref).cloned())
            .ok_or_else(|| anyhow::anyhow!("AT-SPI2 node {node_ref} not found in cache"))?;

        let conn = conn.clone();
        let action_str = action.to_ascii_lowercase();
        let text_owned = text.map(|s| s.to_string());
        let handle = self.runtime.clone();

        tokio::task::block_in_place(|| {
            handle.block_on(async move {
                match action_str.as_str() {
                    "click" | "press" | "activate" => {
                        let proxy = zbus::Proxy::new(
                            &conn,
                            target.bus_name.as_str(),
                            target.object_path.as_str(),
                            "org.a11y.atspi.Action",
                        )
                        .await?;
                        let _: bool = proxy.call("DoAction", &(0i32,)).await?;
                    }
                    "focus" => {
                        let proxy = zbus::Proxy::new(
                            &conn,
                            target.bus_name.as_str(),
                            target.object_path.as_str(),
                            "org.a11y.atspi.Component",
                        )
                        .await?;
                        let _: bool = proxy.call("GrabFocus", &()).await?;
                    }
                    "set_text" | "clear_text" => {
                        let proxy = zbus::Proxy::new(
                            &conn,
                            target.bus_name.as_str(),
                            target.object_path.as_str(),
                            "org.a11y.atspi.EditableText",
                        )
                        .await?;
                        let content = if action_str == "clear_text" {
                            String::new()
                        } else {
                            text_owned.unwrap_or_default()
                        };
                        let _: bool = proxy.call("SetTextContents", &(content,)).await?;
                    }
                    other => {
                        anyhow::bail!("unsupported AT-SPI2 action: {other}");
                    }
                }
                Ok(())
            })
        })
    }
}

#[cfg(feature = "atspi")]
async fn query_atspi_is_enabled_on_session(session: &zbus::Connection) -> Result<bool> {
    let status_proxy = role_proxy(
        session,
        "org.a11y.Bus",
        "/org/a11y/bus",
        "org.a11y.Status",
    )
    .await?;
    let enabled: bool = status_proxy.get_property("IsEnabled").await?;
    Ok(enabled)
}

/// Queries `org.a11y.Status.IsEnabled` on the session bus.
#[cfg(feature = "atspi")]
pub async fn query_atspi_is_enabled() -> Result<bool> {
    let session = zbus::Connection::session().await?;
    query_atspi_is_enabled_on_session(&session).await
}

#[cfg(feature = "atspi")]
async fn update_disabled_reason(
    nodes_empty: bool,
    session_conn: &mut Option<zbus::Connection>,
    reason_store: &Arc<RwLock<Option<String>>>,
) {
    if !nodes_empty {
        if let Ok(mut g) = reason_store.write() {
            *g = None;
        }
        return;
    }
    if session_conn.is_none() {
        *session_conn = zbus::Connection::session().await.ok();
    }
    let query_result = match session_conn.as_ref() {
        Some(session) => query_atspi_is_enabled_on_session(session).await,
        None => Err(anyhow::anyhow!("D-Bus session bus unavailable")),
    };
    match query_result {
        Ok(false) => {
            if let Ok(mut g) = reason_store.write() {
                *g = Some(ATSPI_DISABLED_REASON.to_string());
            }
        }
        Ok(true) => {
            if let Ok(mut g) = reason_store.write() {
                *g = None;
            }
        }
        Err(err) => {
            // Drop cached session connection so a future check can reconnect if D-Bus restarted.
            *session_conn = None;
            tracing::debug!(%err, "failed to query org.a11y.Status.IsEnabled");
        }
    }
}

#[cfg(feature = "atspi")]
async fn query_dbus_connection_pid(conn: &zbus::Connection, bus_name: &str) -> Option<u32> {
    let dbus_proxy = role_proxy(
        conn,
        "org.freedesktop.DBus",
        "/org/freedesktop/DBus",
        "org.freedesktop.DBus",
    )
    .await
    .ok()?;
    let pid: u32 = dbus_proxy
        .call("GetConnectionUnixProcessID", &(bus_name,))
        .await
        .ok()?;
    (pid > 0).then_some(pid)
}

#[cfg(feature = "atspi")]
async fn connect_atspi_bus_on_session(session: &zbus::Connection) -> Result<zbus::Connection> {
    let bus_proxy = zbus::Proxy::new(
        session,
        "org.a11y.Bus",
        "/org/a11y/bus",
        "org.a11y.Bus",
    )
    .await?;
    let addr: String = bus_proxy.call("GetAddress", &()).await?;
    if addr.trim().is_empty() {
        anyhow::bail!("org.a11y.Bus.GetAddress returned empty address (AT-SPI2 disabled)");
    }
    let a11y_conn = zbus::connection::Builder::address(addr.as_str())?
        .build()
        .await?;
    Ok(a11y_conn)
}

/// Resolves the AT-SPI2 bus address via `org.a11y.Bus.GetAddress` on the session bus
/// and connects to it.
#[cfg(feature = "atspi")]
pub async fn connect_atspi_bus() -> Result<zbus::Connection> {
    let session = zbus::Connection::session().await?;
    connect_atspi_bus_on_session(&session).await
}

#[cfg(feature = "atspi")]
async fn traverse_atspi_tree(
    conn: &zbus::Connection,
    mapper: InputCoordinateMapper,
    max_nodes: usize,
    active_app: Option<&ActiveApp>,
) -> Result<AtspiTraversalResult> {
    let registry = role_proxy(
        conn,
        "org.a11y.atspi.Registry",
        "/org/a11y/atspi/accessible/root",
        "org.a11y.atspi.Accessible",
    )
    .await?;

    let app_count: i32 = registry.get_property("ChildCount").await.unwrap_or(0);
    if app_count <= 0 {
        return Ok(AtspiTraversalResult {
            nodes: Vec::new(),
            targets: HashMap::new(),
            active_app: None,
        });
    }

    // Collect top-level applications and prefer the active application when identifiable.
    let mut apps: Vec<(String, String, bool)> = Vec::new();
    let mut window_candidates: Vec<AtspiWindowCandidate> = Vec::new();
    let probe_started = Instant::now();
    let mut found_active_window = false;

    for idx in 0..app_count.min(64) {
        let Ok((bus_name, path)): Result<(String, zbus::zvariant::OwnedObjectPath), _> =
            registry.call("GetChildAtIndex", &(idx,)).await
        else {
            continue;
        };
        if bus_name.is_empty() || path.as_str().is_empty() {
            continue;
        }
        let app_proxy = match role_proxy(
            conn,
            bus_name.as_str(),
            path.as_str(),
            "org.a11y.atspi.Accessible",
        )
        .await
        {
            Ok(p) => p,
            Err(_) => continue,
        };
        let app_name: String = app_proxy.get_property("Name").await.unwrap_or_default();
        let is_preferred = active_app
            .and_then(|a| a.app_id.as_deref().or(a.title.as_deref()))
            .is_some_and(|needle| {
                !app_name.is_empty()
                    && (app_name.eq_ignore_ascii_case(needle)
                        || needle.to_ascii_lowercase().contains(&app_name.to_ascii_lowercase()))
            });
        let app_index = apps.len();
        apps.push((bus_name.clone(), path.to_string(), is_preferred));

        if active_app.is_none()
            && !found_active_window
            && probe_started.elapsed() < ATSPI_ACTIVE_PROBE_BUDGET
        {
            let child_count: i32 = app_proxy.get_property("ChildCount").await.unwrap_or(0);
            for child_idx in 0..child_count.min(MAX_TOPLEVEL_CHILDREN_PER_APP) {
                if probe_started.elapsed() >= ATSPI_ACTIVE_PROBE_BUDGET {
                    break;
                }
                let Ok((win_bus, win_path)): Result<(String, zbus::zvariant::OwnedObjectPath), _> =
                    app_proxy.call("GetChildAtIndex", &(child_idx,)).await
                else {
                    continue;
                };
                if win_bus.is_empty() || win_path.as_str().is_empty() {
                    continue;
                }
                let Ok(win_proxy) = role_proxy(
                    conn,
                    win_bus.as_str(),
                    win_path.as_str(),
                    "org.a11y.atspi.Accessible",
                )
                .await
                else {
                    continue;
                };
                let role: String = win_proxy.call("GetRoleName", &()).await.unwrap_or_default();
                if !is_atspi_toplevel_window_role(&role) {
                    continue;
                }
                let states: Vec<u32> = win_proxy.call("GetState", &()).await.unwrap_or_default();
                let is_active = atspi_states::has_state(&states, atspi_states::ACTIVE);
                let is_focused = atspi_states::has_state(&states, atspi_states::FOCUSED);
                if is_active || is_focused {
                    let window_name: String =
                        win_proxy.get_property("Name").await.unwrap_or_default();
                    let has_identity =
                        !app_name.trim().is_empty() || !window_name.trim().is_empty();
                    window_candidates.push(AtspiWindowCandidate {
                        app_index,
                        bus_name: win_bus,
                        app_name: app_name.clone(),
                        window_name,
                        is_active,
                        is_focused,
                    });
                    if is_active && has_identity {
                        found_active_window = true;
                        break;
                    }
                }
            }
        }
    }

    let detected_active_app = if active_app.is_none() {
        if let Some(winner) = select_atspi_active_candidate(&window_candidates) {
            if let Some(entry) = apps.get_mut(winner.app_index) {
                entry.2 = true;
            }
            let pid = query_dbus_connection_pid(conn, &winner.bus_name).await;
            build_atspi_active_app(&winner.app_name, &winner.window_name, pid)
        } else {
            None
        }
    } else {
        None
    };

    // Put preferred active app(s) first so bounded traversal captures focused UI first.
    apps.sort_by_key(|a| !a.2);

    let mut nodes = Vec::new();
    let mut targets = HashMap::new();

    for (bus_name, path, _) in apps {
        if nodes.len() >= max_nodes {
            break;
        }
        walk_accessible_bfs(
            conn,
            &bus_name,
            &path,
            mapper,
            max_nodes,
            &mut nodes,
            &mut targets,
        )
        .await;
    }

    Ok(AtspiTraversalResult {
        nodes,
        targets,
        active_app: detected_active_app,
    })
}

#[cfg(feature = "atspi")]
async fn walk_accessible_bfs(
    conn: &zbus::Connection,
    root_bus: &str,
    root_path: &str,
    mapper: InputCoordinateMapper,
    max_nodes: usize,
    nodes: &mut Vec<UiNode>,
    targets: &mut HashMap<String, CachedNodeTarget>,
) {
    use std::collections::VecDeque;

    let mut queue: VecDeque<(String, String, u32)> = VecDeque::new();
    queue.push_back((root_bus.to_string(), root_path.to_string(), 0));

    while let Some((bus_name, obj_path, depth)) = queue.pop_front() {
        if nodes.len() >= max_nodes || depth > MAX_TRAVERSAL_DEPTH {
            continue;
        }

        let Ok(acc_proxy) = role_proxy(
            conn,
            bus_name.as_str(),
            obj_path.as_str(),
            "org.a11y.atspi.Accessible",
        )
        .await
        else {
            continue;
        };

        let name: String = acc_proxy.get_property("Name").await.unwrap_or_default();
        let description: String = acc_proxy
            .get_property("Description")
            .await
            .unwrap_or_default();
        let role: String = acc_proxy
            .call("GetRoleName", &())
            .await
            .unwrap_or_else(|_| "unknown".to_string());
        let states: Vec<u32> = acc_proxy.call("GetState", &()).await.unwrap_or_default();

        let visible = atspi_states::has_state(&states, atspi_states::VISIBLE)
            || atspi_states::has_state(&states, atspi_states::SHOWING);
        let enabled = atspi_states::has_state(&states, atspi_states::ENABLED)
            || atspi_states::has_state(&states, atspi_states::SENSITIVE);
        let focused = atspi_states::has_state(&states, atspi_states::FOCUSED)
            || atspi_states::has_state(&states, atspi_states::ACTIVE);
        let focusable = atspi_states::has_state(&states, atspi_states::FOCUSABLE);
        let editable = atspi_states::has_state(&states, atspi_states::EDITABLE);
        let checked = atspi_states::has_state(&states, atspi_states::CHECKED);
        let checkable = atspi_states::has_state(&states, atspi_states::CHECKABLE);
        let selected = atspi_states::has_state(&states, atspi_states::SELECTED);

        // Query screen extents via org.a11y.atspi.Component.GetExtents(0 = ATSPI_COORD_TYPE_SCREEN)
        let bounds = if let Ok(comp_proxy) = role_proxy(
            conn,
            bus_name.as_str(),
            obj_path.as_str(),
            "org.a11y.atspi.Component",
        )
        .await
        {
            if let Ok((x, y, w, h)) = comp_proxy
                .call::<_, _, (i32, i32, i32, i32)>("GetExtents", &(0u32,))
                .await
            {
                if w > 0 && h > 0 {
                    Some(mapper.pixel_bounds_to_normalized(
                        x as f64,
                        y as f64,
                        (x + w) as f64,
                        (y + h) as f64,
                    ))
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        };

        let interactive = focusable
            || editable
            || checkable
            || matches!(
                role.as_str(),
                "push button"
                    | "toggle button"
                    | "check box"
                    | "radio button"
                    | "menu item"
                    | "text"
                    | "entry"
                    | "password text"
                    | "link"
                    | "combo box"
                    | "page tab"
                    | "slider"
            );

        if depth > 0 && visible && (!name.is_empty() || interactive) {
            if let Some(norm_bounds) = bounds {
                let ref_id = format!("#{}", nodes.len() + 1);
                targets.insert(
                    ref_id.clone(),
                    CachedNodeTarget {
                        bus_name: bus_name.clone(),
                        object_path: obj_path.clone(),
                    },
                );
                nodes.push(UiNode {
                    node_ref: ref_id,
                    role: normalize_atspi_role(&role),
                    label: (!name.is_empty()).then_some(name),
                    value: None,
                    content_description: (!description.is_empty()).then_some(description),
                    resource_id: None,
                    package_name: None,
                    bounds: norm_bounds,
                    interactive,
                    enabled: Some(enabled),
                    focused: Some(focused),
                    checked: checkable.then_some(checked),
                    checkable: checkable.then_some(true),
                    editable: Some(editable),
                    scrollable: Some(role.contains("scroll")),
                    selected: Some(selected),
                    password: role.contains("password").then_some(true),
                    depth: Some(depth),
                    actions: interactive.then(|| {
                        let mut acts = vec!["click".to_string(), "focus".to_string()];
                        if editable {
                            acts.push("set_text".to_string());
                        }
                        acts
                    }),
                });
            }
        }

        if depth < MAX_TRAVERSAL_DEPTH && nodes.len() < max_nodes {
            let child_count: i32 = acc_proxy.get_property("ChildCount").await.unwrap_or(0);
            for i in 0..child_count.min(64) {
                if let Ok((cbus, cpath)) = acc_proxy
                    .call::<_, _, (String, zbus::zvariant::OwnedObjectPath)>(
                        "GetChildAtIndex",
                        &(i,),
                    )
                    .await
                {
                    if !cbus.is_empty() && !cpath.as_str().is_empty() {
                        queue.push_back((cbus, cpath.to_string(), depth + 1));
                    }
                }
            }
        }
    }
}

#[cfg(feature = "atspi")]
fn normalize_atspi_role(role: &str) -> String {
    match role {
        "push button" | "toggle button" => "button".to_string(),
        "text" | "entry" | "password text" => "textbox".to_string(),
        "check box" => "checkbox".to_string(),
        "radio button" => "radio".to_string(),
        "combo box" => "combobox".to_string(),
        "page tab" => "tab".to_string(),
        "menu item" => "menuitem".to_string(),
        other => other.to_string(),
    }
}

#[cfg(not(feature = "atspi"))]
pub struct AtSpiAccessibilityBackend;

#[cfg(not(feature = "atspi"))]
impl AtSpiAccessibilityBackend {
    pub async fn connect(_resolution: Resolution) -> Result<Self> {
        anyhow::bail!(
            "atspi accessibility backend is not compiled in; rebuild with `--features atspi`"
        )
    }

    pub async fn connect_or_degraded(_resolution: Resolution) -> Self {
        Self
    }

    pub fn is_connected(&self) -> bool {
        false
    }
}

#[cfg(not(feature = "atspi"))]
impl AccessibilityBackend for AtSpiAccessibilityBackend {
    fn query_ui_tree(&self, _max_nodes: usize) -> Result<Vec<UiNode>> {
        Ok(Vec::new())
    }

    fn active_app(&self) -> Option<ActiveApp> {
        detect_active_app()
    }

    fn perform_action(&self, _node_ref: &str, _action: &str, _text: Option<&str>) -> Result<()> {
        anyhow::bail!("atspi accessibility backend is not compiled in")
    }

    fn ui_tree_unavailable_reason(&self) -> Option<String> {
        Some("atspi accessibility backend is not compiled in".to_string())
    }
}

/// Ensures `NormalizedBounds` import is used even when `atspi` feature is disabled.
#[allow(dead_code)]
fn _bounds_marker(_: Option<NormalizedBounds>) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_atspi_toplevel_window_roles() {
        for role in ["frame", "Frame", "window", "dialog", "alert", "application"] {
            assert!(is_atspi_toplevel_window_role(role), "expected {role}");
        }
        for role in ["panel", "push button", "label", "menu item", "unknown"] {
            assert!(!is_atspi_toplevel_window_role(role), "unexpected {role}");
        }
    }

    #[test]
    fn selects_active_window_over_focused_and_skips_nameless() {
        let candidates = vec![
            AtspiWindowCandidate {
                app_index: 0,
                bus_name: ":1.10".into(),
                app_name: String::new(),
                window_name: String::new(),
                is_active: true,
                is_focused: false,
            },
            AtspiWindowCandidate {
                app_index: 1,
                bus_name: ":1.11".into(),
                app_name: "plasmashell".into(),
                window_name: "Desktop".into(),
                is_active: false,
                is_focused: true,
            },
            AtspiWindowCandidate {
                app_index: 2,
                bus_name: ":1.12".into(),
                app_name: "dolphin".into(),
                window_name: "Home — Dolphin".into(),
                is_active: true,
                is_focused: false,
            },
        ];

        let winner = select_atspi_active_candidate(&candidates).expect("should select active app");
        assert_eq!(winner.app_index, 2);
        assert_eq!(winner.app_name, "dolphin");

        let focused_only = vec![candidates[1].clone()];
        let fallback =
            select_atspi_active_candidate(&focused_only).expect("should fall back to focused");
        assert_eq!(fallback.app_name, "plasmashell");
    }

    #[test]
    fn builds_atspi_active_app_with_title_and_pid_fallbacks() {
        let full = build_atspi_active_app("dolphin", "Home — Dolphin", Some(1234))
            .expect("should build full app");
        assert_eq!(full.app_id.as_deref(), Some("dolphin"));
        assert_eq!(full.package_name.as_deref(), Some("dolphin"));
        assert_eq!(full.title.as_deref(), Some("Home — Dolphin"));
        assert_eq!(full.pid, Some(1234));
        assert_eq!(full.window_id, None);

        let app_name_only = build_atspi_active_app("firefox", "   ", Some(0))
            .expect("should fall back to app name for title");
        assert_eq!(app_name_only.app_id.as_deref(), Some("firefox"));
        assert_eq!(app_name_only.title.as_deref(), Some("firefox"));
        assert_eq!(app_name_only.pid, None);

        let title_only = build_atspi_active_app("", "Settings", Some(99))
            .expect("should build title-only app");
        assert_eq!(title_only.app_id, None);
        assert_eq!(title_only.title.as_deref(), Some("Settings"));
        assert_eq!(title_only.pid, Some(99));

        assert_eq!(build_atspi_active_app("", "  ", Some(99)), None);

        let long_app = "a".repeat(300);
        let long_title = "字".repeat(600);
        let clamped = build_atspi_active_app(&long_app, &long_title, Some(77))
            .expect("should truncate long fields safely");
        assert_eq!(
            clamped.app_id.as_deref().map(|s| s.chars().count()),
            Some(MAX_ACTIVE_APP_ID_CHARS)
        );
        assert_eq!(
            clamped.title.as_deref().map(|s| s.chars().count()),
            Some(MAX_ACTIVE_APP_TITLE_CHARS)
        );
    }

    #[test]
    fn formats_atspi_unavailable_reason() {
        assert_eq!(
            atspi_unavailable_reason(true, Some(false)).as_deref(),
            Some(ATSPI_DISABLED_REASON)
        );
        assert_eq!(
            atspi_unavailable_reason(false, Some(false)).as_deref(),
            Some(ATSPI_DISABLED_REASON)
        );
        assert_eq!(
            atspi_unavailable_reason(false, Some(true)).as_deref(),
            Some(ATSPI_DISCONNECTED_REASON)
        );
        assert_eq!(
            atspi_unavailable_reason(false, None).as_deref(),
            Some(ATSPI_DISCONNECTED_REASON)
        );
        assert_eq!(atspi_unavailable_reason(true, Some(true)), None);
        assert_eq!(atspi_unavailable_reason(true, None), None);
    }
}
