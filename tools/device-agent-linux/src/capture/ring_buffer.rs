//! Lock-free `ArcSwap<RawFrame>` ring buffer with BGRA/RGBA storage, ROI crop,
//! PNG/JPEG encoding, `frame_delta`, and `roi_luma` computations.

use crate::protocol::binary::ImageMimeId;
use crate::protocol::control::{NormalizedBounds, Resolution};
use anyhow::{anyhow, Result};
use arc_swap::ArcSwap;
use bytes::Bytes;
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::{ColorType, ImageEncoder};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PixelFormat {
    Rgba,
    Bgra,
}

#[derive(Debug, Clone)]
pub struct RawFrame {
    pub width: u32,
    pub height: u32,
    pub format: PixelFormat,
    /// Tightly packed 4-bytes-per-pixel buffer (`width * height * 4`).
    pub data: Bytes,
    pub captured_at_ms: u64,
    pub captured_at_us: u64,
    pub seq: u64,
}

impl RawFrame {
    pub fn resolution(&self) -> Resolution {
        Resolution {
            width: self.width,
            height: self.height,
        }
    }

    /// Converts frame (or cropped ROI) to tightly packed RGBA bytes.
    pub fn to_rgba_bytes(&self, roi: Option<NormalizedBounds>) -> Result<(u32, u32, Vec<u8>)> {
        let (rx, ry, rw, rh) = self.resolve_roi_pixels(roi);
        let expected_len = (self.width as usize)
            .checked_mul(self.height as usize)
            .and_then(|n| n.checked_mul(4))
            .ok_or_else(|| anyhow!("frame dimensions overflow"))?;
        if self.data.len() < expected_len {
            return Err(anyhow!(
                "frame buffer too small: got {}, expected {}",
                self.data.len(),
                expected_len
            ));
        }

        let mut out = Vec::with_capacity((rw as usize) * (rh as usize) * 4);
        let stride = (self.width as usize) * 4;
        for row in ry..(ry + rh) {
            let row_start = (row as usize) * stride + (rx as usize) * 4;
            let row_slice = &self.data[row_start..row_start + (rw as usize) * 4];
            match self.format {
                PixelFormat::Rgba => out.extend_from_slice(row_slice),
                PixelFormat::Bgra => {
                    for px in row_slice.as_chunks::<4>().0 {
                        out.push(px[2]); // R
                        out.push(px[1]); // G
                        out.push(px[0]); // B
                        out.push(px[3]); // A
                    }
                }
            }
        }
        Ok((rw, rh, out))
    }

    /// Encodes the frame (or ROI) as PNG or JPEG without any Base64 overhead.
    /// Explicitly rejects `ImageMimeId::Webp` until the WebP encoder feature is enabled.
    pub fn encode_image(
        &self,
        mime: ImageMimeId,
        roi: Option<NormalizedBounds>,
        jpeg_quality: u8,
    ) -> Result<(u32, u32, Bytes)> {
        let (w, h, rgba) = self.to_rgba_bytes(roi)?;
        Ok((w, h, encode_rgba_image(&rgba, w, h, mime, jpeg_quality)?))
    }

    /// Computes mean BT.601 luminance (`0.0..=255.0`) within the normalized ROI.
    pub fn compute_roi_luma(&self, roi: NormalizedBounds) -> Result<f64> {
        let (rx, ry, rw, rh) = self.resolve_roi_pixels(Some(roi));
        let stride = (self.width as usize) * 4;
        let mut sum = 0.0f64;
        let mut count = 0u64;
        for row in ry..(ry + rh) {
            let row_start = (row as usize) * stride + (rx as usize) * 4;
            let row_slice = &self.data[row_start..row_start + (rw as usize) * 4];
            for px in row_slice.as_chunks::<4>().0 {
                let (r, g, b) = match self.format {
                    PixelFormat::Rgba => (px[0] as f64, px[1] as f64, px[2] as f64),
                    PixelFormat::Bgra => (px[2] as f64, px[1] as f64, px[0] as f64),
                };
                sum += 0.299 * r + 0.587 * g + 0.114 * b;
                count += 1;
            }
        }
        if count == 0 {
            return Ok(0.0);
        }
        Ok(sum / (count as f64))
    }

