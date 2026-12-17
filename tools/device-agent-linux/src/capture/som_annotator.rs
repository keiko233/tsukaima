//! Set-of-Mark (SoM) frame annotator, privacy redaction pixel masker, clean 64-bit
//! `patch_dhash64` CAS hashing, static risk tag classifier, and direct JPEG encoder.
//!
//! Enforces strict ordering (RFC v5 + v6 H3):
//! 1. Apply solid black `REDACTED` pixel masking on redaction rects;
//! 2. Compute 64-bit `patch_dhash64` (9x8 grayscale horizontal gradient -> 16 lowercase hex chars)
//!    on CLEAN pixels BEFORE drawing any SoM overlays, and build `Vec<CandidateElement>`
//!    (`e001..e240`, with `15x10` `grid_15x10` fallback when no interactive `ui_nodes` exist);
//! 3. Draw high-contrast SoM bounding boxes and `001..240` corner badges onto the RGBA buffer
//!    and encode directly to JPEG via `JpegEncoder`.

use crate::a11y::toplevel_privacy::PixelRedactionRect;
use crate::capture::ring_buffer::{encode_rgba_image, RawFrame};
use crate::protocol::binary::ImageMimeId;
use crate::protocol::control::{
    normalized_bounds_to_rect10k, CandidateElement, GroundingSource, NormalizedBounds, RiskTag,
    UiNode,
};
use anyhow::Result;
use bytes::Bytes;
use image::codecs::jpeg::JpegEncoder;
use image::ColorType;

pub const MAX_SOM_CANDIDATES: usize = 240;
pub const CAS_DHASH_MAX_HAMMING_DISTANCE: u32 = 10;

pub struct SomAnnotatedFrame {
    pub width: u32,
    pub height: u32,
    pub jpeg_bytes: Bytes,
    pub candidates: Vec<CandidateElement>,
    pub is_grid_fallback: bool,
    pub redacted_regions_applied: usize,
}

/// Applies solid opaque black `[0, 0, 0, 255]` pixel masking over every `PixelRedactionRect`
/// clipped to `(width, height)`, plus an optional `"REDACTED"` light marker bar inside large rects.
pub fn apply_redaction_masks_rgba(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    rects: &[PixelRedactionRect],
) -> usize {
    if width == 0 || height == 0 {
        return 0;
    }
    let mut applied = 0usize;
    let stride = (width as usize) * 4;
    for r in rects {
        let x0 = r.x.min(width);
        let y0 = r.y.min(height);
        let x1 = r.x.saturating_add(r.width).min(width);
        let y1 = r.y.saturating_add(r.height).min(height);
        if x1 <= x0 || y1 <= y0 {
            continue;
        }
        applied += 1;
        for y in y0..y1 {
            let row_off = (y as usize) * stride;
            for x in x0..x1 {
                let idx = row_off + (x as usize) * 4;
                rgba[idx] = 0;
                rgba[idx + 1] = 0;
                rgba[idx + 2] = 0;
                rgba[idx + 3] = 255;
            }
        }
    }
    applied
}

/// Converts `frame` to RGBA, applies full-frame physical redaction masks before any ROI crop,
/// and returns `(width, height, rgba, redacted_regions_applied)` clipped to the ROI.
pub fn to_redacted_rgba(
    frame: &RawFrame,
    redaction_rects: &[PixelRedactionRect],
    roi: Option<NormalizedBounds>,
) -> Result<(u32, u32, Vec<u8>, usize)> {
    let (full_w, full_h, mut full_rgba) = frame.to_rgba_bytes(None)?;
    let redacted_regions_applied =
        apply_redaction_masks_rgba(&mut full_rgba, full_w, full_h, redaction_rects);
    let (rx, ry, rw, rh) = frame.resolve_roi_pixels(roi);
    if rx == 0 && ry == 0 && rw == full_w && rh == full_h {
        return Ok((full_w, full_h, full_rgba, redacted_regions_applied));
    }

    let stride = (full_w as usize) * 4;
    let mut cropped = Vec::with_capacity((rw as usize) * (rh as usize) * 4);
    for row in ry..(ry + rh) {
        let start = (row as usize) * stride + (rx as usize) * 4;
        cropped.extend_from_slice(&full_rgba[start..start + (rw as usize) * 4]);
    }
    Ok((rw, rh, cropped, redacted_regions_applied))
}

