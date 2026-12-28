pub mod active_window;
pub mod atspi;
pub mod toplevel_privacy;

use crate::protocol::control::{ActiveApp, NormalizedBounds, UiNode};
use anyhow::Result;
use std::sync::Mutex;

pub trait AccessibilityBackend: Send + Sync {
    fn query_ui_tree(&self, max_nodes: usize) -> Result<Vec<UiNode>>;
    fn active_app(&self) -> Option<ActiveApp>;
    fn perform_action(&self, node_ref: &str, action: &str, text: Option<&str>) -> Result<()>;
    fn ui_tree_unavailable_reason(&self) -> Option<String> {
        None
    }
}

/// Graceful fallback accessibility backend when AT-SPI2 is unavailable;
/// still reports the focused window via compositor IPC.
pub struct NoopAccessibilityBackend;

impl AccessibilityBackend for NoopAccessibilityBackend {
    fn query_ui_tree(&self, _max_nodes: usize) -> Result<Vec<UiNode>> {
        Ok(Vec::new())
    }

    fn active_app(&self) -> Option<ActiveApp> {
        active_window::detect_active_app()
    }

    fn perform_action(&self, node_ref: &str, _action: &str, _text: Option<&str>) -> Result<()> {
        anyhow::bail!("accessibility backend unavailable; cannot perform action on {node_ref}")
    }
}

pub struct MockAccessibilityBackend {
    nodes: Mutex<Vec<UiNode>>,
    active_app: Mutex<Option<ActiveApp>>,
    unavailable_reason: Mutex<Option<String>>,
}

impl Default for MockAccessibilityBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl MockAccessibilityBackend {
    pub fn new() -> Self {
        let default_nodes = vec![
            UiNode {
                node_ref: "#1".into(),
                role: "button".into(),
                label: Some("Continue".into()),
                value: None,
                content_description: Some("Primary action button".into()),
                resource_id: Some("btn_continue".into()),
                package_name: Some("dev.tsukaima.mock".into()),
                bounds: NormalizedBounds {
                    x: 400.0,
                    y: 450.0,
                    width: 200.0,
                    height: 80.0,
                },
                interactive: true,
                enabled: Some(true),
                focused: Some(false),
                checked: None,
                checkable: None,
                editable: Some(false),
                scrollable: Some(false),
                selected: Some(false),
                password: None,
                depth: Some(1),
                actions: Some(vec!["click".into(), "focus".into()]),
            },
            UiNode {
                node_ref: "#2".into(),
                role: "textbox".into(),
                label: Some("Search".into()),
                value: Some("Ready".into()),
                content_description: None,
                resource_id: Some("input_search".into()),
                package_name: Some("dev.tsukaima.mock".into()),
                bounds: NormalizedBounds {
                    x: 100.0,
                    y: 100.0,
                    width: 400.0,
                    height: 60.0,
                },
                interactive: true,
                enabled: Some(true),
                focused: Some(true),
                checked: None,
                checkable: None,
                editable: Some(true),
                scrollable: Some(false),
                selected: Some(false),
                password: None,
                depth: Some(1),
                actions: Some(vec!["click".into(), "focus".into(), "set_text".into()]),
            },
        ];

        Self {
            nodes: Mutex::new(default_nodes),
            active_app: Mutex::new(Some(ActiveApp {
                app_id: Some("dev.tsukaima.mock".into()),
                title: Some("Tsukaima Mock App".into()),
                pid: Some(std::process::id()),
                window_id: Some("mock-win-1".into()),
                package_name: None,
            })),
            unavailable_reason: Mutex::new(None),
        }
    }

    pub fn set_nodes(&self, nodes: Vec<UiNode>) {
        if let Ok(mut g) = self.nodes.lock() {
            *g = nodes;
        }
    }

    pub fn set_active_app(&self, app: Option<ActiveApp>) {
        if let Ok(mut g) = self.active_app.lock() {
            *g = app;
        }
    }

    pub fn set_unavailable_reason(&self, reason: Option<String>) {
        if let Ok(mut g) = self.unavailable_reason.lock() {
            *g = reason;
        }
    }
}

impl AccessibilityBackend for MockAccessibilityBackend {
    fn query_ui_tree(&self, max_nodes: usize) -> Result<Vec<UiNode>> {
        let nodes = self.nodes.lock().map(|g| g.clone()).unwrap_or_default();
        Ok(nodes.into_iter().take(max_nodes).collect())
    }

    fn active_app(&self) -> Option<ActiveApp> {
        self.active_app.lock().ok().and_then(|g| g.clone())
    }

    fn ui_tree_unavailable_reason(&self) -> Option<String> {
        self.unavailable_reason.lock().ok().and_then(|g| g.clone())
    }

    fn perform_action(&self, node_ref: &str, action: &str, text: Option<&str>) -> Result<()> {
        if let Ok(mut nodes) = self.nodes.lock() {
            if let Some(node) = nodes.iter_mut().find(|n| n.node_ref == node_ref) {
                match action {
                    "set_text" => {
                        node.value = text.map(|s| s.to_string());
                    }
                    "clear_text" => {
                        node.value = Some(String::new());
                    }
                    "focus" => {
                        node.focused = Some(true);
                    }
                    _ => {}
                }
                return Ok(());
            }
        }
        anyhow::bail!("UI node {node_ref} not found")
    }
}