    /// Computes normalized mean absolute difference (`0.0..=1.0`) between two frames
    /// over an optional normalized ROI.
    pub fn compute_frame_delta(
        &self,
        other: &RawFrame,
        roi: Option<NormalizedBounds>,
    ) -> Result<f64> {
        if self.width != other.width || self.height != other.height {
            return Ok(1.0);
        }
        let (rx, ry, rw, rh) = self.resolve_roi_pixels(roi);
        let stride = (self.width as usize) * 4;
        let mut diff_sum = 0.0f64;
        let mut pixel_count = 0u64;

        for row in ry..(ry + rh) {
            let row_start = (row as usize) * stride + (rx as usize) * 4;
            let a_row = &self.data[row_start..row_start + (rw as usize) * 4];
            let b_row = &other.data[row_start..row_start + (rw as usize) * 4];
            for (apx, bpx) in a_row
                .as_chunks::<4>()
                .0
                .iter()
                .zip(b_row.as_chunks::<4>().0.iter())
            {
                let (ar, ag, ab) = match self.format {
                    PixelFormat::Rgba => (apx[0] as i32, apx[1] as i32, apx[2] as i32),
                    PixelFormat::Bgra => (apx[2] as i32, apx[1] as i32, apx[0] as i32),
                };
                let (br, bg, bb) = match other.format {
                    PixelFormat::Rgba => (bpx[0] as i32, bpx[1] as i32, bpx[2] as i32),
                    PixelFormat::Bgra => (bpx[2] as i32, bpx[1] as i32, bpx[0] as i32),
                };
                let delta =
                    ((ar - br).abs() + (ag - bg).abs() + (ab - bb).abs()) as f64 / (3.0 * 255.0);
                diff_sum += delta;
                pixel_count += 1;
            }
        }
        if pixel_count == 0 {
            return Ok(0.0);
        }
        Ok((diff_sum / (pixel_count as f64)).clamp(0.0, 1.0))
    }

    pub fn resolve_roi_pixels(&self, roi: Option<NormalizedBounds>) -> (u32, u32, u32, u32) {
        let Some(bounds) = roi else {
            return (0, 0, self.width.max(1), self.height.max(1));
        };
        let w = self.width.max(1) as f64;
        let h = self.height.max(1) as f64;
        let x0 = ((bounds.x.clamp(0.0, 1000.0) / 1000.0) * w).floor() as u32;
        let y0 = ((bounds.y.clamp(0.0, 1000.0) / 1000.0) * h).floor() as u32;
        let rw = ((bounds.width.clamp(0.0, 1000.0) / 1000.0) * w)
            .ceil()
            .max(1.0) as u32;
        let rh = ((bounds.height.clamp(0.0, 1000.0) / 1000.0) * h)
            .ceil()
            .max(1.0) as u32;
        let x0 = x0.min(self.width.saturating_sub(1));
        let y0 = y0.min(self.height.saturating_sub(1));
        let rw = rw.min(self.width.saturating_sub(x0)).max(1);
        let rh = rh.min(self.height.saturating_sub(y0)).max(1);
        (x0, y0, rw, rh)
    }
}

/// Encodes plain RGBA pixels as PNG or JPEG without any Base64 overhead.
/// Explicitly rejects `ImageMimeId::Webp` until the WebP encoder feature is enabled.
pub fn encode_rgba_image(
    rgba: &[u8],
    width: u32,
    height: u32,
    mime: ImageMimeId,
    jpeg_quality: u8,
) -> Result<Bytes> {
    if mime == ImageMimeId::Webp {
        return Err(anyhow!(
            "UnsupportedMime: image/webp (webp feature not enabled)"
        ));
    }

    let mut encoded = Vec::new();
    match mime {
        ImageMimeId::Png => {
            let encoder = PngEncoder::new(&mut encoded);
            encoder.write_image(rgba, width, height, ColorType::Rgba8.into())?;
        }
        ImageMimeId::Jpeg => {
            let mut rgb = Vec::with_capacity((width as usize) * (height as usize) * 3);
            for px in rgba.as_chunks::<4>().0 {
                rgb.push(px[0]);
                rgb.push(px[1]);
                rgb.push(px[2]);
            }
            let quality = jpeg_quality.clamp(10, 100);
            let mut encoder = JpegEncoder::new_with_quality(&mut encoded, quality);
            encoder.encode(&rgb, width, height, ColorType::Rgb8.into())?;
        }
        ImageMimeId::Webp => unreachable!("webp rejected above"),
    }
    Ok(Bytes::from(encoded))
}