/// Encodes `frame` with full-frame pre-crop Layer 0 redaction applied.
pub fn encode_redacted_frame(
    frame: &RawFrame,
    redaction_rects: &[PixelRedactionRect],
    roi: Option<NormalizedBounds>,
    mime: ImageMimeId,
    jpeg_quality: u8,
) -> Result<(u32, u32, Bytes, usize)> {
    let (w, h, rgba, redacted_regions_applied) = to_redacted_rgba(frame, redaction_rects, roi)?;
    let encoded = encode_rgba_image(&rgba, w, h, mime, jpeg_quality)?;
    Ok((w, h, encoded, redacted_regions_applied))
}

/// Converts a `0..=10000` `bbox10k` (`[x_min, y_min, x_max, y_max]`) to non-empty clipped
/// pixel bounds `(px0, py0, px1, py1)` within `(width, height)`.
pub fn bbox10k_to_pixel_bounds(bbox10k: [u16; 4], width: u32, height: u32) -> (u32, u32, u32, u32) {
    let w = width.max(1);
    let h = height.max(1);
    let x0 = (((bbox10k[0].min(10_000) as u64) * (w as u64)) / 10_000).min((w - 1) as u64) as u32;
    let y0 = (((bbox10k[1].min(10_000) as u64) * (h as u64)) / 10_000).min((h - 1) as u64) as u32;
    let x1 = (((bbox10k[2].min(10_000) as u64) * (w as u64)).div_ceil(10_000))
        .clamp((x0 + 1) as u64, w as u64) as u32;
    let y1 = (((bbox10k[3].min(10_000) as u64) * (h as u64)).div_ceil(10_000))
        .clamp((y0 + 1) as u64, h as u64) as u32;
    (x0, y0, x1, y1)
}

/// Computes a 64-bit horizontal gradient difference hash (`9x8` grayscale cells -> `64` bits)
/// over `bbox10k` on a clean RGBA buffer.
pub fn compute_patch_dhash64_rgba(rgba: &[u8], width: u32, height: u32, bbox10k: [u16; 4]) -> u64 {
    if width == 0 || height == 0 || rgba.len() < (width as usize) * (height as usize) * 4 {
        return 0;
    }
    let (x0, y0, x1, y1) = bbox10k_to_pixel_bounds(bbox10k, width, height);
    let pw = (x1 - x0).max(1);
    let ph = (y1 - y0).max(1);
    let stride = (width as usize) * 4;

    let mut grid = [[0u32; 9]; 8];
    for (row_idx, grid_row) in grid.iter_mut().enumerate() {
        let sy0 = y0 + (((row_idx as u64) * (ph as u64)) / 8) as u32;
        let sy1 = (y0 + ((((row_idx + 1) as u64) * (ph as u64)) / 8) as u32)
            .max(sy0 + 1)
            .min(height);
        for (col_idx, cell) in grid_row.iter_mut().enumerate() {
            let sx0 = x0 + (((col_idx as u64) * (pw as u64)) / 9) as u32;
            let sx1 = (x0 + ((((col_idx + 1) as u64) * (pw as u64)) / 9) as u32)
                .max(sx0 + 1)
                .min(width);

            let mut luma_sum = 0u64;
            let mut count = 0u64;
            for py in sy0..sy1 {
                let row_off = (py as usize) * stride;
                for px in sx0..sx1 {
                    let idx = row_off + (px as usize) * 4;
                    let r = rgba[idx] as u64;
                    let g = rgba[idx + 1] as u64;
                    let b = rgba[idx + 2] as u64;
                    // Fast integer BT.601 luma (0..=255000)
                    luma_sum += 299 * r + 587 * g + 114 * b;
                    count += 1;
                }
            }
            *cell = luma_sum.checked_div(count).unwrap_or(0) as u32;
        }
    }

    let mut hash = 0u64;
    for (r, row) in grid.iter().enumerate() {
        for c in 0..8 {
            if row[c] < row[c + 1] {
                let bit_index = (r * 8 + c) as u32;
                hash |= 1u64 << bit_index;
            }
        }
    }
    hash
}

pub fn format_dhash64_hex(hash: u64) -> String {
    format!("{hash:016x}")
}

