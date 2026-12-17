//! TSKB v1 binary wire protocol codec.
//!
//! Byte-for-byte compatible with `packages/contracts/src/device-control-binary.ts`:
//!
//! ```text
//! Offset  Size  Type   Field
//! 0..4    4     [u8]   Magic: b"TSKB" (0x54534B42)
//! 4       1     u8     Version: 1
//! 5       1     u8     Kind: 0x01=VideoChunk, 0x02=ObserveBinary, 0x03=FastInput, 0x04=PreviewImage
//! 6..8    2     u16BE  Flags: high byte = stream_slot (0..255), low byte = kind-specific flags
//! 8..12   4     u32BE  seq
//! 12..20  8     u64BE  timestamp_us
//! 20..24  4     u32BE  meta_len (max 256 * 1024)
//! 24..    M     [u8]   meta_bytes (UTF-8 JSON)
//! 24+M..  P     [u8]   payload_bytes
//! ```

use bytes::{BufMut, Bytes, BytesMut};
use serde::{Deserialize, Serialize};
use thiserror::Error;

pub const TSKB_MAGIC: [u8; 4] = *b"TSKB";
pub const TSKB_VERSION: u8 = 1;
pub const TSKB_HEADER_LEN: usize = 24;
pub const TSKB_MAX_META_LEN: usize = 256 * 1024;
pub const FAST_INPUT_PAYLOAD_LEN: usize = 16;
pub const TSKB_EXT_FENCE_V1: &str = "tskb_ext_fence_v1";

/// RFC 1982 half-space modulo comparison for 32-bit unsigned TSKB frame sequence numbers.
pub fn is_tskb_seq_newer(candidate: u32, baseline: u32) -> bool {
    (candidate.wrapping_sub(baseline) as i32) > 0
}

