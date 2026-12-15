//! Persistent storage for Wayland XDG Desktop Portal `restore_token`
//! (`~/.local/share/tsukaima-agent/portal-token.json`).

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredPortalToken {
    pub restore_token: String,
    pub saved_at_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compositor: Option<String>,
}

#[derive(Debug, Clone)]
pub struct PortalTokenStore {
    path: PathBuf,
}

impl PortalTokenStore {
    pub fn default_path() -> PathBuf {
        let base = std::env::var_os("XDG_DATA_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local").join("share"))
            })
            .unwrap_or_else(|| PathBuf::from("/tmp"));
        base.join("tsukaima-agent").join("portal-token.json")
    }

    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub fn with_default_path() -> Self {
        Self::new(Self::default_path())
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn load(&self) -> Result<Option<StoredPortalToken>> {
        if !self.path.exists() {
            return Ok(None);
        }
        let raw = std::fs::read_to_string(&self.path)
            .with_context(|| format!("failed to read portal token at {}", self.path.display()))?;
        let parsed: StoredPortalToken = serde_json::from_str(&raw)
            .with_context(|| format!("invalid portal token JSON at {}", self.path.display()))?;
        if parsed.restore_token.trim().is_empty() {
            return Ok(None);
        }
        Ok(Some(parsed))
    }

    pub fn save(&self, token: &StoredPortalToken) -> Result<()> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent).with_context(|| {
                format!("failed to create portal token dir {}", parent.display())
            })?;
        }
        let json = serde_json::to_string_pretty(token)?;
        let tmp_path = self.path.with_extension("json.tmp");
        std::fs::write(&tmp_path, json.as_bytes())
            .with_context(|| format!("failed to write temp token {}", tmp_path.display()))?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600));
        }

        std::fs::rename(&tmp_path, &self.path).with_context(|| {
            format!(
                "failed to atomically replace portal token at {}",
                self.path.display()
            )
        })?;
        Ok(())
    }

    pub fn clear(&self) -> Result<()> {
        if self.path.exists() {
            std::fs::remove_file(&self.path)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portal_token_store_roundtrip_and_clear() {
        let dir = std::env::temp_dir().join(format!(
            "tsukaima-portal-token-test-{}",
            std::process::id()
        ));
        let path = dir.join("portal-token.json");
        let store = PortalTokenStore::new(&path);
        let _ = store.clear();

        assert!(store.load().unwrap().is_none());

        let token = StoredPortalToken {
            restore_token: "fake-restore-token".into(),
            saved_at_ms: 1_765_820_000_000,
            compositor: Some("gnome-shell".into()),
        };
        store.save(&token).unwrap();

        let loaded = store.load().unwrap().expect("token should exist");
        assert_eq!(loaded, token);

        store.clear().unwrap();
        assert!(store.load().unwrap().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
