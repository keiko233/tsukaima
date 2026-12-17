//! Coordinate normalization (`[0.0..1000.0]` and Fast-Path `0..=10000`), Wayland output
//! rotation (`0 | 90 | 180 | 270`), fractional scaling (`scale_milli`), and multi-monitor
//! logical / `uinput` absolute coordinate mappers.

use crate::protocol::control::{NormalizedBounds, Resolution};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

mod serde_logical_point_opt {
    use super::*;

    #[derive(Deserialize)]
    struct LogicalPointObj {
        x: i32,
        y: i32,
    }

    #[derive(Deserialize)]
    #[serde(untagged)]
    enum LogicalPointCompat {
        Tuple((i32, i32)),
        Obj(LogicalPointObj),
    }

    pub fn serialize<S: Serializer>(
        val: &Option<(i32, i32)>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        match val {
            Some(tuple) => tuple.serialize(serializer),
            None => serializer.serialize_none(),
        }
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<(i32, i32)>, D::Error> {
        let opt = Option::<LogicalPointCompat>::deserialize(deserializer)?;
        Ok(opt.map(|v| match v {
            LogicalPointCompat::Tuple(t) => t,
            LogicalPointCompat::Obj(o) => (o.x, o.y),
        }))
    }
}

mod serde_logical_rect_opt {
    use super::*;

    type LogicalRectTuple = (i32, i32, u32, u32);

    #[derive(Deserialize)]
    struct LogicalRectObj {
        x: i32,
        y: i32,
        width: u32,
        height: u32,
    }

    #[derive(Deserialize)]
    #[serde(untagged)]
    enum LogicalRectCompat {
        Tuple(LogicalRectTuple),
        Obj(LogicalRectObj),
    }

    pub fn serialize<S: Serializer>(
        val: &Option<LogicalRectTuple>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        match val {
            Some(tuple) => tuple.serialize(serializer),
            None => serializer.serialize_none(),
        }
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<LogicalRectTuple>, D::Error> {
        let opt = Option::<LogicalRectCompat>::deserialize(deserializer)?;
        Ok(opt.map(|v| match v {
            LogicalRectCompat::Tuple(t) => t,
            LogicalRectCompat::Obj(o) => (o.x, o.y, o.width, o.height),
        }))
    }
}

mod serde_transform_rot {
    use super::*;
    use serde::de::Error;

    pub fn serialize<S: Serializer>(val: &u16, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_u16(*val)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u16, D::Error> {
        let v = u16::deserialize(deserializer)?;
        match v {
            0 | 90 | 180 | 270 => Ok(v),
            other => Err(D::Error::custom(format!(
                "transformRot must be 0, 90, 180, or 270, got {other}"
            ))),
        }
    }
}

fn default_scale_milli() -> u32 {
    1_000
}

/// Distinguishes physical capture dimensions, compositor logical injection dimensions,
/// display rotation (`0 | 90 | 180 | 270`), fractional scaling (`scale_milli`), and
/// multi-output desktop geometry. Byte-for-byte JSON compatible with
/// `OutputCoordinateFrameSchema` in `packages/contracts/src/fast-path-contracts.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputCoordinateFrame {
    pub output_id: String,
    pub topology_version: u64,
    pub physical_capture_size: Resolution,
    pub logical_inject_size: Resolution,
    #[serde(default = "default_scale_milli")]
    pub scale_milli: u32,
    #[serde(default, with = "serde_transform_rot")]
    pub transform_rot: u16,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "serde_logical_point_opt"
    )]
    pub output_logical_origin: Option<(i32, i32)>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "serde_logical_rect_opt"
    )]
    pub global_desktop_logical_rect: Option<(i32, i32, u32, u32)>,
}

impl OutputCoordinateFrame {
    pub fn from_mapper(
        output_id: impl Into<String>,
        topology_version: u64,
        mapper: InputCoordinateMapper,
    ) -> Self {
        let scale_milli = ((mapper.scale_factor * 1_000.0).round() as u32).clamp(250, 8_000);
        let lw = ((mapper.physical_resolution.width as f64) / mapper.scale_factor)
            .round()
            .max(1.0) as u32;
        let lh = ((mapper.physical_resolution.height as f64) / mapper.scale_factor)
            .round()
            .max(1.0) as u32;
        let origin = if mapper.origin_x != 0 || mapper.origin_y != 0 {
            Some((mapper.origin_x, mapper.origin_y))
        } else {
            None
        };
        Self {
            output_id: output_id.into(),
            topology_version,
            physical_capture_size: mapper.physical_resolution,
            logical_inject_size: Resolution {
                width: lw,
                height: lh,
            },
            scale_milli,
            transform_rot: 0,
            output_logical_origin: origin,
            global_desktop_logical_rect: None,
        }
    }