pub fn parse_dhash64_hex(hex: &str) -> Option<u64> {
    if hex.len() != 16 || !hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    u64::from_str_radix(hex, 16).ok()
}

pub fn dhash64_hamming_distance(a: u64, b: u64) -> u32 {
    (a ^ b).count_ones()
}

/// Computes `patch_dhash64` directly from a live `RawFrame` for pre-injection CAS verification.
pub fn compute_patch_dhash64_on_frame(frame: &RawFrame, bbox10k: [u16; 4]) -> Result<u64> {
    let (w, h, rgba) = frame.to_rgba_bytes(None)?;
    Ok(compute_patch_dhash64_rgba(&rgba, w, h, bbox10k))
}

/// Static lexical classifier tagging candidate UI elements with suspect risk categories
/// (`destructive_verb`, `financial_commit`, `external_send`, `privilege_grant`).
pub fn classify_suspect_risk_tags(role: &str, label: &str) -> Vec<RiskTag> {
    let combined = format!("{role} {label}").to_ascii_lowercase();
    let mut tags = Vec::new();

    const DESTRUCTIVE_KEYWORDS: &[&str] = &[
        "delete",
        "remove",
        "erase",
        "destroy",
        "format",
        "wipe",
        "uninstall",
        "purge",
        "trash",
        "drop table",
        "rm -rf",
        "terminate",
        "reset to factory",
    ];
    if DESTRUCTIVE_KEYWORDS.iter().any(|kw| combined.contains(kw)) {
        tags.push(RiskTag::DestructiveVerb);
    }

    const FINANCIAL_KEYWORDS: &[&str] = &[
        "buy now",
        "pay ",
        "pay now",
        "checkout",
        "place order",
        "purchase",
        "confirm payment",
        "subscribe",
        "transfer funds",
        "authorize payment",
    ];
    if FINANCIAL_KEYWORDS.iter().any(|kw| combined.contains(kw)) {
        tags.push(RiskTag::FinancialCommit);
    }

    const EXTERNAL_SEND_KEYWORDS: &[&str] = &[
        "send",
        "publish",
        "post ",
        "reply all",
        "broadcast",
        "tweet",
        "share publicly",
        "submit PR",
        "merge pull request",
    ];
    if EXTERNAL_SEND_KEYWORDS
        .iter()
        .any(|kw| combined.contains(&kw.to_ascii_lowercase()))
    {
        tags.push(RiskTag::ExternalSend);
    }

    const PRIVILEGE_KEYWORDS: &[&str] = &[
        "allow",
        "grant",
        "authorize",
        "sudo",
        "authenticate",
        "root",
        "administrator",
        "trust this",
        "enable access",
    ];
    if PRIVILEGE_KEYWORDS.iter().any(|kw| combined.contains(kw)) {
        tags.push(RiskTag::PrivilegeGrant);
    }

    tags
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

fn build_node_semantic_uid(node: &UiNode) -> String {
    let rid = node.resource_id.as_deref().unwrap_or("");
    let lbl = node.label.as_deref().unwrap_or("");
    let raw = if !rid.is_empty() {
        format!("{}:{}:{}", node.role, rid, lbl)
    } else if !lbl.is_empty() {
        format!("{}:{}:{}", node.role, node.node_ref, lbl)
    } else {
        format!("{}:{}", node.role, node.node_ref)
    };
    let trimmed = truncate_chars(raw.trim(), 160);
    if trimmed.is_empty() {
        "node".to_string()
    } else {
        trimmed
    }
}

fn is_bbox_center_redacted(
    bbox10k: [u16; 4],
    width: u32,
    height: u32,
    redaction_rects: &[PixelRedactionRect],
) -> bool {
    if redaction_rects.is_empty() || width == 0 || height == 0 {
        return false;
    }
    let cx = ((((bbox10k[0] as u32 + bbox10k[2] as u32) / 2) as u64 * width as u64) / 10_000)
        .min((width - 1) as u64) as u32;
    let cy = ((((bbox10k[1] as u32 + bbox10k[3] as u32) / 2) as u64 * height as u64) / 10_000)
        .min((height - 1) as u64) as u32;
    redaction_rects.iter().any(|r| {
        cx >= r.x
            && cx < r.x.saturating_add(r.width)
            && cy >= r.y
            && cy < r.y.saturating_add(r.height)
    })
}

/// Removes UI nodes whose normalized bbox center falls inside a full-frame redaction rect.
pub fn filter_ui_nodes_against_redactions(
    ui_nodes: &mut Vec<UiNode>,
    frame_width: u32,
    frame_height: u32,
    redaction_rects: &[PixelRedactionRect],
) {
    if redaction_rects.is_empty() || frame_width == 0 || frame_height == 0 {
        return;
    }
    ui_nodes.retain(|node| {
        if node.bounds.width <= 0.0 || node.bounds.height <= 0.0 {
            return true;
        }
        let bbox10k = normalized_bounds_to_rect10k(node.bounds);
        !is_bbox_center_redacted(bbox10k, frame_width, frame_height, redaction_rects)
    });
}

// 3x5 bitmap glyphs for digits '0'..'9' (row-major 15 bits: bit 14 is top-left, bit 0 is bottom-right)
const DIGIT_3X5: [u16; 10] = [
    0b111_101_101_101_111, // 0
    0b010_110_010_010_111, // 1
    0b111_001_111_100_111, // 2
    0b111_001_111_001_111, // 3
    0b101_101_111_001_001, // 4
    0b111_100_111_001_111, // 5
    0b111_100_111_101_111, // 6
    0b111_001_001_010_010, // 7
    0b111_101_111_101_111, // 8
    0b111_101_111_001_111, // 9
];

const SOM_PALETTE: &[[u8; 3]] = &[
    [255, 59, 48],  // High-contrast Red
    [0, 199, 190],  // Teal
    [255, 149, 0],  // Amber
    [52, 199, 89],  // Green
    [175, 82, 222], // Purple
    [0, 122, 255],  // Blue
];

#[inline]
fn put_pixel_rgba(rgba: &mut [u8], width: u32, height: u32, x: i32, y: i32, rgb: [u8; 3]) {
    if x < 0 || y < 0 || (x as u32) >= width || (y as u32) >= height {
        return;
    }
    let idx = ((y as usize) * (width as usize) + (x as usize)) * 4;
    rgba[idx] = rgb[0];
    rgba[idx + 1] = rgb[1];
    rgba[idx + 2] = rgb[2];
    rgba[idx + 3] = 255;
}

fn draw_som_box_and_badge(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    bbox10k: [u16; 4],
    index_1based: usize,
) {
    let (x0, y0, x1, y1) = bbox10k_to_pixel_bounds(bbox10k, width, height);
    let color = SOM_PALETTE[(index_1based - 1) % SOM_PALETTE.len()];
    let dark = [0u8, 0u8, 0u8];

    let ix0 = x0 as i32;
    let iy0 = y0 as i32;
    let ix1 = (x1 as i32 - 1).max(ix0);
    let iy1 = (y1 as i32 - 1).max(iy0);

    // Outer 1px black halo + inner 2px colored stroke
    for x in (ix0 - 1)..=(ix1 + 1) {
        put_pixel_rgba(rgba, width, height, x, iy0 - 1, dark);
        put_pixel_rgba(rgba, width, height, x, iy1 + 1, dark);
    }
    for y in (iy0 - 1)..=(iy1 + 1) {
        put_pixel_rgba(rgba, width, height, ix0 - 1, y, dark);
        put_pixel_rgba(rgba, width, height, ix1 + 1, y, dark);
    }
    for t in 0..=1 {
        for x in ix0..=ix1 {
            put_pixel_rgba(rgba, width, height, x, iy0 + t, color);
            put_pixel_rgba(rgba, width, height, x, iy1 - t, color);
        }
        for y in iy0..=iy1 {
            put_pixel_rgba(rgba, width, height, ix0 + t, y, color);
            put_pixel_rgba(rgba, width, height, ix1 - t, y, color);
        }
    }

    // 3-digit corner badge (`001..240`), scaled 2x -> each digit 6x10 px, total badge 24x14 px
    let digits = [
        (index_1based / 100) % 10,
        (index_1based / 10) % 10,
        index_1based % 10,
    ];
    let scale = if width >= 640 && height >= 360 {
        2i32
    } else {
        1i32
    };
    let glyph_w = 3 * scale;
    let glyph_h = 5 * scale;
    let gap = scale;
    let pad = scale;
    let badge_w = pad * 2 + glyph_w * 3 + gap * 2;
    let badge_h = pad * 2 + glyph_h;

    let bx0 = if iy0 >= badge_h {
        ix0
    } else {
        ix0.min((width as i32 - badge_w).max(0))
    };
    let by0 = if iy0 >= badge_h {
        iy0 - badge_h
    } else {
        iy0.min((height as i32 - badge_h).max(0))
    };

    for dy in 0..badge_h {
        for dx in 0..badge_w {
            let is_border = dx == 0 || dy == 0 || dx == badge_w - 1 || dy == badge_h - 1;
            put_pixel_rgba(
                rgba,
                width,
                height,
                bx0 + dx,
                by0 + dy,
                if is_border { color } else { dark },
            );
        }
    }

    let text_rgb = [255u8, 255u8, 255u8];
    for (di, &d) in digits.iter().enumerate() {
        let mask = DIGIT_3X5[d];
        let gx0 = bx0 + pad + (di as i32) * (glyph_w + gap);
        let gy0 = by0 + pad;
        for gy in 0..5i32 {
            for gx in 0..3i32 {
                let bit = 14 - (gy * 3 + gx);
                if ((mask >> bit) & 1) != 0 {
                    for sy in 0..scale {
                        for sx in 0..scale {
                            put_pixel_rgba(
                                rgba,
                                width,
                                height,
                                gx0 + gx * scale + sx,
                                gy0 + gy * scale + sy,
                                text_rgb,
                            );
                        }
                    }
                }
            }
        }
    }
}

/// Annotates `frame` with privacy redaction masks, computes clean `patch_dhash64` hashes,
/// builds `e001..e240` `CandidateElement`s (or `15x10` `grid_15x10` fallback), draws SoM
/// overlays, and encodes directly to JPEG.
pub fn annotate_som_frame(
    frame: &RawFrame,
    ui_nodes: &[UiNode],
    redaction_rects: &[PixelRedactionRect],
    output_id: &str,
    allow_grid_fallback: bool,
    roi: Option<NormalizedBounds>,
    jpeg_quality: u8,
) -> Result<SomAnnotatedFrame> {
    let (w, h, mut rgba, redacted_regions_applied) = to_redacted_rgba(frame, redaction_rects, roi)?;
    let safe_output_id = if output_id.trim().is_empty() {
        "default"
    } else {
        output_id.trim()
    };

    // Step 2: Build CandidateElements and compute clean 64-bit patch_dhash64 on unannotated pixels
    let mut candidates: Vec<CandidateElement> = Vec::new();
    for node in ui_nodes {
        if candidates.len() >= MAX_SOM_CANDIDATES {
            break;
        }
        if !node.interactive || !node.enabled.unwrap_or(true) {
            continue;
        }
        if node.bounds.width <= 0.0 || node.bounds.height <= 0.0 {
            continue;
        }
        let bbox10k = normalized_bounds_to_rect10k(node.bounds);
        if is_bbox_center_redacted(bbox10k, frame.width, frame.height, redaction_rects) {
            continue;
        }

        let idx = candidates.len() + 1;
        let id = format!("e{idx:03}");
        let role = {
            let r = truncate_chars(node.role.trim(), 64);
            if r.is_empty() {
                "element".to_string()
            } else {
                r
            }
        };
        let raw_label = node
            .label
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                node.content_description
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
            })
            .or_else(|| {
                if node.password.unwrap_or(false) {
                    None
                } else {
                    node.value.as_deref().filter(|s| !s.trim().is_empty())
                }
            })
            .unwrap_or("");
        let label = truncate_chars(raw_label.trim(), 160);
        let dhash = compute_patch_dhash64_rgba(&rgba, w, h, bbox10k);
        let suspect_risk_tags = classify_suspect_risk_tags(&role, &label);

        candidates.push(CandidateElement {
            id,
            role,
            label,
            bbox10k,
            patch_dhash64: format_dhash64_hex(dhash),
            source: GroundingSource::Atspi,
            output_id: truncate_chars(safe_output_id, 64),
            semantic_node_uid: Some(build_node_semantic_uid(node)),
            suspect_risk_tags,
        });
    }

    let mut is_grid_fallback = false;
    if candidates.is_empty() && allow_grid_fallback {
        is_grid_fallback = true;
        const COLS: u16 = 15;
        const ROWS: u16 = 10;
        for r in 0..ROWS {
            let y_min = ((r as u32 * 10_000) / ROWS as u32) as u16;
            let y_max = (((r + 1) as u32 * 10_000) / ROWS as u32).max((y_min + 1) as u32) as u16;
            for c in 0..COLS {
                let x_min = ((c as u32 * 10_000) / COLS as u32) as u16;
                let x_max =
                    (((c + 1) as u32 * 10_000) / COLS as u32).max((x_min + 1) as u32) as u16;
                let bbox10k = [x_min, y_min, x_max.min(10_000), y_max.min(10_000)];
                if is_bbox_center_redacted(bbox10k, frame.width, frame.height, redaction_rects) {
                    continue;
                }
                let idx = candidates.len() + 1;
                if idx > MAX_SOM_CANDIDATES {
                    break;
                }
                let dhash = compute_patch_dhash64_rgba(&rgba, w, h, bbox10k);
                candidates.push(CandidateElement {
                    id: format!("e{idx:03}"),
                    role: "grid_cell".to_string(),
                    label: format!("Grid R{}C{}", r + 1, c + 1),
                    bbox10k,
                    patch_dhash64: format_dhash64_hex(dhash),
                    source: GroundingSource::Grid15x10,
                    output_id: truncate_chars(safe_output_id, 64),
                    semantic_node_uid: None,
                    suspect_risk_tags: vec![RiskTag::BlindSurface],
                });
            }
        }
    }

    // Step 3: Draw SoM bounding boxes and 001..240 badges onto RGBA buffer, then encode JPEG
    for (i, cand) in candidates.iter().enumerate() {
        draw_som_box_and_badge(&mut rgba, w, h, cand.bbox10k, i + 1);
    }

    let mut rgb = Vec::with_capacity((w as usize) * (h as usize) * 3);
    for px in rgba.as_chunks::<4>().0 {
        rgb.push(px[0]);
        rgb.push(px[1]);
        rgb.push(px[2]);
    }

    let mut encoded = Vec::new();
    let quality = jpeg_quality.clamp(10, 100);
    let mut encoder = JpegEncoder::new_with_quality(&mut encoded, quality);
    encoder.encode(&rgb, w, h, ColorType::Rgb8.into())?;

    Ok(SomAnnotatedFrame {
        width: w,
        height: h,
        jpeg_bytes: Bytes::from(encoded),
        candidates,
        is_grid_fallback,
        redacted_regions_applied,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::ring_buffer::PixelFormat;
    use crate::protocol::binary::is_valid_hex_nonce64;

    fn gradient_test_frame(w: u32, h: u32) -> RawFrame {
        let mut buf = vec![0u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                let idx = ((y * w + x) * 4) as usize;
                buf[idx] = ((x * 255) / w.max(1)) as u8;
                buf[idx + 1] = ((y * 255) / h.max(1)) as u8;
                buf[idx + 2] = (((x + y) * 127) / (w + h).max(1)) as u8;
                buf[idx + 3] = 255;
            }
        }
        RawFrame {
            width: w,
            height: h,
            format: PixelFormat::Rgba,
            data: Bytes::from(buf),
            captured_at_ms: 1_000,
            captured_at_us: 1_000_000,
            seq: 7,
        }
    }

    fn make_ui_node(node_ref: &str, role: &str, label: &str, bounds: NormalizedBounds) -> UiNode {
        UiNode {
            actions: Some(vec!["click".into()]),
            bounds,
            checkable: None,
            checked: None,
            content_description: None,
            depth: Some(1),
            editable: Some(false),
            enabled: Some(true),
            focused: Some(false),
            interactive: true,
            label: Some(label.to_string()),
            package_name: None,
            password: None,
            node_ref: node_ref.to_string(),
            resource_id: Some(format!("id_{node_ref}")),
            role: role.to_string(),
            scrollable: None,
            selected: None,
            value: None,
        }
    }

    #[test]
    fn clean_dhash_is_computed_before_som_overlays_and_matches_live_frame_cas() {
        let frame = gradient_test_frame(320, 240);
        let nodes = vec![
            make_ui_node(
                "#1",
                "button",
                "Delete Repository",
                NormalizedBounds {
                    x: 100.0,
                    y: 100.0,
                    width: 300.0,
                    height: 150.0,
                },
            ),
            make_ui_node(
                "#2",
                "button",
                "Pay Now",
                NormalizedBounds {
                    x: 500.0,
                    y: 400.0,
                    width: 250.0,
                    height: 120.0,
                },
            ),
        ];

        let annotated = annotate_som_frame(&frame, &nodes, &[], "DP-1", true, None, 80).unwrap();
        assert_eq!(annotated.candidates.len(), 2);
        assert!(!annotated.is_grid_fallback);
        assert_eq!(&annotated.jpeg_bytes[0..2], &[0xFF, 0xD8]);

        assert_eq!(annotated.candidates[0].id, "e001");
        assert!(annotated.candidates[0]
            .suspect_risk_tags
            .contains(&RiskTag::DestructiveVerb));
        assert_eq!(annotated.candidates[1].id, "e002");
        assert!(annotated.candidates[1]
            .suspect_risk_tags
            .contains(&RiskTag::FinancialCommit));

        // Clean dHash computed directly on raw unannotated frame MUST equal candidate patch_dhash64
        // with 0 Hamming distance (proving SoM box/badge pixels did not pollute patch_dhash64).
        for cand in &annotated.candidates {
            assert!(is_valid_hex_nonce64(&cand.patch_dhash64));
            let expected_hash = parse_dhash64_hex(&cand.patch_dhash64).unwrap();
            let live_clean_hash = compute_patch_dhash64_on_frame(&frame, cand.bbox10k).unwrap();
            assert_eq!(
                dhash64_hamming_distance(expected_hash, live_clean_hash),
                0,
                "patch_dhash64 must match clean pre-overlay pixels exactly"
            );
        }
    }

    #[test]
    fn redaction_blacks_out_pixels_and_excludes_redacted_candidates() {
        let frame = gradient_test_frame(200, 100);
        let (_, _, mut rgba) = frame.to_rgba_bytes(None).unwrap();
        let rect = PixelRedactionRect {
            x: 50,
            y: 20,
            width: 100,
            height: 60,
        };
        let count = apply_redaction_masks_rgba(&mut rgba, 200, 100, &[rect]);
        assert_eq!(count, 1);

        // Every pixel inside (50..150, 20..80) must be solid opaque black [0, 0, 0, 255]
        for y in 20..80u32 {
            for x in 50..150u32 {
                let idx = ((y * 200 + x) * 4) as usize;
                assert_eq!(&rgba[idx..idx + 4], &[0, 0, 0, 255]);
            }
        }

        // Candidate centered inside redacted rect (x=500 -> px=100, y=500 -> py=50) is omitted
        let redacted_node = make_ui_node(
            "#secret",
            "textbox",
            "Vault Entry",
            NormalizedBounds {
                x: 400.0,
                y: 400.0,
                width: 200.0,
                height: 200.0,
            },
        );
        let visible_node = make_ui_node(
            "#visible",
            "button",
            "Send Message",
            NormalizedBounds {
                x: 20.0,
                y: 20.0,
                width: 150.0,
                height: 100.0,
            },
        );
        let annotated = annotate_som_frame(
            &frame,
            &[redacted_node, visible_node],
            &[rect],
            "DP-1",
            false,
            None,
            80,
        )
        .unwrap();
        assert_eq!(annotated.redacted_regions_applied, 1);
        assert_eq!(annotated.candidates.len(), 1);
        assert_eq!(annotated.candidates[0].label, "Send Message");
        assert!(annotated.candidates[0]
            .suspect_risk_tags
            .contains(&RiskTag::ExternalSend));
    }

    #[test]
    fn redaction_is_applied_in_full_frame_coordinates_before_roi_crop() {
        let mut buf = vec![0u8; 200 * 100 * 4];
        for px in buf.as_chunks_mut::<4>().0 {
            px.copy_from_slice(&[200, 100, 50, 255]);
        }
        let frame = RawFrame {
            width: 200,
            height: 100,
            format: PixelFormat::Rgba,
            data: Bytes::from(buf),
            captured_at_ms: 1_000,
            captured_at_us: 1_000_000,
            seq: 7,
        };
        let rect = PixelRedactionRect {
            x: 120,
            y: 20,
            width: 40,
            height: 40,
        };
        let roi = NormalizedBounds {
            x: 500.0,
            y: 0.0,
            width: 500.0,
            height: 1_000.0,
        };

        let (w, h, rgba, applied) = to_redacted_rgba(&frame, &[rect], Some(roi)).unwrap();
        assert_eq!((w, h, applied), (100, 100, 1));
        // Full-frame rect (120..160, 20..60) maps to (20..60, 20..60) in the ROI crop.
        for y in 20..60u32 {
            for x in 20..60u32 {
                let idx = ((y * 100 + x) * 4) as usize;
                assert_eq!(&rgba[idx..idx + 4], &[0, 0, 0, 255]);
            }
        }
        for (x, y) in [(10u32, 10u32), (80, 80), (19, 20), (60, 20)] {
            let idx = ((y * 100 + x) * 4) as usize;
            assert_eq!(
                &rgba[idx..idx + 4],
                &[200, 100, 50, 255],
                "pixel ({x},{y}) must remain untouched"
            );
        }
    }

    #[test]
    fn roi_redaction_filters_ui_nodes_using_full_frame_coordinates() {
        let frame = gradient_test_frame(200, 100);
        let rect = PixelRedactionRect {
            x: 120,
            y: 20,
            width: 40,
            height: 40,
        };
        let roi = NormalizedBounds {
            x: 500.0,
            y: 0.0,
            width: 500.0,
            height: 1_000.0,
        };

        // Normalized center (700, 400) maps to full-frame pixel (140, 40), inside the redaction.
        let redacted_node = make_ui_node(
            "#secret",
            "textbox",
            "Redacted Entry",
            NormalizedBounds {
                x: 600.0,
                y: 300.0,
                width: 200.0,
                height: 200.0,
            },
        );
        // Normalized center (200, 200) maps to full-frame pixel (40, 20), outside the redaction.
        let visible_node = make_ui_node(
            "#visible",
            "button",
            "Visible Button",
            NormalizedBounds {
                x: 100.0,
                y: 100.0,
                width: 200.0,
                height: 200.0,
            },
        );

        let annotated = annotate_som_frame(
            &frame,
            &[redacted_node, visible_node],
            &[rect],
            "DP-1",
            false,
            Some(roi),
            80,
        )
        .unwrap();
        assert_eq!(annotated.width, 100);
        assert_eq!(annotated.height, 100);
        assert_eq!(annotated.redacted_regions_applied, 1);
        assert_eq!(annotated.candidates.len(), 1);
        assert_eq!(annotated.candidates[0].label, "Visible Button");
    }

    #[test]
    fn caps_at_e240_and_falls_back_to_grid_15x10_when_ui_tree_empty() {
        let frame = gradient_test_frame(300, 200);

        // Empty UI tree -> 15x10 = 150 grid_15x10 candidates (e001..e150)
        let grid_res = annotate_som_frame(&frame, &[], &[], "DP-1", true, None, 75).unwrap();
        assert!(grid_res.is_grid_fallback);
        assert_eq!(grid_res.candidates.len(), 150);
        assert_eq!(grid_res.candidates[0].id, "e001");
        assert_eq!(grid_res.candidates[149].id, "e150");
        assert_eq!(grid_res.candidates[0].source, GroundingSource::Grid15x10);
        assert_eq!(&grid_res.jpeg_bytes[0..2], &[0xFF, 0xD8]);

        // 260 interactive nodes -> capped strictly at e001..e240
        let many_nodes: Vec<UiNode> = (0..260)
            .map(|i| {
                let col = (i % 20) as f64;
                let row = (i / 20) as f64;
                make_ui_node(
                    &format!("#{i}"),
                    "button",
                    &format!("Btn {i}"),
                    NormalizedBounds {
                        x: col * 50.0,
                        y: row * 70.0,
                        width: 40.0,
                        height: 50.0,
                    },
                )
            })
            .collect();
        let capped = annotate_som_frame(&frame, &many_nodes, &[], "DP-1", true, None, 75).unwrap();
        assert!(!capped.is_grid_fallback);
        assert_eq!(capped.candidates.len(), 240);
        assert_eq!(capped.candidates[0].id, "e001");
        assert_eq!(capped.candidates[239].id, "e240");
    }
}
