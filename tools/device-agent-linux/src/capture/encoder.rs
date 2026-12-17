//! Low-latency video encoder pipeline:
//! - FFmpeg VA-API / NVENC / libx264 (and HEVC) Annex-B pipe encoder with `bf=0`,
//!   `repeat-headers`, Annex-B NALU splitting, inline SPS/PPS on keyframes, and
//!   dynamic H.264 SPS RFC 6381 `avc1.XXYYZZ` codec string extraction.
//! - Fast `image`-crate JPEG fallback encoder for `codec == "jpeg"` (`0x04 PREVIEW_IMAGE`).

use crate::capture::ring_buffer::RawFrame;
use crate::protocol::binary::{ImageMimeId, VideoCodecId};
use anyhow::{anyhow, Context, Result};
use bytes::{Bytes, BytesMut};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, OnceCell};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HwEncoderKind {
    H264Vaapi,
    H264Nvenc,
    LibX264,
    HevcVaapi,
    HevcNvenc,
    LibX265,
}

impl HwEncoderKind {
    pub fn ffmpeg_name(self) -> &'static str {
        match self {
            Self::H264Vaapi => "h264_vaapi",
            Self::H264Nvenc => "h264_nvenc",
            Self::LibX264 => "libx264",
            Self::HevcVaapi => "hevc_vaapi",
            Self::HevcNvenc => "hevc_nvenc",
            Self::LibX265 => "libx265",
        }
    }

    pub fn codec_id(self) -> VideoCodecId {
        match self {
            Self::H264Vaapi | Self::H264Nvenc | Self::LibX264 => VideoCodecId::H264,
            Self::HevcVaapi | Self::HevcNvenc | Self::LibX265 => VideoCodecId::Hevc,
        }
    }
}

/// Encoder selection override, e.g. `TSUKAIMA_DEVICE_AGENT_ENCODER=software`.
pub const ENCODER_OVERRIDE_ENV: &str = "TSUKAIMA_DEVICE_AGENT_ENCODER";
const ENCODER_CHECK_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone)]
pub struct EncoderConfig {
    /// Size of the raw RGBA frames written to the encoder (the capture size).
    pub input_width: u32,
    pub input_height: u32,
    /// Size of the encoded stream. When it differs from the input, ffmpeg scales
    /// (on the GPU for VA-API) instead of the caller resizing frames.
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub codec: VideoCodecId,
    pub keyint_frames: u32,
}

#[derive(Debug, Clone)]
pub struct EncodedVideoUnit {
    pub data: Bytes,
    pub keyframe: bool,
    pub codec: VideoCodecId,
    pub codec_string: Option<String>,
}

/// How the VA-API filter graph converts RGBA input.
#[derive(Debug, Clone)]
struct VaapiSetup {
    device: PathBuf,
    /// `hwupload,scale_vaapi=format=nv12`: colour conversion and scaling run on the GPU.
    /// Falls back to converting on the CPU (`format=nv12,hwupload`) for drivers that
    /// cannot take RGB surfaces, which burns far more CPU.
    gpu_convert: bool,
}

static VAAPI_SETUP: OnceLock<VaapiSetup> = OnceLock::new();
static H264_KIND: OnceCell<HwEncoderKind> = OnceCell::const_new();
static HEVC_KIND: OnceCell<HwEncoderKind> = OnceCell::const_new();

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EncoderPreference {
    Auto,
    Software,
    Vaapi,
    Nvenc,
}

fn encoder_preference() -> EncoderPreference {
    match std::env::var(ENCODER_OVERRIDE_ENV)
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "software" | "cpu" | "x264" => EncoderPreference::Software,
        "vaapi" => EncoderPreference::Vaapi,
        "nvenc" | "nvidia" => EncoderPreference::Nvenc,
        _ => EncoderPreference::Auto,
    }
}

/// Every `/dev/dri/renderD*` node, lowest first. Hybrid machines often expose a working
/// GPU on a node other than `renderD128`, so each one is tried.
fn vaapi_render_nodes() -> Vec<PathBuf> {
    let mut nodes: Vec<PathBuf> = std::fs::read_dir("/dev/dri")
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("renderD"))
        })
        .collect();
    nodes.sort();
    nodes
}

fn vaapi_filter(gpu_convert: bool, scale: Option<(u32, u32)>) -> String {
    match (gpu_convert, scale) {
        (true, Some((w, h))) => format!("hwupload,scale_vaapi=w={w}:h={h}:format=nv12"),
        (true, None) => "hwupload,scale_vaapi=format=nv12".to_string(),
        (false, Some((w, h))) => format!("scale={w}:{h},format=nv12,hwupload"),
        (false, None) => "format=nv12,hwupload".to_string(),
    }
}

