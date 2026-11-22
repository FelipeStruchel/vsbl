//! H.264 encoding, GPU first.
//!
//! Policy (latency first, predictability second):
//! * `select_encoder` always tries a Media Foundation *hardware* MFT first (NVENC / AMF / QSV),
//!   fed D3D11 textures through an `IMFDXGIDeviceManager` — no CPU readback on that path.
//! * Only when no hardware encoder exists (or none of them initialises) does it fall back to
//!   OpenH264 on the CPU (`EncoderKind::Software`). `VSBL_FORCE_SOFTWARE_ENCODER=1` forces it.
//! * Always low latency: no B-frames, `CODECAPI_AVLowLatencyMode`, constant bitrate, a long GOP
//!   with keyframes on demand only. Output is Annex B (SPS/PPS in front of every keyframe).

pub mod software;

#[cfg(windows)]
mod mf;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EncoderConfig {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_bps: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EncoderKind {
    Hardware,
    Software,
}

/// One encoded access unit, Annex B (start-code delimited NAL units).
#[derive(Debug, Clone)]
pub struct EncodedUnit {
    pub data: Vec<u8>,
    pub keyframe: bool,
    /// Capture timestamp of the source frame (`VideoFrame::qpc_us`), microseconds.
    pub pts_us: u64,
}

/// GOP length used by every backend: long, keyframes come on demand (`request_keyframe`).
#[cfg_attr(not(windows), allow(dead_code))] // used by the Windows-only encoders
pub(crate) fn gop_frames(fps: u32) -> u32 {
    fps.max(1).saturating_mul(30)
}

// ---------- input/output bookkeeping of an async encoder (platform independent, unit-testable) ----------

/// Upper bound of remembered capture timestamps (only a fallback for outputs without a sample time).
const MAX_PTS_QUEUE: usize = 16;
/// Consecutive input frames that produced no output before the encoder is declared dead.
const MAX_SKIP_STREAK: u32 = 5;

/// Tracks how many inputs still await an output, so a frame the encoder legitimately swallows (CBR rate
/// control skip, driver quirk) cannot leave the counter stuck and make every later frame wait the full
/// timeout.
#[derive(Debug, Default)]
#[cfg_attr(not(windows), allow(dead_code))] // used by the Windows-only encoders
pub(crate) struct OutputTracker {
    inflight: u32,
    skip_streak: u32,
    pts: std::collections::VecDeque<u64>,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl OutputTracker {
    pub fn inflight(&self) -> u32 {
        self.inflight
    }
    #[cfg(test)]
    pub fn pts_len(&self) -> usize {
        self.pts.len()
    }
    /// A frame was handed to the encoder.
    pub fn on_input(&mut self, pts_us: u64) {
        self.inflight += 1;
        self.push_pts(pts_us);
    }
    /// Remembers a timestamp without counting it in flight (synchronous encoders). Bounded.
    pub fn push_pts(&mut self, pts_us: u64) {
        if self.pts.len() >= MAX_PTS_QUEUE {
            self.pts.pop_front();
        }
        self.pts.push_back(pts_us);
    }
    /// An output was produced: returns the oldest remembered capture timestamp.
    pub fn on_output(&mut self) -> Option<u64> {
        self.inflight = self.inflight.saturating_sub(1);
        self.skip_streak = 0;
        self.pts.pop_front()
    }
    /// The wait for this frame's output timed out: treat the frame as skipped and resynchronise. Returns
    /// `Err(streak)` once too many frames in a row produced nothing (the encoder is stuck, not skipping).
    pub fn on_timeout(&mut self) -> Result<(), u32> {
        self.inflight = 0;
        self.pts.clear();
        self.skip_streak += 1;
        if self.skip_streak >= MAX_SKIP_STREAK {
            Err(self.skip_streak)
        } else {
            Ok(())
        }
    }
    /// How long to wait for the next output: the full budget normally, a short one right after a skip so a
    /// still-skipping encoder does not stall the capture thread for `full` on every frame.
    pub fn wait_budget(&self, full: std::time::Duration, short: std::time::Duration) -> std::time::Duration {
        if self.skip_streak == 0 {
            full
        } else {
            short
        }
    }
}

// ---------- Annex B helpers (platform independent) ----------

/// NAL unit types (`nal_unit_type`) of every NAL in an Annex B buffer, in order.
pub fn annexb_nal_types(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut i = 0;
    while i + 3 < data.len() {
        if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            out.push(data[i + 3] & 0x1f);
            i += 3;
        } else {
            i += 1;
        }
    }
    out
}

/// True when the access unit contains an IDR slice (NAL type 5).
pub fn annexb_is_keyframe(data: &[u8]) -> bool {
    annexb_nal_types(data).contains(&5)
}

/// Makes sure a keyframe carries SPS (7) and PPS (8): prepends `header` (Annex B SPS+PPS) when
/// the encoder omitted them. Non-keyframes are left alone.
pub fn ensure_parameter_sets(data: Vec<u8>, header: &[u8]) -> Vec<u8> {
    if header.is_empty() {
        return data;
    }
    let types = annexb_nal_types(&data);
    if !types.contains(&5) || types.contains(&7) {
        return data;
    }
    let mut out = Vec::with_capacity(header.len() + data.len());
    out.extend_from_slice(header);
    out.extend_from_slice(&data);
    out
}

#[cfg(windows)]
pub use win::*;

#[cfg(windows)]
mod win {
    use super::*;
    use crate::video::VideoFrame;
    use crate::CaptureError;

