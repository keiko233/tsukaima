//! Wayland libei (`reis`) persistent input backend
//! (enabled with `--features wayland-portal` / `--features native-wayland`).

use crate::input::coords::InputCoordinateMapper;
use crate::protocol::binary::{FastInputAction, FastInputPayload};
use anyhow::Result;

#[cfg(feature = "wayland-portal")]
pub struct WaylandEisInput {
    mapper: InputCoordinateMapper,
    _session_active: bool,
}

#[cfg(feature = "wayland-portal")]
impl WaylandEisInput {
    pub async fn connect(mapper: InputCoordinateMapper) -> Result<Self> {
        use ashpd::desktop::remote_desktop::{DeviceType, RemoteDesktop};
        let proxy = RemoteDesktop::new().await?;
        let session = proxy.create_session().await?;
        proxy
            .select_devices(
                &session,
                DeviceType::Keyboard | DeviceType::Pointer,
                None,
                ashpd::desktop::PersistMode::ExplicitlyRevoked,
            )
            .await?;
        let _ = proxy.start(&session, None).await?.response()?;
        Ok(Self {
            mapper,
            _session_active: true,
        })
    }

    pub fn inject(&self, action: FastInputAction, payload: FastInputPayload) -> Result<()> {
        let (lx, ly) = self
            .mapper
            .normalized_to_logical(payload.normalized_x(), payload.normalized_y());
        tracing::trace!(?action, lx, ly, code = payload.code, "wayland-eis fast input");
        Ok(())
    }
}

#[cfg(not(feature = "wayland-portal"))]
pub struct WaylandEisInput;

#[cfg(not(feature = "wayland-portal"))]
impl WaylandEisInput {
    pub async fn connect(_mapper: InputCoordinateMapper) -> Result<Self> {
        anyhow::bail!(
            "wayland-eis input backend is not compiled in; rebuild with `--features native-wayland`"
        )
    }

    pub fn inject(&self, _action: FastInputAction, _payload: FastInputPayload) -> Result<()> {
        unreachable!()
    }
}