/// Validates a CSPRNG 64-bit hex daemon boot nonce (`^[0-9a-f]{16}$`).
pub fn is_valid_hex_nonce64(nonce: &str) -> bool {
    nonce.len() == 16
        && nonce
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Single-writer dual generation fence token + daemon boot nonce isolation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DualFenceToken {
    pub agent_boot_nonce: String,
    pub device_preempt_seq: u64,
    pub runner_run_epoch: u64,
    pub topology_version: u64,
}

/// Mandatory TSKB `0x03 FAST_INPUT` fence metadata when `tskb_ext_fence_v1` is negotiated.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "source")]
pub enum FastInputFenceMeta {
    #[serde(rename = "agent_fast_path", rename_all = "camelCase")]
    AgentFastPath {
        fence: DualFenceToken,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output_id: Option<String>,
    },
    #[serde(rename = "operator_takeover", rename_all = "camelCase")]
    OperatorTakeover {
        agent_boot_nonce: String,
        takeover_epoch: u64,
    },
}

impl FastInputFenceMeta {
    pub fn decode(meta_bytes: &[u8]) -> Result<Self, BinaryProtocolError> {
        if meta_bytes.is_empty() {
            return Err(BinaryProtocolError::InvalidFenceMeta(
                "empty fast-input fence metadata".into(),
            ));
        }
        let parsed: Self = serde_json::from_slice(meta_bytes)
            .map_err(|e| BinaryProtocolError::InvalidFenceMeta(e.to_string()))?;
        match &parsed {
            Self::AgentFastPath { fence, output_id } => {
                if !is_valid_hex_nonce64(&fence.agent_boot_nonce) {
                    return Err(BinaryProtocolError::InvalidFenceMeta(
                        "agentBootNonce must be 16 lowercase hex chars".into(),
                    ));
                }
                if let Some(oid) = output_id {
                    if oid.trim().is_empty() || oid.len() > 64 {
                        return Err(BinaryProtocolError::InvalidFenceMeta(
                            "outputId must be 1..=64 non-whitespace chars".into(),
                        ));
                    }
                }
            }
            Self::OperatorTakeover {
                agent_boot_nonce, ..
            } => {
                if !is_valid_hex_nonce64(agent_boot_nonce) {
                    return Err(BinaryProtocolError::InvalidFenceMeta(
                        "agentBootNonce must be 16 lowercase hex chars".into(),
                    ));
                }
            }
        }
        Ok(parsed)
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum BinaryProtocolError {
    #[error("frame too short: expected at least {expected} bytes, got {actual}")]
    FrameTooShort { expected: usize, actual: usize },
    #[error("invalid magic bytes: {0:?}")]
    InvalidMagic([u8; 4]),
    #[error("unsupported protocol version: {0}")]
    UnsupportedVersion(u8),
    #[error("unknown frame kind: 0x{0:02x}")]
    UnknownKind(u8),
    #[error("meta_len {0} exceeds maximum {TSKB_MAX_META_LEN}")]
    MetaTooLarge(usize),
    #[error("truncated frame: header declares meta_len={meta_len}, total frame len={actual}")]
    TruncatedMeta { meta_len: usize, actual: usize },
    #[error("invalid video codec id: {0}")]
    InvalidVideoCodec(u8),
    #[error("invalid image mime id: {0}")]
    InvalidImageMime(u8),
    #[error("invalid fast input action id: {0}")]
    InvalidFastInputAction(u8),
    #[error("invalid fast input payload length: expected {FAST_INPUT_PAYLOAD_LEN}, got {0}")]
    InvalidFastInputPayloadLen(usize),
    #[error("invalid fast input fence metadata: {0}")]
    InvalidFenceMeta(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FrameKind {
    VideoChunk = 0x01,
    ObserveBinary = 0x02,
    FastInput = 0x03,
    PreviewImage = 0x04,
}

impl TryFrom<u8> for FrameKind {
    type Error = BinaryProtocolError;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            0x01 => Ok(Self::VideoChunk),
            0x02 => Ok(Self::ObserveBinary),
            0x03 => Ok(Self::FastInput),
            0x04 => Ok(Self::PreviewImage),
            other => Err(BinaryProtocolError::UnknownKind(other)),
        }
    }
}

/// Unified 3-bit VideoCodecId table: 0=h264, 1=hevc, 2=av1, 3=jpeg
/// (byte-identical with `packages/contracts/src/device-control-binary.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum VideoCodecId {
    H264 = 0,
    Hevc = 1,
    Av1 = 2,
    Jpeg = 3,
}

impl VideoCodecId {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::H264 => "h264",
            Self::Hevc => "hevc",
            Self::Av1 => "av1",
            Self::Jpeg => "jpeg",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        match name.to_ascii_lowercase().as_str() {
            "h264" | "avc" => Some(Self::H264),
            "hevc" | "h265" => Some(Self::Hevc),
            "av1" => Some(Self::Av1),
            "jpeg" | "jpg" | "mjpeg" => Some(Self::Jpeg),
            _ => None,
        }
    }
}

impl TryFrom<u8> for VideoCodecId {
    type Error = BinaryProtocolError;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            0 => Ok(Self::H264),
            1 => Ok(Self::Hevc),
            2 => Ok(Self::Av1),
            3 => Ok(Self::Jpeg),
            other => Err(BinaryProtocolError::InvalidVideoCodec(other)),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum ImageMimeId {
    Png = 0,
    Jpeg = 1,
    Webp = 2,
}

impl ImageMimeId {
    pub fn as_mime_str(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Webp => "image/webp",
        }
    }
}

impl TryFrom<u8> for ImageMimeId {
    type Error = BinaryProtocolError;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            0 => Ok(Self::Png),
            1 => Ok(Self::Jpeg),
            2 => Ok(Self::Webp),
            other => Err(BinaryProtocolError::InvalidImageMime(other)),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FastInputAction {
    PointerMove = 0,
    PointerDown = 1,
    PointerUp = 2,
    Wheel = 3,
    KeyDown = 4,
    KeyUp = 5,
}

impl TryFrom<u8> for FastInputAction {
    type Error = BinaryProtocolError;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            0 => Ok(Self::PointerMove),
            1 => Ok(Self::PointerDown),
            2 => Ok(Self::PointerUp),
            3 => Ok(Self::Wheel),
            4 => Ok(Self::KeyDown),
            5 => Ok(Self::KeyUp),
            other => Err(BinaryProtocolError::InvalidFastInputAction(other)),
        }
    }
}

/// Bitmask constants for `FastInputPayload::modifiers`.
pub mod modifiers {
    pub const SHIFT: u16 = 1;
    pub const CTRL: u16 = 2;
    pub const ALT: u16 = 4;
    pub const META: u16 = 8;
}

