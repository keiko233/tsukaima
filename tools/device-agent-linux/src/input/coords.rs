//! Coordinate normalization (`[0.0..1000.0]`) and fractional scaling mapper.

use crate::protocol::control::{NormalizedBounds, Resolution};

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
        let px = ((nx.clamp(0.0, 1000.0) / 1000.0) * w)
            .round()
            .clamp(0.0, (self.physical_resolution.width.saturating_sub(1)) as f64)
            as i32;
        let py = ((ny.clamp(0.0, 1000.0) / 1000.0) * h)
            .round()
            .clamp(0.0, (self.physical_resolution.height.saturating_sub(1)) as f64)
            as i32;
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

    pub fn pixel_bounds_to_normalized(&self, x1: f64, y1: f64, x2: f64, y2: f64) -> NormalizedBounds {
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
}