/// Lock-free latest-frame buffer backed by `ArcSwap<Option<RawFrame>>`.
pub struct FrameRingBuffer {
    latest: ArcSwap<Option<RawFrame>>,
    seq: AtomicU64,
}

impl Default for FrameRingBuffer {
    fn default() -> Self {
        Self::new()
    }
}

impl FrameRingBuffer {
    pub fn new() -> Self {
        Self {
            latest: ArcSwap::from_pointee(None),
            seq: AtomicU64::new(0),
        }
    }

    pub fn push(
        &self,
        width: u32,
        height: u32,
        format: PixelFormat,
        data: Bytes,
        captured_at_ms: u64,
        captured_at_us: u64,
    ) -> Arc<RawFrame> {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let frame = RawFrame {
            width,
            height,
            format,
            data,
            captured_at_ms,
            captured_at_us,
            seq,
        };
        let arc_opt = Arc::new(Some(frame.clone()));
        self.latest.store(arc_opt);
        Arc::new(frame)
    }

    pub fn latest(&self) -> Option<RawFrame> {
        let guard = self.latest.load();
        guard.as_ref().clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid_frame(w: u32, h: u32, format: PixelFormat, px: [u8; 4]) -> RawFrame {
        let mut data = Vec::with_capacity((w * h * 4) as usize);
        for _ in 0..(w * h) {
            data.extend_from_slice(&px);
        }
        RawFrame {
            width: w,
            height: h,
            format,
            data: Bytes::from(data),
            captured_at_ms: 1000,
            captured_at_us: 1_000_000,
            seq: 1,
        }
    }

    #[test]
    fn bgra_to_rgba_and_luma_and_delta() {
        let red_bgra = solid_frame(16, 16, PixelFormat::Bgra, [0, 0, 255, 255]);
        let white_rgba = solid_frame(16, 16, PixelFormat::Rgba, [255, 255, 255, 255]);

        let (w, h, rgba) = red_bgra.to_rgba_bytes(None).unwrap();
        assert_eq!((w, h), (16, 16));
        assert_eq!(&rgba[0..4], &[255, 0, 0, 255]);

        let full_roi = NormalizedBounds {
            x: 0.0,
            y: 0.0,
            width: 1000.0,
            height: 1000.0,
        };
        let red_luma = red_bgra.compute_roi_luma(full_roi).unwrap();
        assert!((red_luma - 0.299 * 255.0).abs() < 0.01);

        let white_luma = white_rgba.compute_roi_luma(full_roi).unwrap();
        assert!((white_luma - 255.0).abs() < 0.01);

        let delta_same = red_bgra.compute_frame_delta(&red_bgra, None).unwrap();
        assert!(delta_same < 1e-6);

        let delta_diff = red_bgra.compute_frame_delta(&white_rgba, None).unwrap();
        assert!((delta_diff - (2.0 / 3.0)).abs() < 0.01);
    }

    #[test]
    fn encodes_png_and_jpeg_with_roi_crop() {
        let frame = solid_frame(64, 64, PixelFormat::Rgba, [40, 120, 220, 255]);
        let roi = NormalizedBounds {
            x: 250.0,
            y: 250.0,
            width: 500.0,
            height: 500.0,
        };
        let (pw, ph, png_bytes) = frame.encode_image(ImageMimeId::Png, Some(roi), 80).unwrap();
        assert_eq!((pw, ph), (32, 32));
        assert_eq!(&png_bytes[0..8], b"\x89PNG\r\n\x1a\n");

        let (jw, jh, jpg_bytes) = frame
            .encode_image(ImageMimeId::Jpeg, Some(roi), 75)
            .unwrap();
        assert_eq!((jw, jh), (32, 32));
        assert_eq!(&jpg_bytes[0..2], &[0xFF, 0xD8]);
    }

    #[test]
    fn encode_image_webp_fails_fast_instead_of_silent_jpeg() {
        let frame = solid_frame(32, 32, PixelFormat::Rgba, [10, 20, 30, 255]);
        let err = frame
            .encode_image(ImageMimeId::Webp, None, 80)
            .expect_err("ImageMimeId::Webp must fail fast when webp feature is not enabled");
        assert!(
            err.to_string()
                .contains("UnsupportedMime: image/webp (webp feature not enabled)"),
            "unexpected error message: {err}"
        );
    }
}