    pub fn norm10k_to_physical_px(&self, x_10k: u16, y_10k: u16) -> (u32, u32) {
        norm10k_to_physical_px(self, x_10k, y_10k)
    }

    pub fn physical_px_to_norm10k(&self, px: u32, py: u32) -> (u16, u16) {
        physical_px_to_norm10k(self, px, py)
    }

    pub fn norm10k_to_logical_inject(&self, x_10k: u16, y_10k: u16) -> (f64, f64) {
        norm10k_to_logical_inject(self, x_10k, y_10k)
    }

    pub fn logical_inject_to_norm10k(&self, lx: f64, ly: f64) -> (u16, u16) {
        logical_inject_to_norm10k(self, lx, ly)
    }

    pub fn norm10k_to_uinput_abs(&self, x_10k: u16, y_10k: u16) -> (i32, i32) {
        norm10k_to_uinput_abs(self, x_10k, y_10k)
    }
}

/// Forward rotation from physical capture normalized unit space `[0, 1]^2` into
/// oriented logical output unit space `[0, 1]^2` for `transform_rot` (`0 | 90 | 180 | 270`).
#[inline]
pub fn rotate_norm_forward(u: f64, v: f64, transform_rot: u16) -> (f64, f64) {
    let uc = u.clamp(0.0, 1.0);
    let vc = v.clamp(0.0, 1.0);
    match transform_rot % 360 {
        90 => (1.0 - vc, uc),
        180 => (1.0 - uc, 1.0 - vc),
        270 => (vc, 1.0 - uc),
        _ => (uc, vc),
    }
}

/// Inverse rotation from oriented logical output unit space `[0, 1]^2` back into
/// physical capture normalized unit space `[0, 1]^2`.
#[inline]
pub fn rotate_norm_inverse(ru: f64, rv: f64, transform_rot: u16) -> (f64, f64) {
    let uc = ru.clamp(0.0, 1.0);
    let vc = rv.clamp(0.0, 1.0);
    match transform_rot % 360 {
        90 => (vc, 1.0 - uc),
        180 => (1.0 - uc, 1.0 - vc),
        270 => (1.0 - vc, uc),
        _ => (uc, vc),
    }
}

/// Maps `0..=10000` capture-frame normalized coordinates to physical capture pixels `(px, py)`.
pub fn norm10k_to_physical_px(frame: &OutputCoordinateFrame, x_10k: u16, y_10k: u16) -> (u32, u32) {
    let w = frame.physical_capture_size.width.max(1);
    let h = frame.physical_capture_size.height.max(1);
    let u = (x_10k.min(10_000) as f64) / 10_000.0;
    let v = (y_10k.min(10_000) as f64) / 10_000.0;
    let px = (u * (w as f64)).round().clamp(0.0, (w - 1) as f64) as u32;
    let py = (v * (h as f64)).round().clamp(0.0, (h - 1) as f64) as u32;
    (px, py)
}

/// Maps physical capture pixels `(px, py)` into `0..=10000` capture-frame normalized coordinates.
pub fn physical_px_to_norm10k(frame: &OutputCoordinateFrame, px: u32, py: u32) -> (u16, u16) {
    let w = frame.physical_capture_size.width.max(1);
    let h = frame.physical_capture_size.height.max(1);
    let clamped_x = px.min(w - 1);
    let clamped_y = py.min(h - 1);
    let x_10k = if w <= 1 {
        0
    } else if clamped_x == w - 1 && ((clamped_x as f64 / w as f64) * 10_000.0).round() >= 10_000.0 {
        10_000
    } else {
        (((clamped_x as f64) / (w as f64)) * 10_000.0)
            .round()
            .clamp(0.0, 10_000.0) as u16
    };
    let y_10k = if h <= 1 {
        0
    } else if clamped_y == h - 1 && ((clamped_y as f64 / h as f64) * 10_000.0).round() >= 10_000.0 {
        10_000
    } else {
        (((clamped_y as f64) / (h as f64)) * 10_000.0)
            .round()
            .clamp(0.0, 10_000.0) as u16
    };
    (x_10k, y_10k)
}