/// 16-byte Big-Endian fast input payload carried in `TSKB` `0x03 FAST_INPUT` frames.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FastInputPayload {
    /// 0..=10000 => normalized 0.0..=1000.0
    pub x_tenths: u16,
    /// 0..=10000 => normalized 0.0..=1000.0
    pub y_tenths: u16,
    /// Mouse button (1..=5) or Linux evdev keycode
    pub code: u16,
    /// Bitmask: 1=Shift, 2=Ctrl, 4=Alt, 8=Meta
    pub modifiers: u16,
    pub delta_x: i32,
    pub delta_y: i32,
}

impl FastInputPayload {
    pub fn normalized_x(&self) -> f64 {
        (self.x_tenths.min(10_000) as f64) / 10.0
    }

    pub fn normalized_y(&self) -> f64 {
        (self.y_tenths.min(10_000) as f64) / 10.0
    }

    pub fn encode(&self) -> [u8; FAST_INPUT_PAYLOAD_LEN] {
        let mut buf = [0u8; FAST_INPUT_PAYLOAD_LEN];
        buf[0..2].copy_from_slice(&self.x_tenths.to_be_bytes());
        buf[2..4].copy_from_slice(&self.y_tenths.to_be_bytes());
        buf[4..6].copy_from_slice(&self.code.to_be_bytes());
        buf[6..8].copy_from_slice(&self.modifiers.to_be_bytes());
        buf[8..12].copy_from_slice(&self.delta_x.to_be_bytes());
        buf[12..16].copy_from_slice(&self.delta_y.to_be_bytes());
        buf
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, BinaryProtocolError> {
        if bytes.len() != FAST_INPUT_PAYLOAD_LEN {
            return Err(BinaryProtocolError::InvalidFastInputPayloadLen(bytes.len()));
        }
        Ok(Self {
            x_tenths: u16::from_be_bytes([bytes[0], bytes[1]]),
            y_tenths: u16::from_be_bytes([bytes[2], bytes[3]]),
            code: u16::from_be_bytes([bytes[4], bytes[5]]),
            modifiers: u16::from_be_bytes([bytes[6], bytes[7]]),
            delta_x: i32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]),
            delta_y: i32::from_be_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]),
        })
    }
}

/// Decoded TSKB v1 binary frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TskbFrame {
    pub kind: FrameKind,
    pub flags: u16,
    pub seq: u32,
    pub timestamp_us: u64,
    pub meta_bytes: Bytes,
    pub payload_bytes: Bytes,
}

impl TskbFrame {
    pub fn stream_slot(&self) -> u8 {
        ((self.flags >> 8) & 0xFF) as u8
    }

    pub fn low_flags(&self) -> u8 {
        (self.flags & 0xFF) as u8
    }

    pub fn pack_flags(stream_slot: u8, low_flags: u8) -> u16 {
        ((stream_slot as u16) << 8) | (low_flags as u16)
    }

    pub fn video_chunk_flags(stream_slot: u8, keyframe: bool, codec: VideoCodecId) -> u16 {
        let low = (if keyframe { 0x01 } else { 0x00 }) | (((codec as u8) & 0x07) << 1);
        Self::pack_flags(stream_slot, low)
    }

    pub fn image_flags(stream_slot: u8, mime: ImageMimeId) -> u16 {
        Self::pack_flags(stream_slot, (mime as u8) & 0x03)
    }

    pub fn fast_input_flags(stream_slot: u8, action: FastInputAction) -> u16 {
        Self::pack_flags(stream_slot, (action as u8) & 0x0F)
    }

    pub fn is_keyframe(&self) -> bool {
        (self.low_flags() & 0x01) != 0
    }

    pub fn video_codec(&self) -> Result<VideoCodecId, BinaryProtocolError> {
        VideoCodecId::try_from((self.low_flags() >> 1) & 0x07)
    }

    pub fn image_mime(&self) -> Result<ImageMimeId, BinaryProtocolError> {
        ImageMimeId::try_from(self.low_flags() & 0x03)
    }

    pub fn fast_input_action(&self) -> Result<FastInputAction, BinaryProtocolError> {
        FastInputAction::try_from(self.low_flags() & 0x0F)
    }

