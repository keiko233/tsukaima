//! XDG Desktop Portal ScreenCast + PipeWire capture backend
//! (enabled with `--features wayland-portal` / `--features native-wayland`).

use crate::capture::ring_buffer::FrameRingBuffer;
use crate::protocol::control::Resolution;
use crate::storage::portal_token::PortalTokenStore;
use anyhow::Result;
use std::sync::Arc;

#[cfg(feature = "wayland-portal")]
pub struct WaylandPortalCapture {
    ring: Arc<FrameRingBuffer>,
    resolution: Resolution,
    _token_store: PortalTokenStore,
}

#[cfg(feature = "wayland-portal")]
impl WaylandPortalCapture {
    /// Initializes an XDG ScreenCast + RemoteDesktop portal session, reusing any
    /// stored `restore_token` from `PortalTokenStore` and saving any newly issued
    /// token to avoid repeated OS permission dialogs.
    pub async fn connect(token_store: PortalTokenStore) -> Result<Self> {
        use crate::protocol::control::now_ms;
        use crate::storage::portal_token::StoredPortalToken;
        use ashpd::desktop::screencast::{CursorMode, Screencast, SourceType};
        use ashpd::desktop::PersistMode;

        let saved_token = token_store
            .load()
            .ok()
            .flatten()
            .map(|t| t.restore_token);

        let proxy = Screencast::new().await?;
        let session = proxy.create_session().await?;
        proxy
            .select_sources(
                &session,
                CursorMode::Embedded,
                SourceType::Monitor.into(),
                false,
                saved_token.as_deref(),
                PersistMode::ExplicitlyRevoked,
            )
            .await?;

        let response = proxy.start(&session, None).await?.response()?;
        if let Some(new_token) = response.restore_token() {
            let _ = token_store.save(&StoredPortalToken {
                restore_token: new_token.to_string(),
                saved_at_ms: now_ms(),
                compositor: std::env::var("XDG_CURRENT_DESKTOP").ok(),
            });
        }

        let (width, height) = response
            .streams()
            .first()
            .and_then(|s| s.size())
            .map(|(w, h)| (w.max(1) as u32, h.max(1) as u32))
            .unwrap_or((1920, 1080));

        let ring = Arc::new(FrameRingBuffer::new());
        Ok(Self {
            ring,
            resolution: Resolution { width, height },
            _token_store: token_store,
        })
    }

    pub fn ring(&self) -> Arc<FrameRingBuffer> {
        Arc::clone(&self.ring)
    }

    pub fn resolution(&self) -> Resolution {
        self.resolution
    }
}

#[cfg(not(feature = "wayland-portal"))]
pub struct WaylandPortalCapture;

#[cfg(not(feature = "wayland-portal"))]
impl WaylandPortalCapture {
    pub async fn connect(_token_store: PortalTokenStore) -> Result<Self> {
        anyhow::bail!(
            "wayland-portal capture backend is not compiled in; rebuild with `--features native-wayland`"
        )
    }

    pub fn ring(&self) -> Arc<FrameRingBuffer> {
        unreachable!()
    }

    pub fn resolution(&self) -> Resolution {
        unreachable!()
    }
}