/// Maps `0..=10000` capture-frame normalized coordinates to compositor logical desktop
/// injection coordinates `(lx, ly)`, applying `transform_rot`, fractional scaling
/// (`logical_inject_size` / `scale_milli`), and `output_logical_origin`.
pub fn norm10k_to_logical_inject(
    frame: &OutputCoordinateFrame,
    x_10k: u16,
    y_10k: u16,
) -> (f64, f64) {
    let u = (x_10k.min(10_000) as f64) / 10_000.0;
    let v = (y_10k.min(10_000) as f64) / 10_000.0;
    let (ru, rv) = rotate_norm_forward(u, v, frame.transform_rot);
    let lw = frame.logical_inject_size.width.max(1) as f64;
    let lh = frame.logical_inject_size.height.max(1) as f64;
    let (ox, oy) = frame.output_logical_origin.unwrap_or((0, 0));
    let lx = (ox as f64) + ru * lw;
    let ly = (oy as f64) + rv * lh;
    (lx, ly)
}

/// Inverse of `norm10k_to_logical_inject`: maps compositor global logical coordinates `(lx, ly)`
/// back into `0..=10000` capture-frame normalized coordinates.
pub fn logical_inject_to_norm10k(frame: &OutputCoordinateFrame, lx: f64, ly: f64) -> (u16, u16) {
    let (ox, oy) = frame.output_logical_origin.unwrap_or((0, 0));
    let lw = frame.logical_inject_size.width.max(1) as f64;
    let lh = frame.logical_inject_size.height.max(1) as f64;
    let ru = ((lx - ox as f64) / lw).clamp(0.0, 1.0);
    let rv = ((ly - oy as f64) / lh).clamp(0.0, 1.0);
    let (u, v) = rotate_norm_inverse(ru, rv, frame.transform_rot);
    (
        (u * 10_000.0).round().clamp(0.0, 10_000.0) as u16,
        (v * 10_000.0).round().clamp(0.0, 10_000.0) as u16,
    )
}

/// Multi-monitor-aware mapping from `0..=10000` capture-frame coordinates to Linux `/dev/uinput`
/// `ABS_X` / `ABS_Y` (`0..=65535`), accounting for `transform_rot`, fractional scaling,
/// `output_logical_origin`, and `global_desktop_logical_rect`.
pub fn norm10k_to_uinput_abs(frame: &OutputCoordinateFrame, x_10k: u16, y_10k: u16) -> (i32, i32) {
    if let Some((gx, gy, gw, gh)) = frame.global_desktop_logical_rect {
        let (lx, ly) = norm10k_to_logical_inject(frame, x_10k, y_10k);
        let u_global = ((lx - gx as f64) / (gw.max(1) as f64)).clamp(0.0, 1.0);
        let v_global = ((ly - gy as f64) / (gh.max(1) as f64)).clamp(0.0, 1.0);
        let ax = (u_global * 65_535.0).round().clamp(0.0, 65_535.0) as i32;
        let ay = (v_global * 65_535.0).round().clamp(0.0, 65_535.0) as i32;
        (ax, ay)
    } else {
        let u = (x_10k.min(10_000) as f64) / 10_000.0;
        let v = (y_10k.min(10_000) as f64) / 10_000.0;
        let (ru, rv) = rotate_norm_forward(u, v, frame.transform_rot);
        let ax = (ru * 65_535.0).round().clamp(0.0, 65_535.0) as i32;
        let ay = (rv * 65_535.0).round().clamp(0.0, 65_535.0) as i32;
        (ax, ay)
    }
}

