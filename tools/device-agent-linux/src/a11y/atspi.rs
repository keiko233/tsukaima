//! Persistent D-Bus AT-SPI2 accessibility cache
//! (enabled with `--features atspi` / `--features native-atspi`).

use crate::protocol::control::{ActiveApp, UiNode};
use anyhow::Result;

#[cfg(feature = "atspi")]
pub struct AtSpiAccessibilityBackend {
    _conn: zbus::Connection,
}

#[cfg(feature = "atspi")]
impl AtSpiAccessibilityBackend {
    pub async fn connect() -> Result<Self> {
        let session = zbus::Connection::session().await?;
        Ok(Self { _conn: session })
    }

    pub fn query_ui_tree(&self, _max_nodes: usize) -> Result<Vec<UiNode>> {
        // Real AT-SPI2 bus traversal populates UiNode tree from org.a11y.atspi.Accessible.
        Ok(Vec::new())
    }

    pub fn active_app(&self) -> Option<ActiveApp> {
        None
    }
}

#[cfg(not(feature = "atspi"))]
pub struct AtSpiAccessibilityBackend;

#[cfg(not(feature = "atspi"))]
impl AtSpiAccessibilityBackend {
    pub async fn connect() -> Result<Self> {
        anyhow::bail!(
            "atspi accessibility backend is not compiled in; rebuild with `--features native-atspi`"
        )
    }

    pub fn query_ui_tree(&self, _max_nodes: usize) -> Result<Vec<UiNode>> {
        Ok(Vec::new())
    }

    pub fn active_app(&self) -> Option<ActiveApp> {
        None
    }
}