    pub trait VideoEncoder: Send {
        fn encode(&mut self, frame: &VideoFrame) -> Result<Vec<EncodedUnit>, CaptureError>;
        fn set_bitrate(&mut self, bps: u32);
        fn request_keyframe(&mut self);
        fn kind(&self) -> EncoderKind;
        /// Human readable encoder identity (MFT friendly name + vendor, or "OpenH264").
        fn name(&self) -> String {
            String::new()
        }
    }

    /// OpenH264 on the CPU, whatever hardware exists (mid-stream fallback when the hardware encoder dies).
    pub fn select_software_encoder(cfg: &EncoderConfig) -> Result<Box<dyn VideoEncoder>, CaptureError> {
        Ok(Box::new(software::SoftwareEncoder::new(cfg)?))
    }

    /// Hardware MFT first; software (OpenH264) only when no hardware encoder is usable.
    pub fn select_encoder(cfg: &EncoderConfig) -> Result<Box<dyn VideoEncoder>, CaptureError> {
        if cfg.width == 0 || cfg.height == 0 || cfg.fps == 0 || cfg.bitrate_bps == 0 {
            return Err(CaptureError::Unsupported(format!("configuração de encoder inválida: {cfg:?}")));
        }
        let forced = std::env::var("VSBL_FORCE_SOFTWARE_ENCODER").map(|v| v == "1").unwrap_or(false);
        if !forced {
            match crate::encoder::mf::MfEncoder::probe(cfg) {
                Ok(e) => return Ok(Box::new(e)),
                Err(e) => eprintln!("vsbl-capture: sem encoder H.264 por hardware ({e}); usando OpenH264"),
            }
        }
        Ok(Box::new(software::SoftwareEncoder::new(cfg)?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn a_skipped_frame_does_not_stick_inflight() {
        let mut t = OutputTracker::default();
        t.on_input(1);
        assert_eq!(t.inflight(), 1);
        assert!(t.on_timeout().is_ok());
        assert_eq!(t.inflight(), 0, "resynced");
        assert_eq!(t.pts_len(), 0);
        // next frame works normally and clears the skip streak
        t.on_input(2);
        assert_eq!(t.on_output(), Some(2));
        assert_eq!(t.inflight(), 0);
        let (full, short) = (Duration::from_millis(500), Duration::from_millis(40));
        assert_eq!(t.wait_budget(full, short), full);
    }

    #[test]
    fn budget_shrinks_after_a_skip_and_a_stuck_encoder_is_reported() {
        let mut t = OutputTracker::default();
        let (full, short) = (Duration::from_millis(500), Duration::from_millis(40));
        for i in 0..4 {
            t.on_input(i);
            assert!(t.on_timeout().is_ok());
            assert_eq!(t.wait_budget(full, short), short);
        }
        t.on_input(9);
        assert_eq!(t.on_timeout(), Err(5));
    }

    #[test]
    fn pts_queue_is_bounded() {
        let mut t = OutputTracker::default();
        for i in 0..1000 {
            t.push_pts(i);
        }
        assert_eq!(t.pts_len(), 16);
        assert_eq!(t.on_output(), Some(1000 - 16));
    }

    const SPS: &[u8] = &[0, 0, 0, 1, 0x67, 1, 2];
    const PPS: &[u8] = &[0, 0, 0, 1, 0x68, 3];
    const IDR: &[u8] = &[0, 0, 1, 0x65, 9, 9];
    const P: &[u8] = &[0, 0, 0, 1, 0x41, 9];

    #[test]
    fn nal_types_found_with_both_start_code_lengths() {
        let mut d = SPS.to_vec();
        d.extend_from_slice(PPS);
        d.extend_from_slice(IDR);
        assert_eq!(annexb_nal_types(&d), vec![7, 8, 5]);
        assert!(annexb_is_keyframe(&d));
        assert!(!annexb_is_keyframe(P));
    }

    #[test]
    fn parameter_sets_prepended_only_when_missing_on_keyframes() {
        let mut header = SPS.to_vec();
        header.extend_from_slice(PPS);
        let out = ensure_parameter_sets(IDR.to_vec(), &header);
        assert_eq!(annexb_nal_types(&out), vec![7, 8, 5]);
        // already has SPS: untouched
        assert_eq!(ensure_parameter_sets(out.clone(), &header), out);
        // delta frame: untouched
        assert_eq!(ensure_parameter_sets(P.to_vec(), &header), P.to_vec());
        // no header known: untouched
        assert_eq!(ensure_parameter_sets(IDR.to_vec(), &[]), IDR.to_vec());
    }
}