/// Transforms a global desktop logical rectangle `(rx, ry, rw, rh)` into clipped physical
/// capture-frame pixel bounds `(px, py, pw, ph)` on `frame` (used for privacy redaction masking).
pub fn global_logical_rect_to_physical_px(
    frame: &OutputCoordinateFrame,
    rx: i32,
    ry: i32,
    rw: u32,
    rh: u32,
) -> Option<(u32, u32, u32, u32)> {
    if rw == 0 || rh == 0 {
        return None;
    }
    let (ox, oy) = frame.output_logical_origin.unwrap_or((0, 0));
    let lw = frame.logical_inject_size.width.max(1) as i64;
    let lh = frame.logical_inject_size.height.max(1) as i64;

    let ix0 = (rx as i64).max(ox as i64);
    let iy0 = (ry as i64).max(oy as i64);
    let ix1 = ((rx as i64) + (rw as i64)).min((ox as i64) + lw);
    let iy1 = ((ry as i64) + (rh as i64)).min((oy as i64) + lh);
    if ix1 <= ix0 || iy1 <= iy0 {
        return None;
    }

    let lu0 = ((ix0 - ox as i64) as f64) / (lw as f64);
    let lv0 = ((iy0 - oy as i64) as f64) / (lh as f64);
    let lu1 = ((ix1 - ox as i64) as f64) / (lw as f64);
    let lv1 = ((iy1 - oy as i64) as f64) / (lh as f64);

    let corners = [
        rotate_norm_inverse(lu0, lv0, frame.transform_rot),
        rotate_norm_inverse(lu1, lv0, frame.transform_rot),
        rotate_norm_inverse(lu0, lv1, frame.transform_rot),
        rotate_norm_inverse(lu1, lv1, frame.transform_rot),
    ];

    let u_min = corners.iter().map(|c| c.0).fold(1.0f64, f64::min);
    let v_min = corners.iter().map(|c| c.1).fold(1.0f64, f64::min);
    let u_max = corners.iter().map(|c| c.0).fold(0.0f64, f64::max);
    let v_max = corners.iter().map(|c| c.1).fold(0.0f64, f64::max);

    let pw_total = frame.physical_capture_size.width.max(1) as f64;
    let ph_total = frame.physical_capture_size.height.max(1) as f64;

    let px0 = (u_min * pw_total).floor().clamp(0.0, pw_total) as u32;
    let py0 = (v_min * ph_total).floor().clamp(0.0, ph_total) as u32;
    let px1 = (u_max * pw_total).ceil().clamp(0.0, pw_total) as u32;
    let py1 = (v_max * ph_total).ceil().clamp(0.0, ph_total) as u32;

    let pw = px1.saturating_sub(px0);
    let ph = py1.saturating_sub(py0);
    if pw == 0 || ph == 0 {
        None
    } else {
        Some((px0, py0, pw, ph))
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct InputCoordinateMapper {
    pub physical_resolution: Resolution,
    /// Display fractional scale factor (e.g. `1.0`, `1.25`, `1.5`, `2.0`).
    pub scale_factor: f64,
    /// Virtual desktop origin offset in logical pixels (for multi-monitor layouts).
    pub origin_x: i32,
    pub origin_y: i32,
}

impl InputCoordinateMapper {
    pub fn new(physical_resolution: Resolution, scale_factor: f64) -> Self {
        Self {
            physical_resolution,
            scale_factor: if scale_factor.is_finite() && scale_factor > 0.0 {
                scale_factor
            } else {
                1.0
            },
            origin_x: 0,
            origin_y: 0,
        }
    }

    pub fn with_origin(mut self, origin_x: i32, origin_y: i32) -> Self {
        self.origin_x = origin_x;
        self.origin_y = origin_y;
        self
    }

    /// Maps normalized `[0.0..1000.0]` coordinates to physical pixel coordinates.
    pub fn normalized_to_physical(&self, nx: f64, ny: f64) -> (i32, i32) {
        let w = self.physical_resolution.width.max(1) as f64;
        let h = self.physical_resolution.height.max(1) as f64;
        let px = ((nx.clamp(0.0, 1000.0) / 1000.0) * w).round().clamp(
            0.0,
            (self.physical_resolution.width.saturating_sub(1)) as f64,
        ) as i32;
        let py = ((ny.clamp(0.0, 1000.0) / 1000.0) * h).round().clamp(
            0.0,
            (self.physical_resolution.height.saturating_sub(1)) as f64,
        ) as i32;
        (px, py)
    }

    /// Maps normalized `[0.0..1000.0]` coordinates to logical desktop coordinates
    /// accounting for fractional display scaling and monitor origin offset.
    pub fn normalized_to_logical(&self, nx: f64, ny: f64) -> (f64, f64) {
        let (px, py) = self.normalized_to_physical(nx, ny);
        let lx = (px as f64) / self.scale_factor + (self.origin_x as f64);
        let ly = (py as f64) / self.scale_factor + (self.origin_y as f64);
        (lx, ly)
    }

    /// Maps normalized `[0.0..1000.0]` coordinates to uinput `ABS_X`/`ABS_Y` (`0..=65535`).
    pub fn normalized_to_uinput_abs(&self, nx: f64, ny: f64) -> (i32, i32) {
        let ax = ((nx.clamp(0.0, 1000.0) / 1000.0) * 65_535.0).round() as i32;
        let ay = ((ny.clamp(0.0, 1000.0) / 1000.0) * 65_535.0).round() as i32;
        (ax.clamp(0, 65_535), ay.clamp(0, 65_535))
    }

    /// Maps physical pixel coordinates back to normalized `[0.0..1000.0]` (0.1 precision).
    pub fn physical_to_normalized(&self, px: f64, py: f64) -> (f64, f64) {
        let w = self.physical_resolution.width.max(1) as f64;
        let h = self.physical_resolution.height.max(1) as f64;
        (
            clamp_normalized((px / w) * 1000.0),
            clamp_normalized((py / h) * 1000.0),
        )
    }

    pub fn pixel_bounds_to_normalized(
        &self,
        x1: f64,
        y1: f64,
        x2: f64,
        y2: f64,
    ) -> NormalizedBounds {
        let (nx1, ny1) = self.physical_to_normalized(x1.min(x2), y1.min(y2));
        let (nx2, ny2) = self.physical_to_normalized(x1.max(x2), y1.max(y2));
        NormalizedBounds {
            x: nx1,
            y: ny1,
            width: clamp_normalized(nx2 - nx1),
            height: clamp_normalized(ny2 - ny1),
        }
    }

    pub fn bounds_center(bounds: NormalizedBounds) -> (f64, f64) {
        (
            clamp_normalized(bounds.x + bounds.width / 2.0),
            clamp_normalized(bounds.y + bounds.height / 2.0),
        )
    }
}

fn clamp_normalized(v: f64) -> f64 {
    ((v * 10.0).round() / 10.0).clamp(0.0, 1000.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fractional_scaling_and_normalization() {
        let mapper = InputCoordinateMapper::new(
            Resolution {
                width: 2560,
                height: 1440,
            },
            1.25,
        )
        .with_origin(1920, 0);

        let (px, py) = mapper.normalized_to_physical(500.0, 500.0);
        assert_eq!((px, py), (1280, 720));

        let (lx, ly) = mapper.normalized_to_logical(500.0, 500.0);
        assert!((lx - (1920.0 + 1024.0)).abs() < 0.01);
        assert!((ly - 576.0).abs() < 0.01);

        let (ax, ay) = mapper.normalized_to_uinput_abs(1000.0, 0.0);
        assert_eq!((ax, ay), (65_535, 0));

        let bounds = mapper.pixel_bounds_to_normalized(640.0, 360.0, 1920.0, 1080.0);
        assert_eq!(
            bounds,
            NormalizedBounds {
                x: 250.0,
                y: 250.0,
                width: 500.0,
                height: 500.0
            }
        );
        assert_eq!(InputCoordinateMapper::bounds_center(bounds), (500.0, 500.0));
    }

    #[test]
    fn output_coordinate_frame_json_matches_typescript_contract() {
        let frame = OutputCoordinateFrame {
            output_id: "DP-2".into(),
            topology_version: 4,
            physical_capture_size: Resolution {
                width: 2560,
                height: 1440,
            },
            logical_inject_size: Resolution {
                width: 2048,
                height: 1152,
            },
            scale_milli: 1_250,
            transform_rot: 90,
            output_logical_origin: Some((1920, 0)),
            global_desktop_logical_rect: Some((0, 0, 3968, 1152)),
        };

        let val: serde_json::Value = serde_json::to_value(&frame).unwrap();
        assert_eq!(val["outputId"], "DP-2");
        assert_eq!(val["topologyVersion"], 4);
        assert_eq!(
            val["physicalCaptureSize"],
            serde_json::json!({ "width": 2560, "height": 1440 })
        );
        assert_eq!(
            val["logicalInjectSize"],
            serde_json::json!({ "width": 2048, "height": 1152 })
        );
        assert_eq!(val["scaleMilli"], 1250);
        assert_eq!(val["transformRot"], 90);
        assert_eq!(val["outputLogicalOrigin"], serde_json::json!([1920, 0]));
        assert_eq!(
            val["globalDesktopLogicalRect"],
            serde_json::json!([0, 0, 3968, 1152])
        );

        let roundtrip: OutputCoordinateFrame = serde_json::from_value(val).unwrap();
        assert_eq!(roundtrip, frame);
    }

    #[test]
    fn norm10k_roundtrips_within_1px_across_all_rotations_and_fractional_scales() {
        let scales: &[(u32, f64)] = &[(1250, 1.25), (1500, 1.5), (1750, 1.75)];
        let rotations: &[u16] = &[0, 90, 180, 270];
        let base_w = 2560u32;
        let base_h = 1440u32;

        let sample_pixels: &[(u32, u32)] = &[
            (0, 0),
            (1, 1),
            (640, 360),
            (1280, 720),
            (1919, 1079),
            (2113, 987),
            (2559, 1439),
        ];

        for &(scale_milli, scale) in scales {
            for &rot in rotations {
                let (lw, lh) = if rot == 90 || rot == 270 {
                    (
                        ((base_h as f64) / scale).round() as u32,
                        ((base_w as f64) / scale).round() as u32,
                    )
                } else {
                    (
                        ((base_w as f64) / scale).round() as u32,
                        ((base_h as f64) / scale).round() as u32,
                    )
                };

                let frame = OutputCoordinateFrame {
                    output_id: "DP-1".into(),
                    topology_version: 1,
                    physical_capture_size: Resolution {
                        width: base_w,
                        height: base_h,
                    },
                    logical_inject_size: Resolution {
                        width: lw,
                        height: lh,
                    },
                    scale_milli,
                    transform_rot: rot,
                    output_logical_origin: Some((320, -120)),
                    global_desktop_logical_rect: None,
                };

                for &(px, py) in sample_pixels {
                    let (x10k, y10k) = physical_px_to_norm10k(&frame, px, py);
                    let (px_direct, py_direct) = norm10k_to_physical_px(&frame, x10k, y10k);
                    assert!(
                        px_direct.abs_diff(px) <= 1 && py_direct.abs_diff(py) <= 1,
                        "direct physical roundtrip exceeded 1px at scale={scale}, rot={rot}: ({px},{py}) -> ({px_direct},{py_direct})"
                    );

                    let (lx, ly) = norm10k_to_logical_inject(&frame, x10k, y10k);
                    let (ix10k, iy10k) = logical_inject_to_norm10k(&frame, lx, ly);
                    let (px_inv, py_inv) = norm10k_to_physical_px(&frame, ix10k, iy10k);
                    assert!(
                        px_inv.abs_diff(px) <= 1 && py_inv.abs_diff(py) <= 1,
                        "logical forward+inverse roundtrip exceeded 1px at scale={scale}, rot={rot}: ({px},{py}) -> ({lx:.2},{ly:.2}) -> ({px_inv},{py_inv})"
                    );
                }
            }
        }
    }

    #[test]
    fn multi_monitor_uinput_abs_offset_mapping_and_logical_rect_transform() {
        let dp2 = OutputCoordinateFrame {
            output_id: "DP-2".into(),
            topology_version: 2,
            physical_capture_size: Resolution {
                width: 2560,
                height: 1440,
            },
            logical_inject_size: Resolution {
                width: 2048,
                height: 1152,
            },
            scale_milli: 1_250,
            transform_rot: 0,
            output_logical_origin: Some((1920, 0)),
            global_desktop_logical_rect: Some((0, 0, 3968, 1152)),
        };

        let (ax_tl, ay_tl) = norm10k_to_uinput_abs(&dp2, 0, 0);
        assert_eq!((ax_tl, ay_tl), (31_710, 0));

        let (ax_c, ay_c) = norm10k_to_uinput_abs(&dp2, 5_000, 5_000);
        assert_eq!((ax_c, ay_c), (48_623, 32_768));

        let (ax_br, ay_br) = norm10k_to_uinput_abs(&dp2, 10_000, 10_000);
        assert_eq!((ax_br, ay_br), (65_535, 65_535));

        assert_eq!(
            global_logical_rect_to_physical_px(&dp2, 100, 100, 800, 600),
            None
        );

        assert_eq!(
            global_logical_rect_to_physical_px(&dp2, 1920 + 512, 288, 1024, 576),
            Some((640, 360, 1280, 720))
        );
    }
}