    pub fn decode_fence_meta(&self) -> Result<FastInputFenceMeta, BinaryProtocolError> {
        FastInputFenceMeta::decode(&self.meta_bytes)
    }

    pub fn new_video_chunk(
        stream_slot: u8,
        keyframe: bool,
        codec: VideoCodecId,
        seq: u32,
        timestamp_us: u64,
        meta_bytes: Bytes,
        payload_bytes: Bytes,
    ) -> Self {
        Self {
            kind: FrameKind::VideoChunk,
            flags: Self::video_chunk_flags(stream_slot, keyframe, codec),
            seq,
            timestamp_us,
            meta_bytes,
            payload_bytes,
        }
    }

    pub fn new_observe_binary(
        mime: ImageMimeId,
        seq: u32,
        timestamp_us: u64,
        meta_bytes: Bytes,
        payload_bytes: Bytes,
    ) -> Self {
        Self {
            kind: FrameKind::ObserveBinary,
            flags: Self::image_flags(0, mime),
            seq,
            timestamp_us,
            meta_bytes,
            payload_bytes,
        }
    }

    pub fn new_preview_image(
        stream_slot: u8,
        mime: ImageMimeId,
        seq: u32,
        timestamp_us: u64,
        meta_bytes: Bytes,
        payload_bytes: Bytes,
    ) -> Self {
        Self {
            kind: FrameKind::PreviewImage,
            flags: Self::image_flags(stream_slot, mime),
            seq,
            timestamp_us,
            meta_bytes,
            payload_bytes,
        }
    }

    pub fn new_fast_input(
        stream_slot: u8,
        action: FastInputAction,
        seq: u32,
        timestamp_us: u64,
        payload: FastInputPayload,
    ) -> Self {
        Self {
            kind: FrameKind::FastInput,
            flags: Self::fast_input_flags(stream_slot, action),
            seq,
            timestamp_us,
            meta_bytes: Bytes::new(),
            payload_bytes: Bytes::copy_from_slice(&payload.encode()),
        }
    }

    /// Constructs a `TSKB_EXT_FENCE_V1` fenced `0x03 FAST_INPUT` binary frame.
    pub fn new_fenced_fast_input(
        stream_slot: u8,
        action: FastInputAction,
        seq: u32,
        timestamp_us: u64,
        fence_meta: &FastInputFenceMeta,
        payload: FastInputPayload,
    ) -> Self {
        let meta_vec =
            serde_json::to_vec(fence_meta).expect("FastInputFenceMeta JSON serialization");
        Self {
            kind: FrameKind::FastInput,
            flags: Self::fast_input_flags(stream_slot, action),
            seq,
            timestamp_us,
            meta_bytes: Bytes::from(meta_vec),
            payload_bytes: Bytes::copy_from_slice(&payload.encode()),
        }
    }

    pub fn encode(&self) -> Result<Bytes, BinaryProtocolError> {
        let meta_len = self.meta_bytes.len();
        if meta_len > TSKB_MAX_META_LEN {
            return Err(BinaryProtocolError::MetaTooLarge(meta_len));
        }

        let mut buf =
            BytesMut::with_capacity(TSKB_HEADER_LEN + meta_len + self.payload_bytes.len());
        buf.put_slice(&TSKB_MAGIC);
        buf.put_u8(TSKB_VERSION);
        buf.put_u8(self.kind as u8);
        buf.put_u16(self.flags);
        buf.put_u32(self.seq);
        buf.put_u64(self.timestamp_us);
        buf.put_u32(meta_len as u32);
        buf.put_slice(&self.meta_bytes);
        buf.put_slice(&self.payload_bytes);
        Ok(buf.freeze())
    }