/// Runs a tiny real encode so a listed-but-unusable encoder (missing driver, no CUDA
/// libs, wrong render node) is never selected.
async fn ffmpeg_check(extra_input: &[&str], filter: Option<&str>, encoder: &str) -> bool {
    let mut cmd = Command::new("ffmpeg");
    cmd.args(["-hide_banner", "-loglevel", "error"]);
    cmd.args(extra_input);
    cmd.args([
        "-f",
        "lavfi",
        "-i",
        "color=c=black:s=256x256:d=0.3:r=10,format=rgba",
    ]);
    if let Some(filter) = filter {
        cmd.args(["-vf", filter]);
    } else {
        cmd.args(["-pix_fmt", "yuv420p"]);
    }
    cmd.args(["-c:v", encoder, "-frames:v", "2", "-f", "null", "-"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    matches!(
        tokio::time::timeout(ENCODER_CHECK_TIMEOUT, cmd.status()).await,
        Ok(Ok(status)) if status.success()
    )
}

async fn select_vaapi(encoder: &str) -> Option<VaapiSetup> {
    for device in vaapi_render_nodes() {
        let device_arg = device.to_string_lossy().to_string();
        let input = ["-vaapi_device", device_arg.as_str()];
        for gpu_convert in [true, false] {
            let filter = vaapi_filter(gpu_convert, None);
            if ffmpeg_check(&input, Some(&filter), encoder).await {
                return Some(VaapiSetup {
                    device,
                    gpu_convert,
                });
            }
        }
    }
    None
}

async fn select_encoder(codec: VideoCodecId, listed: &str) -> Result<HwEncoderKind> {
    let (vaapi, nvenc, software, vaapi_kind, nvenc_kind, software_kind) = match codec {
        VideoCodecId::H264 => (
            "h264_vaapi",
            "h264_nvenc",
            "libx264",
            HwEncoderKind::H264Vaapi,
            HwEncoderKind::H264Nvenc,
            HwEncoderKind::LibX264,
        ),
        _ => (
            "hevc_vaapi",
            "hevc_nvenc",
            "libx265",
            HwEncoderKind::HevcVaapi,
            HwEncoderKind::HevcNvenc,
            HwEncoderKind::LibX265,
        ),
    };
    let preference = encoder_preference();
    let try_hw = preference != EncoderPreference::Software;

    if try_hw
        && matches!(
            preference,
            EncoderPreference::Auto | EncoderPreference::Vaapi
        )
        && listed.contains(vaapi)
    {
        if let Some(setup) = select_vaapi(vaapi).await {
            tracing::info!(
                encoder = vaapi,
                device = %setup.device.display(),
                gpu_convert = setup.gpu_convert,
                "video encoder: using VA-API hardware encoding"
            );
            // The first successful probe decides the render node for every later stream.
            let _ = VAAPI_SETUP.set(setup);
            return Ok(vaapi_kind);
        }
        tracing::warn!(
            encoder = vaapi,
            "VA-API listed by ffmpeg but no render node could encode"
        );
    }
    if try_hw
        && matches!(
            preference,
            EncoderPreference::Auto | EncoderPreference::Nvenc
        )
        && listed.contains(nvenc)
        && Path::new("/dev/nvidia0").exists()
    {
        if ffmpeg_check(&[], None, nvenc).await {
            tracing::info!(
                encoder = nvenc,
                "video encoder: using NVENC hardware encoding"
            );
            return Ok(nvenc_kind);
        }
        tracing::warn!(
            encoder = nvenc,
            "NVENC listed by ffmpeg but a test encode failed"
        );
    }
    if matches!(
        preference,
        EncoderPreference::Vaapi | EncoderPreference::Nvenc
    ) {
        return Err(anyhow!(
            "{ENCODER_OVERRIDE_ENV} requested a hardware encoder that is not usable on this host"
        ));
    }
    if listed.contains(software) {
        tracing::info!(
            encoder = software,
            "video encoder: using CPU software encoding (no usable GPU encoder)"
        );
        return Ok(software_kind);
    }
    Err(anyhow!("no supported {codec:?} encoder found in ffmpeg"))
}

/// Probes `ffmpeg -hide_banner -encoders`, verifies candidates with a real test encode and
/// selects the best available hardware or software encoder. The result is cached per codec.
pub async fn probe_best_encoder(codec: VideoCodecId) -> Result<HwEncoderKind> {
    let cell = match codec {
        VideoCodecId::Av1 => {
            return Err(anyhow!(
                "UnsupportedCodec: av1 Annex-B pipe encoder is not enabled on Linux device-agent"
            ));
        }
        VideoCodecId::Jpeg => {
            return Err(anyhow!(
                "UnsupportedCodec: jpeg uses still-frame 0x04 PREVIEW_IMAGE encoding, not Annex-B video pipe"
            ));
        }
        VideoCodecId::H264 => &H264_KIND,
        VideoCodecId::Hevc => &HEVC_KIND,
    };
    cell.get_or_try_init(|| async {
        let output = Command::new("ffmpeg")
            .args(["-hide_banner", "-encoders"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .await
            .context("failed to execute ffmpeg for encoder probe")?;
        if !output.status.success() {
            return Err(anyhow!("ffmpeg -encoders exited with {}", output.status));
        }
        select_encoder(codec, &String::from_utf8_lossy(&output.stdout)).await
    })
    .await
    .copied()
}

/// Human-readable description of the encoder the agent will actually use for `codec`
/// (runs the same verified probe as streaming), for `doctor` and logs.
pub async fn describe_selected_encoder(codec: VideoCodecId) -> Result<String> {
    let kind = probe_best_encoder(codec).await?;
    let detail = match (kind, VAAPI_SETUP.get()) {
        (HwEncoderKind::H264Vaapi | HwEncoderKind::HevcVaapi, Some(setup)) => format!(
            "{} on {} ({} colour conversion)",
            kind.ffmpeg_name(),
            setup.device.display(),
            if setup.gpu_convert { "GPU" } else { "CPU" }
        ),
        (HwEncoderKind::LibX264 | HwEncoderKind::LibX265, _) => {
            format!("{} (CPU software encoding)", kind.ffmpeg_name())
        }
        _ => kind.ffmpeg_name().to_string(),
    };
    Ok(detail)
}

/// Largest size that fits `max_width`/`max_height` while keeping the aspect ratio. Never
/// upscales; each side is rounded down to an even number as required by 4:2:0 encoders.
pub fn fit_output_size(
    src_width: u32,
    src_height: u32,
    max_width: Option<u32>,
    max_height: Option<u32>,
) -> (u32, u32) {
    let mut scale = 1.0_f64;
    if let Some(max) = max_width.filter(|m| *m > 0 && *m < src_width) {
        scale = scale.min(f64::from(max) / f64::from(src_width));
    }
    if let Some(max) = max_height.filter(|m| *m > 0 && *m < src_height) {
        scale = scale.min(f64::from(max) / f64::from(src_height));
    }
    let side = |src: u32| ((f64::from(src) * scale).round() as u32 & !1).max(2);
    (side(src_width), side(src_height))
}

/// Parses an H.264 SPS NALU (without Annex-B start code) into an RFC 6381
/// codec string such as `avc1.42C01F` or `avc1.640028`.
pub fn parse_h264_sps_codec_string(sps_nalu: &[u8]) -> Option<String> {
    if sps_nalu.len() < 4 {
        return None;
    }
    let nal_type = sps_nalu[0] & 0x1F;
    if nal_type != 7 {
        return None;
    }
    let profile_idc = sps_nalu[1];
    let constraint_flags = sps_nalu[2];
    let level_idc = sps_nalu[3];
    Some(format!(
        "avc1.{profile_idc:02X}{constraint_flags:02X}{level_idc:02X}"
    ))
}

/// A parsed Annex-B NALU (slice excludes start code).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnnexBNalu {
    pub data: Bytes,
}

/// Incremental Annex-B byte-stream NALU splitter supporting both 3-byte
/// (`0x00 0x00 0x01`) and 4-byte (`0x00 0x00 0x00 0x01`) start codes.
#[derive(Debug, Default)]
pub struct AnnexBSplitter {
    buf: BytesMut,
}

impl AnnexBSplitter {
    pub fn new() -> Self {
        Self {
            buf: BytesMut::with_capacity(64 * 1024),
        }
    }

    pub fn push(&mut self, chunk: &[u8]) -> Vec<AnnexBNalu> {
        self.buf.extend_from_slice(chunk);
        let mut nalus = Vec::new();
        let positions = find_start_codes(&self.buf);
        if positions.len() < 2 {
            return nalus;
        }
        for pair in positions.windows(2) {
            let (start_pos, start_len) = pair[0];
            let (next_pos, _) = pair[1];
            let nalu_start = start_pos + start_len;
            if nalu_start < next_pos {
                nalus.push(AnnexBNalu {
                    data: Bytes::copy_from_slice(&self.buf[nalu_start..next_pos]),
                });
            }
        }
        let (last_pos, _) = *positions.last().unwrap();
        let _ = self.buf.split_to(last_pos);
        nalus
    }

    pub fn flush(&mut self) -> Vec<AnnexBNalu> {
        let mut nalus = Vec::new();
        let positions = find_start_codes(&self.buf);
        if positions.is_empty() {
            self.buf.clear();
            return nalus;
        }
        for (idx, &(start_pos, start_len)) in positions.iter().enumerate() {
            let nalu_start = start_pos + start_len;
            let nalu_end = positions
                .get(idx + 1)
                .map(|&(p, _)| p)
                .unwrap_or(self.buf.len());
            if nalu_start < nalu_end {
                nalus.push(AnnexBNalu {
                    data: Bytes::copy_from_slice(&self.buf[nalu_start..nalu_end]),
                });
            }
        }
        self.buf.clear();
        nalus
    }
}

fn find_start_codes(data: &[u8]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut i = 0;
    while i + 3 <= data.len() {
        if data[i] == 0 && data[i + 1] == 0 {
            if i + 4 <= data.len() && data[i + 2] == 0 && data[i + 3] == 1 {
                out.push((i, 4));
                i += 4;
                continue;
            } else if data[i + 2] == 1 {
                out.push((i, 3));
                i += 3;
                continue;
            }
        }
        i += 1;
    }
    out
}

/// Assembles NALUs into Annex-B access units, caching SPS/PPS (and VPS for HEVC)
/// so every IDR keyframe carries inline parameter sets and RFC 6381 codec string.
pub struct AccessUnitAssembler {
    codec: VideoCodecId,
    splitter: AnnexBSplitter,
    cached_vps: Option<Bytes>,
    cached_sps: Option<Bytes>,
    cached_pps: Option<Bytes>,
    codec_string: Option<String>,
}

impl AccessUnitAssembler {
    pub fn new(codec: VideoCodecId) -> Self {
        Self {
            codec,
            splitter: AnnexBSplitter::new(),
            cached_vps: None,
            cached_sps: None,
            cached_pps: None,
            codec_string: None,
        }
    }

    fn ensure_annex_b_supported(&self) -> Result<()> {
        match self.codec {
            VideoCodecId::H264 | VideoCodecId::Hevc => Ok(()),
            VideoCodecId::Av1 => Err(anyhow!(
                "UnsupportedCodec: av1 uses OBU framing and cannot be routed into Annex-B assembler"
            )),
            VideoCodecId::Jpeg => Err(anyhow!(
                "UnsupportedCodec: jpeg is a still-frame format and cannot be routed into Annex-B assembler"
            )),
        }
    }

    /// Pushes a raw byte chunk into the Annex-B splitter and assembles complete access units.
    pub fn push_chunk(&mut self, chunk: &[u8]) -> Result<Vec<EncodedVideoUnit>> {
        self.ensure_annex_b_supported()?;
        let nalus = self.splitter.push(chunk);
        let mut units = Vec::new();
        for nalu in nalus {
            if let Some(unit) = self.ingest_nalu(nalu)? {
                units.push(unit);
            }
        }
        Ok(units)
    }

    /// Flushes any trailing buffered Annex-B NALU into access units.
    pub fn flush(&mut self) -> Result<Vec<EncodedVideoUnit>> {
        self.ensure_annex_b_supported()?;
        let nalus = self.splitter.flush();
        let mut units = Vec::new();
        for nalu in nalus {
            if let Some(unit) = self.ingest_nalu(nalu)? {
                units.push(unit);
            }
        }
        Ok(units)
    }

    pub fn ingest_nalu(&mut self, nalu: AnnexBNalu) -> Result<Option<EncodedVideoUnit>> {
        self.ensure_annex_b_supported()?;
        if nalu.data.is_empty() {
            return Ok(None);
        }
        match self.codec {
            VideoCodecId::H264 => {
                let nal_type = nalu.data[0] & 0x1F;
                match nal_type {
                    7 => {
                        if let Some(cs) = parse_h264_sps_codec_string(&nalu.data) {
                            self.codec_string = Some(cs);
                        }
                        self.cached_sps = Some(nalu.data);
                        Ok(None)
                    }
                    8 => {
                        self.cached_pps = Some(nalu.data);
                        Ok(None)
                    }
                    5 => {
                        let mut out = BytesMut::new();
                        if let Some(ref sps) = self.cached_sps {
                            out.extend_from_slice(&[0, 0, 0, 1]);
                            out.extend_from_slice(sps);
                        }
                        if let Some(ref pps) = self.cached_pps {
                            out.extend_from_slice(&[0, 0, 0, 1]);
                            out.extend_from_slice(pps);
                        }
                        out.extend_from_slice(&[0, 0, 0, 1]);
                        out.extend_from_slice(&nalu.data);
                        Ok(Some(EncodedVideoUnit {
                            data: out.freeze(),
                            keyframe: true,
                            codec: VideoCodecId::H264,
                            codec_string: self.codec_string.clone(),
                        }))
                    }
                    1 => {
                        let mut out = BytesMut::with_capacity(4 + nalu.data.len());
                        out.extend_from_slice(&[0, 0, 0, 1]);
                        out.extend_from_slice(&nalu.data);
                        Ok(Some(EncodedVideoUnit {
                            data: out.freeze(),
                            keyframe: false,
                            codec: VideoCodecId::H264,
                            codec_string: None,
                        }))
                    }
                    _ => Ok(None),
                }
            }
            VideoCodecId::Hevc => {
                let nal_type = (nalu.data[0] >> 1) & 0x3F;
                match nal_type {
                    32 => {
                        self.cached_vps = Some(nalu.data);
                        Ok(None)
                    }
                    33 => {
                        self.cached_sps = Some(nalu.data);
                        self.codec_string = Some("hvc1.1.6.L93.B0".to_string());
                        Ok(None)
                    }
                    34 => {
                        self.cached_pps = Some(nalu.data);
                        Ok(None)
                    }
                    19 | 20 => {
                        let mut out = BytesMut::new();
                        if let Some(ref vps) = self.cached_vps {
                            out.extend_from_slice(&[0, 0, 0, 1]);
                            out.extend_from_slice(vps);
                        }
                        if let Some(ref sps) = self.cached_sps {
                            out.extend_from_slice(&[0, 0, 0, 1]);
                            out.extend_from_slice(sps);
                        }
                        if let Some(ref pps) = self.cached_pps {
                            out.extend_from_slice(&[0, 0, 0, 1]);
                            out.extend_from_slice(pps);
                        }
                        out.extend_from_slice(&[0, 0, 0, 1]);
                        out.extend_from_slice(&nalu.data);
                        Ok(Some(EncodedVideoUnit {
                            data: out.freeze(),
                            keyframe: true,
                            codec: VideoCodecId::Hevc,
                            codec_string: self.codec_string.clone(),
                        }))
                    }
                    0 | 1 => {
                        let mut out = BytesMut::with_capacity(4 + nalu.data.len());
                        out.extend_from_slice(&[0, 0, 0, 1]);
                        out.extend_from_slice(&nalu.data);
                        Ok(Some(EncodedVideoUnit {
                            data: out.freeze(),
                            keyframe: false,
                            codec: VideoCodecId::Hevc,
                            codec_string: None,
                        }))
                    }
                    _ => Ok(None),
                }
            }
            VideoCodecId::Av1 => Err(anyhow!(
                "UnsupportedCodec: av1 uses OBU framing and cannot be routed into Annex-B assembler"
            )),
            VideoCodecId::Jpeg => Err(anyhow!(
                "UnsupportedCodec: jpeg is a still-frame format and cannot be routed into Annex-B assembler"
            )),
        }
    }
}

/// Live FFmpeg subprocess Annex-B video encoder.
pub struct FfmpegVideoEncoder {
    config: EncoderConfig,
    hw_kind: HwEncoderKind,
    child: Child,
    stdin: Option<ChildStdin>,
    rx: mpsc::Receiver<EncodedVideoUnit>,
}

impl FfmpegVideoEncoder {
    pub async fn spawn(config: EncoderConfig) -> Result<Self> {
        let hw_kind = probe_best_encoder(config.codec).await?;
        Self::spawn_with_kind(config, hw_kind).await
    }

    pub async fn spawn_with_kind(config: EncoderConfig, hw_kind: HwEncoderKind) -> Result<Self> {
        let width = (config.width & !1).max(2);
        let height = (config.height & !1).max(2);
        let input_width = config.input_width.max(2);
        let input_height = config.input_height.max(2);
        let scale = (input_width != width || input_height != height).then_some((width, height));
        let fps = config.fps.clamp(1, 120);
        let bitrate = format!("{}k", config.bitrate_kbps.clamp(200, 50_000));
        let keyint = config.keyint_frames.max(fps).to_string();

        let mut cmd = Command::new("ffmpeg");
        cmd.args(["-hide_banner", "-loglevel", "error"]);

        let vaapi_setup = matches!(hw_kind, HwEncoderKind::H264Vaapi | HwEncoderKind::HevcVaapi)
            .then(|| {
                VAAPI_SETUP.get().cloned().unwrap_or(VaapiSetup {
                    device: PathBuf::from("/dev/dri/renderD128"),
                    gpu_convert: false,
                })
            });
        if let Some(setup) = &vaapi_setup {
            cmd.arg("-vaapi_device").arg(&setup.device);
        }

        cmd.args([
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
            "-s",
            &format!("{input_width}x{input_height}"),
            "-r",
            &fps.to_string(),
            "-i",
            "pipe:0",
        ]);

        if vaapi_setup.is_none() {
            if let Some((w, h)) = scale {
                cmd.args(["-vf", &format!("scale={w}:{h}")]);
            }
        }

        match hw_kind {
            HwEncoderKind::H264Vaapi => {
                cmd.args([
                    "-vf",
                    &vaapi_filter(
                        vaapi_setup.as_ref().is_some_and(|setup| setup.gpu_convert),
                        scale,
                    ),
                    "-c:v",
                    "h264_vaapi",
                    "-bf",
                    "0",
                    "-g",
                    &keyint,
                    "-b:v",
                    &bitrate,
                    "-f",
                    "h264",
                ]);
            }
            HwEncoderKind::H264Nvenc => {
                cmd.args([
                    "-pix_fmt",
                    "yuv420p",
                    "-c:v",
                    "h264_nvenc",
                    "-preset",
                    "p1",
                    "-tune",
                    "ull",
                    "-bf",
                    "0",
                    "-g",
                    &keyint,
                    "-b:v",
                    &bitrate,
                    "-f",
                    "h264",
                ]);
            }
            HwEncoderKind::LibX264 => {
                cmd.args([
                    "-pix_fmt",
                    "yuv420p",
                    "-c:v",
                    "libx264",
                    "-preset",
                    "ultrafast",
                    "-tune",
                    "zerolatency",
                    "-bf",
                    "0",
                    "-g",
                    &keyint,
                    "-keyint_min",
                    &keyint,
                    "-b:v",
                    &bitrate,
                    "-x264-params",
                    "repeat-headers=1:bframes=0:scenecut=0",
                    "-f",
                    "h264",
                ]);
            }
            HwEncoderKind::HevcVaapi => {
                cmd.args([
                    "-vf",
                    &vaapi_filter(
                        vaapi_setup.as_ref().is_some_and(|setup| setup.gpu_convert),
                        scale,
                    ),
                    "-c:v",
                    "hevc_vaapi",
                    "-bf",
                    "0",
                    "-g",
                    &keyint,
                    "-b:v",
                    &bitrate,
                    "-f",
                    "hevc",
                ]);
            }
            HwEncoderKind::HevcNvenc => {
                cmd.args([
                    "-pix_fmt",
                    "yuv420p",
                    "-c:v",
                    "hevc_nvenc",
                    "-preset",
                    "p1",
                    "-tune",
                    "ull",
                    "-bf",
                    "0",
                    "-g",
                    &keyint,
                    "-b:v",
                    &bitrate,
                    "-f",
                    "hevc",
                ]);
            }
            HwEncoderKind::LibX265 => {
                cmd.args([
                    "-pix_fmt",
                    "yuv420p",
                    "-c:v",
                    "libx265",
                    "-preset",
                    "ultrafast",
                    "-tune",
                    "zerolatency",
                    "-bf",
                    "0",
                    "-g",
                    &keyint,
                    "-b:v",
                    &bitrate,
                    "-x265-params",
                    "repeat-headers=1:bframes=0",
                    "-f",
                    "hevc",
                ]);
            }
        }

        cmd.arg("pipe:1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);

        let mut child = cmd.spawn().context("failed to spawn ffmpeg encoder")?;
        let stdin = child.stdin.take();
        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow!("ffmpeg stdout pipe missing"))?;

        let (tx, rx) = mpsc::channel(32);
        let codec = hw_kind.codec_id();

        tokio::spawn(async move {
            let mut assembler = AccessUnitAssembler::new(codec);
            let mut read_buf = vec![0u8; 64 * 1024];
            loop {
                match stdout.read(&mut read_buf).await {
                    Ok(0) => break,
                    Ok(n) => match assembler.push_chunk(&read_buf[..n]) {
                        Ok(units) => {
                            for unit in units {
                                if tx.send(unit).await.is_err() {
                                    return;
                                }
                            }
                        }
                        Err(_) => return,
                    },
                    Err(_) => break,
                }
            }
            if let Ok(units) = assembler.flush() {
                for unit in units {
                    let _ = tx.send(unit).await;
                }
            }
        });

        Ok(Self {
            config: EncoderConfig {
                width,
                height,
                input_width,
                input_height,
                ..config
            },
            hw_kind,
            child,
            stdin,
            rx,
        })
    }

    pub fn hw_kind(&self) -> HwEncoderKind {
        self.hw_kind
    }

    pub fn width(&self) -> u32 {
        self.config.width
    }

    pub fn height(&self) -> u32 {
        self.config.height
    }

    pub async fn push_rgba_frame(&mut self, rgba: &[u8]) -> Result<()> {
        let expected = (self.config.input_width as usize) * (self.config.input_height as usize) * 4;
        if rgba.len() < expected {
            return Err(anyhow!(
                "rgba frame too small: got {}, expected {}",
                rgba.len(),
                expected
            ));
        }
        let stdin = self
            .stdin
            .as_mut()
            .ok_or_else(|| anyhow!("encoder stdin closed"))?;
        stdin.write_all(&rgba[..expected]).await?;
        stdin.flush().await?;
        Ok(())
    }

    pub fn try_recv_unit(&mut self) -> Option<EncodedVideoUnit> {
        self.rx.try_recv().ok()
    }

    pub async fn recv_unit(&mut self) -> Option<EncodedVideoUnit> {
        self.rx.recv().await
    }

    /// Forces an immediate IDR keyframe with inline Annex-B SPS/PPS by cleanly
    /// recycling the low-latency FFmpeg pipe.
    pub async fn force_keyframe(&mut self) -> Result<()> {
        self.stop().await;
        let replacement = Self::spawn_with_kind(self.config.clone(), self.hw_kind).await?;
        *self = replacement;
        Ok(())
    }

    pub async fn stop(&mut self) {
        self.stdin.take();
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
    }
}

/// Fast JPEG preview encoder fallback using the `image` crate (zero external deps).
pub fn encode_jpeg_preview(frame: &RawFrame, quality: u8) -> Result<(u32, u32, Bytes)> {
    frame.encode_image(ImageMimeId::Jpeg, None, quality)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_h264_sps_rfc6381_codec_string() {
        let sps = [0x67, 0x42, 0xC0, 0x1F, 0xDA, 0x01];
        assert_eq!(
            parse_h264_sps_codec_string(&sps).as_deref(),
            Some("avc1.42C01F")
        );
        let sps_high = [0x67, 0x64, 0x00, 0x28, 0xAC];
        assert_eq!(
            parse_h264_sps_codec_string(&sps_high).as_deref(),
            Some("avc1.640028")
        );
        assert_eq!(parse_h264_sps_codec_string(&[0x68, 0xCE, 0x3C, 0x80]), None);
    }

    #[test]
    fn annex_b_splitter_and_assembler_inline_sps_pps_on_idr() {
        let mut stream = Vec::new();
        stream.extend_from_slice(&[0, 0, 0, 1, 0x67, 0x42, 0xC0, 0x1E]);
        stream.extend_from_slice(&[0, 0, 1, 0x68, 0xCE, 0x3C, 0x80]);
        stream.extend_from_slice(&[0, 0, 0, 1, 0x65, 0x88, 0x84]);
        stream.extend_from_slice(&[0, 0, 0, 1, 0x41, 0x9A, 0x01]);

        let mut assembler = AccessUnitAssembler::new(VideoCodecId::H264);
        let mut units = assembler.push_chunk(&stream[..10]).unwrap();
        units.extend(assembler.push_chunk(&stream[10..]).unwrap());
        units.extend(assembler.flush().unwrap());
        assert_eq!(units.len(), 2);

        assert!(units[0].keyframe);
        assert_eq!(units[0].codec_string.as_deref(), Some("avc1.42C01E"));
        assert!(units[0]
            .data
            .windows(4)
            .any(|w| w == [0x67, 0x42, 0xC0, 0x1E]));
        assert!(units[0]
            .data
            .windows(4)
            .any(|w| w == [0x68, 0xCE, 0x3C, 0x80]));
        assert!(units[0].data.windows(3).any(|w| w == [0x65, 0x88, 0x84]));

        assert!(!units[1].keyframe);
        assert!(units[1].codec_string.is_none());
    }

    #[tokio::test]
    async fn av1_and_jpeg_fail_fast_in_probe_and_annex_b_assembler() {
        let av1_probe = probe_best_encoder(VideoCodecId::Av1).await;
        assert!(av1_probe.is_err());
        let jpeg_probe = probe_best_encoder(VideoCodecId::Jpeg).await;
        assert!(jpeg_probe.is_err());

        let sample_chunk = [0u8, 0, 0, 1, 0x65, 0x88];
        let mut av1_asm = AccessUnitAssembler::new(VideoCodecId::Av1);
        assert!(av1_asm.push_chunk(&sample_chunk).is_err());

        let mut jpeg_asm = AccessUnitAssembler::new(VideoCodecId::Jpeg);
        assert!(jpeg_asm.push_chunk(&sample_chunk).is_err());
    }

    #[tokio::test]
    async fn ffmpeg_h264_encoder_produces_keyframe_and_delta_if_available() {
        let Ok(mut enc) = FfmpegVideoEncoder::spawn(EncoderConfig {
            input_width: 256,
            input_height: 256,
            width: 256,
            height: 256,
            fps: 15,
            bitrate_kbps: 500,
            codec: VideoCodecId::H264,
            keyint_frames: 60,
        })
        .await
        else {
            return;
        };

        let mut frame = vec![0u8; 256 * 256 * 4];
        for i in 0..4u8 {
            for px in frame.as_chunks_mut::<4>().0 {
                px[0] = i.wrapping_mul(50);
                px[1] = 100;
                px[2] = 200;
                px[3] = 255;
            }
            enc.push_rgba_frame(&frame).await.unwrap();
        }
        enc.stdin.take();

        let mut units = Vec::new();
        while let Some(u) = enc.recv_unit().await {
            units.push(u);
        }
        assert!(!units.is_empty(), "expected at least 1 H.264 access unit");
        assert!(units[0].keyframe, "first emitted unit must be IDR keyframe");
        assert!(
            units[0]
                .codec_string
                .as_deref()
                .is_some_and(|s| s.starts_with("avc1.")),
            "expected RFC 6381 avc1.XXYYZZ codec string, got {:?}",
            units[0].codec_string
        );
    }

    #[test]
    fn fit_output_size_keeps_aspect_ratio_and_never_upscales() {
        assert_eq!(fit_output_size(1920, 1080, None, None), (1920, 1080));
        assert_eq!(fit_output_size(1920, 1080, Some(1280), None), (1280, 720));
        assert_eq!(fit_output_size(1920, 1080, Some(960), None), (960, 540));
        assert_eq!(
            fit_output_size(1920, 1080, Some(4000), Some(4000)),
            (1920, 1080)
        );
        assert_eq!(
            fit_output_size(1920, 1080, Some(1280), Some(360)),
            (640, 360)
        );
        assert_eq!(fit_output_size(1919, 1079, None, None), (1918, 1078));
        assert_eq!(fit_output_size(1080, 2400, Some(540), None), (540, 1200));
    }

    #[test]
    fn vaapi_filter_graph_selects_gpu_or_cpu_conversion() {
        assert_eq!(vaapi_filter(true, None), "hwupload,scale_vaapi=format=nv12");
        assert_eq!(
            vaapi_filter(true, Some((1280, 720))),
            "hwupload,scale_vaapi=w=1280:h=720:format=nv12"
        );
        assert_eq!(vaapi_filter(false, None), "format=nv12,hwupload");
        assert_eq!(
            vaapi_filter(false, Some((1280, 720))),
            "scale=1280:720,format=nv12,hwupload"
        );
    }

    /// Regression: a stream smaller than the capture used to be encoded with the target
    /// size but fed full-size frames, which sheared and tiled the picture. Uses whichever
    /// encoder the host selects, so it covers the GPU filter graph where one is usable.
    #[tokio::test]
    async fn ffmpeg_encoder_downscales_full_size_input_to_requested_size() {
        let Ok(kind) = probe_best_encoder(VideoCodecId::H264).await else {
            return;
        };
        let Ok(mut enc) = FfmpegVideoEncoder::spawn_with_kind(
            EncoderConfig {
                input_width: 512,
                input_height: 288,
                width: 256,
                height: 144,
                fps: 15,
                bitrate_kbps: 500,
                codec: VideoCodecId::H264,
                keyint_frames: 30,
            },
            kind,
        )
        .await
        else {
            return;
        };
        let frame = vec![128u8; 512 * 288 * 4];
        for _ in 0..4 {
            enc.push_rgba_frame(&frame).await.unwrap();
        }
        enc.stdin.take();
        let mut bytes = Vec::new();
        while let Some(unit) = enc.recv_unit().await {
            bytes.extend_from_slice(&unit.data);
        }
        assert!(!bytes.is_empty(), "expected encoded output");

        let path = std::env::temp_dir().join(format!("tsk-downscale-{}.h264", std::process::id()));
        std::fs::write(&path, &bytes).unwrap();
        let probe = Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=width,height",
                "-of",
                "csv=p=0",
            ])
            .arg(&path)
            .output()
            .await;
        let _ = std::fs::remove_file(&path);
        if let Ok(out) = probe {
            if out.status.success() {
                assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "256,144");
            }
        }
    }
}
