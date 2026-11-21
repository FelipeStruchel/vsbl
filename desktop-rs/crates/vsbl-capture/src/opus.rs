//! Opus encoder for the system-audio stream: 48 kHz stereo, 20 ms frames, 128 kbps.

use crate::CaptureError;
use opusic_sys as sys;

pub const SAMPLE_RATE: u32 = 48_000;
pub const CHANNELS: usize = 2;
/// Samples per channel in one 20 ms frame.
pub const FRAME_SAMPLES: usize = 960;
/// Interleaved f32 values expected by `OpusEncoder::encode` (960 x 2).
pub const FRAME_VALUES: usize = FRAME_SAMPLES * CHANNELS;
pub const BITRATE_BPS: i32 = 128_000;
const OPUS_SET_VBR_REQUEST: i32 = 4006;
const MAX_PACKET: usize = 1275;

pub struct OpusEncoder {
    enc: *mut sys::OpusEncoder,
}

// The encoder state is only touched through `&mut self`.
unsafe impl Send for OpusEncoder {}

fn opus_err(what: &str, code: i32) -> CaptureError {
    let msg = unsafe {
        let p = sys::opus_strerror(code);
        if p.is_null() {
            String::new()
        } else {
            std::ffi::CStr::from_ptr(p).to_string_lossy().into_owned()
        }
    };
    CaptureError::Device(format!("Opus {what}: {msg} ({code})"))
}

impl OpusEncoder {
    pub fn new() -> Result<Self, CaptureError> {
        let mut err = 0;
        let enc = unsafe {
            sys::opus_encoder_create(SAMPLE_RATE as i32, CHANNELS as i32, sys::OPUS_APPLICATION_RESTRICTED_LOWDELAY, &mut err)
        };
        if enc.is_null() || err != 0 {
            return Err(opus_err("create", err));
        }
        let r = unsafe { sys::opus_encoder_ctl(enc, sys::OPUS_SET_BITRATE_REQUEST, BITRATE_BPS) };
        // Constant bitrate: every 20 ms packet is ~320 bytes, no VBR spikes on the wire.
        let r = if r == 0 { unsafe { sys::opus_encoder_ctl(enc, OPUS_SET_VBR_REQUEST, 0i32) } } else { r };
        if r != 0 {
            unsafe { sys::opus_encoder_destroy(enc) };
            return Err(opus_err("configure", r));
        }
        Ok(Self { enc })
    }

    /// Encodes exactly one 20 ms frame of interleaved stereo f32 (960 x 2 values).
    pub fn encode(&mut self, pcm_20ms: &[f32]) -> Result<Vec<u8>, CaptureError> {
        if pcm_20ms.len() != FRAME_VALUES {
            return Err(CaptureError::Device(format!(
                "frame Opus deve ter {FRAME_VALUES} amostras, recebeu {}",
                pcm_20ms.len()
            )));
        }
        let mut out = vec![0u8; MAX_PACKET];
        let n = unsafe {
            sys::opus_encode_float(self.enc, pcm_20ms.as_ptr(), FRAME_SAMPLES as i32, out.as_mut_ptr(), out.len() as i32)
        };
        if n < 0 {
            return Err(opus_err("encode", n));
        }
        out.truncate(n as usize);
        Ok(out)
    }
}

impl Drop for OpusEncoder {
    fn drop(&mut self) {
        unsafe { sys::opus_encoder_destroy(self.enc) };
    }
}