    pub fn decode(data: Bytes) -> Result<Self, BinaryProtocolError> {
        if data.len() < TSKB_HEADER_LEN {
            return Err(BinaryProtocolError::FrameTooShort {
                expected: TSKB_HEADER_LEN,
                actual: data.len(),
            });
        }

        let magic: [u8; 4] = [data[0], data[1], data[2], data[3]];
        if magic != TSKB_MAGIC {
            return Err(BinaryProtocolError::InvalidMagic(magic));
        }

        let version = data[4];
        if version != TSKB_VERSION {
            return Err(BinaryProtocolError::UnsupportedVersion(version));
        }

        let kind = FrameKind::try_from(data[5])?;
        let flags = u16::from_be_bytes([data[6], data[7]]);
        let seq = u32::from_be_bytes([data[8], data[9], data[10], data[11]]);
        let timestamp_us = u64::from_be_bytes([
            data[12], data[13], data[14], data[15], data[16], data[17], data[18], data[19],
        ]);
        let meta_len = u32::from_be_bytes([data[20], data[21], data[22], data[23]]) as usize;

        if meta_len > TSKB_MAX_META_LEN {
            return Err(BinaryProtocolError::MetaTooLarge(meta_len));
        }

        let payload_offset = TSKB_HEADER_LEN + meta_len;
        if data.len() < payload_offset {
            return Err(BinaryProtocolError::TruncatedMeta {
                meta_len,
                actual: data.len(),
            });
        }

        let meta_bytes = data.slice(TSKB_HEADER_LEN..payload_offset);
        let payload_bytes = data.slice(payload_offset..);

        Ok(Self {
            kind,
            flags,
            seq,
            timestamp_us,
            meta_bytes,
            payload_bytes,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn video_codec_golden_vectors_match_typescript_contract() {
        let golden: &[(VideoCodecId, bool, u16, &str)] = &[
            (VideoCodecId::H264, true, 0x0701, "h264"),
            (VideoCodecId::H264, false, 0x0700, "h264"),
            (VideoCodecId::Hevc, true, 0x0703, "hevc"),
            (VideoCodecId::Hevc, false, 0x0702, "hevc"),
            (VideoCodecId::Av1, true, 0x0705, "av1"),
            (VideoCodecId::Av1, false, 0x0704, "av1"),
            (VideoCodecId::Jpeg, true, 0x0707, "jpeg"),
            (VideoCodecId::Jpeg, false, 0x0706, "jpeg"),
        ];

        for &(codec, keyframe, expected_flags, expected_name) in golden {
            assert_eq!(codec.as_str(), expected_name);
            assert_eq!(VideoCodecId::from_name(expected_name), Some(codec));
            let flags = TskbFrame::video_chunk_flags(7, keyframe, codec);
            assert_eq!(
                flags, expected_flags,
                "mismatch for ({codec:?}, keyframe={keyframe})"
            );

            let frame = TskbFrame::new_video_chunk(
                7,
                keyframe,
                codec,
                42,
                1_700_000_000_123_456,
                Bytes::new(),
                Bytes::from_static(&[0xAA, 0xBB]),
            );
            let encoded = frame.encode().unwrap();
            assert_eq!(u16::from_be_bytes([encoded[6], encoded[7]]), expected_flags);
            let decoded = TskbFrame::decode(encoded).unwrap();
            assert_eq!(decoded.stream_slot(), 7);
            assert_eq!(decoded.is_keyframe(), keyframe);
            assert_eq!(decoded.video_codec().unwrap(), codec);
        }

        assert!(matches!(
            VideoCodecId::try_from(4),
            Err(BinaryProtocolError::InvalidVideoCodec(4))
        ));
    }

    #[test]
    fn tskb_seq_wraparound_comparison_matches_rfc1982() {
        assert!(is_tskb_seq_newer(2, 1));
        assert!(!is_tskb_seq_newer(1, 2));
        assert!(!is_tskb_seq_newer(5, 5));
        assert!(is_tskb_seq_newer(0x0000_0000, 0xFFFF_FFFF));
        assert!(is_tskb_seq_newer(0x0000_0010, 0xFFFF_FFF0));
        assert!(!is_tskb_seq_newer(0xFFFF_FFF0, 0x0000_0010));
    }

    #[test]
    fn fenced_fast_input_roundtrip_for_agent_and_operator_takeover() {
        let payload = FastInputPayload {
            x_tenths: 5_000,
            y_tenths: 5_000,
            code: 1,
            modifiers: 0,
            delta_x: 0,
            delta_y: 0,
        };
        let agent_meta = FastInputFenceMeta::AgentFastPath {
            fence: DualFenceToken {
                agent_boot_nonce: "0123456789abcdef".into(),
                device_preempt_seq: 3,
                runner_run_epoch: 11,
                topology_version: 2,
            },
            output_id: Some("DP-1".into()),
        };
        let frame = TskbFrame::new_fenced_fast_input(
            0,
            FastInputAction::PointerDown,
            9,
            123_456,
            &agent_meta,
            payload,
        );
        let wire = frame.encode().unwrap();
        let decoded = TskbFrame::decode(wire).unwrap();
        assert_eq!(decoded.decode_fence_meta().unwrap(), agent_meta);
        let json_val: serde_json::Value = serde_json::from_slice(&decoded.meta_bytes).unwrap();
        assert_eq!(json_val["source"], "agent_fast_path");
        assert_eq!(json_val["outputId"], "DP-1");
        assert_eq!(json_val["fence"]["agentBootNonce"], "0123456789abcdef");
        assert_eq!(json_val["fence"]["devicePreemptSeq"], 3);
        assert_eq!(json_val["fence"]["runnerRunEpoch"], 11);
        assert_eq!(json_val["fence"]["topologyVersion"], 2);

        let operator_meta = FastInputFenceMeta::OperatorTakeover {
            agent_boot_nonce: "0123456789abcdef".into(),
            takeover_epoch: 1,
        };
        let op_frame = TskbFrame::new_fenced_fast_input(
            0,
            FastInputAction::PointerMove,
            10,
            123_999,
            &operator_meta,
            payload,
        );
        let dec_op = TskbFrame::decode(op_frame.encode().unwrap()).unwrap();
        assert_eq!(dec_op.decode_fence_meta().unwrap(), operator_meta);
        let op_json: serde_json::Value = serde_json::from_slice(&dec_op.meta_bytes).unwrap();
        assert_eq!(op_json["source"], "operator_takeover");
        assert_eq!(op_json["agentBootNonce"], "0123456789abcdef");
        assert_eq!(op_json["takeoverEpoch"], 1);

        // Empty meta is rejected by decode_fence_meta
        let unfenced = TskbFrame::new_fast_input(0, FastInputAction::PointerMove, 1, 0, payload);
        assert!(unfenced.decode_fence_meta().is_err());
    }

    #[test]
    fn video_chunk_header_byte_layout_exact() {
        let meta = Bytes::from_static(br#"{"streamId":"s1","targetId":"linux:0"}"#);
        let payload = Bytes::from_static(&[0x00, 0x00, 0x00, 0x01, 0x65, 0x88]);
        let frame = TskbFrame::new_video_chunk(
            7,
            true,
            VideoCodecId::Hevc,
            42,
            1_700_000_000_123_456,
            meta.clone(),
            payload.clone(),
        );
        let encoded = frame.encode().unwrap();

        assert_eq!(&encoded[0..4], b"TSKB");
        assert_eq!(encoded[4], 1);
        assert_eq!(encoded[5], 0x01);
        assert_eq!(&encoded[6..8], &[0x07, 0x03]);
        assert_eq!(&encoded[8..12], &42u32.to_be_bytes());
        assert_eq!(&encoded[12..20], &1_700_000_000_123_456u64.to_be_bytes());
        assert_eq!(&encoded[20..24], &(meta.len() as u32).to_be_bytes());
        assert_eq!(&encoded[24..24 + meta.len()], &meta[..]);
        assert_eq!(&encoded[24 + meta.len()..], &payload[..]);

        let decoded = TskbFrame::decode(encoded).unwrap();
        assert_eq!(decoded, frame);
        assert_eq!(decoded.stream_slot(), 7);
        assert!(decoded.is_keyframe());
        assert_eq!(decoded.video_codec().unwrap(), VideoCodecId::Hevc);
    }

    #[test]
    fn delta_video_chunk_has_24_byte_overhead_only() {
        let payload = Bytes::from_static(&[0x00, 0x00, 0x00, 0x01, 0x41, 0x9A]);
        let frame = TskbFrame::new_video_chunk(
            3,
            false,
            VideoCodecId::H264,
            43,
            999,
            Bytes::new(),
            payload.clone(),
        );
        let encoded = frame.encode().unwrap();
        assert_eq!(encoded.len(), 24 + payload.len());
        assert_eq!(&encoded[20..24], &[0, 0, 0, 0]);
        let decoded = TskbFrame::decode(encoded).unwrap();
        assert!(!decoded.is_keyframe());
        assert_eq!(decoded.video_codec().unwrap(), VideoCodecId::H264);
        assert!(decoded.meta_bytes.is_empty());
    }

    #[test]
    fn observe_binary_and_preview_image_mime_flags() {
        let frame = TskbFrame::new_observe_binary(
            ImageMimeId::Jpeg,
            10,
            1234,
            Bytes::from_static(b"{}"),
            Bytes::from_static(&[0xFF, 0xD8, 0xFF]),
        );
        let encoded = frame.encode().unwrap();
        assert_eq!(encoded[5], 0x02);
        assert_eq!(&encoded[6..8], &[0x00, 0x01]);
        let decoded = TskbFrame::decode(encoded).unwrap();
        assert_eq!(decoded.image_mime().unwrap(), ImageMimeId::Jpeg);

        let preview = TskbFrame::new_preview_image(
            2,
            ImageMimeId::Webp,
            11,
            5678,
            Bytes::new(),
            Bytes::from_static(b"RIFF"),
        );
        let enc_prev = preview.encode().unwrap();
        assert_eq!(enc_prev[5], 0x04);
        assert_eq!(&enc_prev[6..8], &[0x02, 0x02]);
        let dec_prev = TskbFrame::decode(enc_prev).unwrap();
        assert_eq!(dec_prev.stream_slot(), 2);
        assert_eq!(dec_prev.image_mime().unwrap(), ImageMimeId::Webp);
    }

    #[test]
    fn fast_input_16_byte_be_roundtrip() {
        let payload = FastInputPayload {
            x_tenths: 5_005,
            y_tenths: 9_999,
            code: 272,
            modifiers: modifiers::CTRL | modifiers::SHIFT,
            delta_x: -120,
            delta_y: 240,
        };
        let raw = payload.encode();
        assert_eq!(raw.len(), 16);
        assert_eq!(&raw[0..2], &5005u16.to_be_bytes());
        assert_eq!(&raw[2..4], &9999u16.to_be_bytes());
        assert_eq!(&raw[4..6], &272u16.to_be_bytes());
        assert_eq!(&raw[6..8], &3u16.to_be_bytes());
        assert_eq!(&raw[8..12], &(-120i32).to_be_bytes());
        assert_eq!(&raw[12..16], &240i32.to_be_bytes());

        let decoded = FastInputPayload::decode(&raw).unwrap();
        assert_eq!(decoded, payload);
        assert!((decoded.normalized_x() - 500.5).abs() < f64::EPSILON);
        assert!((decoded.normalized_y() - 999.9).abs() < f64::EPSILON);

        let frame = TskbFrame::new_fast_input(1, FastInputAction::Wheel, 7, 8888, payload);
        let encoded = frame.encode().unwrap();
        assert_eq!(encoded.len(), 24 + 16);
        let dec_frame = TskbFrame::decode(encoded).unwrap();
        assert_eq!(dec_frame.kind, FrameKind::FastInput);
        assert_eq!(dec_frame.stream_slot(), 1);
        assert_eq!(
            dec_frame.fast_input_action().unwrap(),
            FastInputAction::Wheel
        );
        assert_eq!(
            FastInputPayload::decode(&dec_frame.payload_bytes).unwrap(),
            payload
        );
    }

    #[test]
    fn rejects_invalid_frames() {
        assert!(matches!(
            TskbFrame::decode(Bytes::from_static(b"short")),
            Err(BinaryProtocolError::FrameTooShort { .. })
        ));

        let mut bad_magic = vec![0u8; 24];
        bad_magic[0..4].copy_from_slice(b"NOPE");
        assert!(matches!(
            TskbFrame::decode(Bytes::from(bad_magic)),
            Err(BinaryProtocolError::InvalidMagic(_))
        ));

        let mut bad_meta = vec![0u8; 24];
        bad_meta[0..4].copy_from_slice(b"TSKB");
        bad_meta[4] = 1;
        bad_meta[5] = 0x01;
        bad_meta[20..24].copy_from_slice(&((TSKB_MAX_META_LEN + 1) as u32).to_be_bytes());
        assert!(matches!(
            TskbFrame::decode(Bytes::from(bad_meta)),
            Err(BinaryProtocolError::MetaTooLarge(_))
        ));
    }
}
