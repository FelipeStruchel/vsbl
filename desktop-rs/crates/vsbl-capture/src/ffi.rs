//! Stable C ABI of the capture DLL (`vsbl_capture.dll`). See `include/vsbl_capture.h`.
//!
//! Contract: `vsbl_capture_start` returns an opaque session (or NULL + error string); callbacks
//! fire on internal threads and never after `vsbl_capture_stop` returns; strings returned through
//! `error_out` are owned by the caller and released with `vsbl_capture_free_string`.

use std::ffi::{c_char, c_void, CStr, CString};

pub const VSBL_CAPTURE_ABI_VERSION: u32 = 1;
const VERSION: &CStr = unsafe { CStr::from_bytes_with_nul_unchecked(concat!(env!("CARGO_PKG_VERSION"), "\0").as_bytes()) };

pub type VideoCb = Option<unsafe extern "C" fn(user: *mut c_void, data: *const u8, len: usize, keyframe: i32, pts_us: u64)>;
pub type AudioCb = Option<unsafe extern "C" fn(user: *mut c_void, data: *const u8, len: usize, pts_us: u64)>;
pub type ErrorCb = Option<unsafe extern "C" fn(user: *mut c_void, message: *const c_char)>;

/// Mirrors `vsbl_capture_config` in the header. `struct_size` lets future versions append fields.
#[repr(C)]
pub struct VsblCaptureConfig {
    pub struct_size: u32,
    /// 0 = monitor (`source_id` = index, 0 = primary), 1 = window (`source_id` = HWND).
    pub source_kind: i32,
    pub source_id: i64,
    pub fps: u32,
    pub bitrate_bps: u32,
    /// 0 = no audio, 1 = only the process tree of `audio_pid`, 2 = everything except it.
    pub audio_mode: i32,
    pub audio_pid: u32,
    pub on_video: VideoCb,
    pub on_audio: AudioCb,
    pub on_error: ErrorCb,
    pub user: *mut c_void,
}

fn to_c(msg: &str) -> *mut c_char {
    CString::new(msg.replace('\0', " ")).unwrap().into_raw()
}

unsafe fn set_error(out: *mut *mut c_char, msg: &str) {
    if !out.is_null() {
        *out = to_c(msg);
    }
}

#[no_mangle]
pub extern "C" fn vsbl_capture_version() -> *const c_char {
    VERSION.as_ptr()
}

#[no_mangle]
pub extern "C" fn vsbl_capture_abi_version() -> u32 {
    VSBL_CAPTURE_ABI_VERSION
}

/// Releases a string returned through an `error_out` parameter. NULL is accepted.
///
/// # Safety
/// `s` must come from this library and not have been freed already.
#[no_mangle]
pub unsafe extern "C" fn vsbl_capture_free_string(s: *mut c_char) {
    if !s.is_null() {
        drop(CString::from_raw(s));
    }
}

#[cfg(not(windows))]
pub struct Session;

#[cfg(windows)]
pub use win::Session;

/// # Safety
/// `cfg` must point to a valid config; `error_out` is NULL or writable.
#[no_mangle]
pub unsafe extern "C" fn vsbl_capture_start(cfg: *const VsblCaptureConfig, error_out: *mut *mut c_char) -> *mut Session {
    if !error_out.is_null() {
        *error_out = std::ptr::null_mut();
    }
    if cfg.is_null() {
        set_error(error_out, "configuração nula");
        return std::ptr::null_mut();
    }
    let r = std::panic::catch_unwind(|| start_impl(&*cfg));
    match r {
        Ok(Ok(s)) => Box::into_raw(Box::new(s)),
        Ok(Err(m)) => {
            set_error(error_out, &m);
            std::ptr::null_mut()
        }
        Err(_) => {
            set_error(error_out, "falha interna ao iniciar a captura");
            std::ptr::null_mut()
        }
    }
}

/// Stops capture, joins all internal threads and frees the session. No callback runs after this
/// returns. NULL is accepted.
///
/// # Safety
/// `session` must come from `vsbl_capture_start` and be stopped only once.
#[no_mangle]
pub unsafe extern "C" fn vsbl_capture_stop(session: *mut Session) {
    if !session.is_null() {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| drop(Box::from_raw(session))));
    }
}

/// Asks the video encoder for a keyframe on the next frame.
///
/// # Safety
/// `session` must be a live session.
#[no_mangle]
pub unsafe extern "C" fn vsbl_capture_request_keyframe(session: *mut Session) {
    #[cfg(windows)]
    if let Some(s) = session.as_ref() {
        s.request_keyframe();
    }
    #[cfg(not(windows))]
    let _ = session;
}

/// Changes the video bitrate (bits per second) on the fly.
///
/// # Safety
/// `session` must be a live session.
#[no_mangle]
pub unsafe extern "C" fn vsbl_capture_set_bitrate(session: *mut Session, bitrate_bps: u32) {
    #[cfg(windows)]
    if let Some(s) = session.as_ref() {
        s.set_bitrate(bitrate_bps);
    }
    #[cfg(not(windows))]
    let _ = (session, bitrate_bps);
}

#[cfg(not(windows))]
fn start_impl(_cfg: &VsblCaptureConfig) -> Result<Session, String> {
    Err("Não suportado: captura só existe no Windows".into())
}

#[cfg(windows)]
fn start_impl(cfg: &VsblCaptureConfig) -> Result<Session, String> {
    win::start(cfg)
}

#[cfg(windows)]
mod win {
    use super::*;
    use crate::audio::LoopbackCapture;
    use crate::encoder::{select_encoder, EncoderConfig, VideoEncoder};
    use crate::opus::{OpusEncoder, FRAME_VALUES};
    use crate::video::{qpc_now_us, CaptureSource, VideoCapture, VideoFrame};
    use crate::CaptureError;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::Arc;

    /// Raw callback target; the host promises thread-safety of the callbacks.
    #[derive(Clone, Copy)]
    struct Sink {
        on_video: VideoCb,
        on_audio: AudioCb,
        on_error: ErrorCb,
        user: *mut c_void,
    }
    unsafe impl Send for Sink {}
    unsafe impl Sync for Sink {}

    impl Sink {
        fn error(&self, msg: &str) {
            if let Some(cb) = self.on_error {
                let c = to_c(msg);
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe { cb(self.user, c) }));
                unsafe { vsbl_capture_free_string(c) };
            }
        }
        fn video(&self, d: &[u8], key: bool, pts: u64) {
            if let Some(cb) = self.on_video {
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
                    cb(self.user, d.as_ptr(), d.len(), key as i32, pts)
                }));
            }
        }
        fn audio(&self, d: &[u8], pts: u64) {
            if let Some(cb) = self.on_audio {
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe { cb(self.user, d.as_ptr(), d.len(), pts) }));
            }
        }
    }

    pub struct Session {
        video: Option<VideoCapture>,
        audio: Option<LoopbackCapture>,
        want_key: Arc<AtomicBool>,
        bitrate: Arc<AtomicU32>,
    }

    impl Session {
        pub fn request_keyframe(&self) {
            self.want_key.store(true, Ordering::SeqCst);
        }
        pub fn set_bitrate(&self, bps: u32) {
            self.bitrate.store(bps, Ordering::SeqCst);
        }
    }

    impl Drop for Session {
        fn drop(&mut self) {
            // Audio first (joins its thread), then video (joins its thread); the encoders die with
            // their closures, so nothing can call back afterwards.
            if let Some(mut a) = self.audio.take() {
                a.stop();
            }
            if let Some(v) = self.video.take() {
                v.stop();
            }
        }
    }

    pub fn start(cfg: &VsblCaptureConfig) -> Result<Session, String> {
        if (cfg.struct_size as usize) < std::mem::size_of::<VsblCaptureConfig>() {
            return Err(format!("struct_size inválido: {}", cfg.struct_size));
        }
        if cfg.on_video.is_none() {
            return Err("on_video é obrigatório".into());
        }
        if cfg.audio_mode != 0 && cfg.on_audio.is_none() {
            return Err("on_audio é obrigatório quando audio_mode != 0".into());
        }
        let source = match cfg.source_kind {
            0 if cfg.source_id >= 0 => CaptureSource::Monitor(cfg.source_id as u32),
            1 => CaptureSource::Window(cfg.source_id as isize),
            k => return Err(format!("fonte inválida: kind={k} id={}", cfg.source_id)),
        };
        if !matches!(cfg.audio_mode, 0..=2) {
            return Err(format!("audio_mode inválido: {}", cfg.audio_mode));
        }
        let fps = cfg.fps;
        let bitrate = cfg.bitrate_bps;
        if fps == 0 || bitrate == 0 {
            return Err("fps e bitrate_bps devem ser > 0".into());
        }
        let sink = Sink { on_video: cfg.on_video, on_audio: cfg.on_audio, on_error: cfg.on_error, user: cfg.user };
        let want_key = Arc::new(AtomicBool::new(false));
        let new_bitrate = Arc::new(AtomicU32::new(0));

        // Video: the encoder is created from the first frame (its size is the real source size).
        let (wk, nb) = (want_key.clone(), new_bitrate.clone());
        let mut enc: Option<(Box<dyn VideoEncoder>, u32, u32)> = None;
        let mut failed = false;
        let on_frame = Box::new(move |f: VideoFrame| {
            if failed {
                return;
            }
            if enc.as_ref().map(|(_, w, h)| (*w, *h) != (f.width, f.height)).unwrap_or(true) {
                let c = EncoderConfig { width: f.width, height: f.height, fps, bitrate_bps: bitrate };
                match select_encoder(&c) {
                    Ok(e) => enc = Some((e, f.width, f.height)),
                    Err(e) => {
                        failed = true;
                        sink.error(&e.to_string());
                        return;
                    }
                }
            }
            let (e, _, _) = enc.as_mut().unwrap();
            let b = nb.swap(0, Ordering::SeqCst);
            if b != 0 {
                e.set_bitrate(b);
            }
            if wk.swap(false, Ordering::SeqCst) {
                e.request_keyframe();
            }
            match e.encode(&f) {
                Ok(units) => {
                    for u in units {
                        sink.video(&u.data, u.keyframe, u.pts_us);
                    }
                }
                Err(err) => sink.error(&err.to_string()),
            }
        });
        let video = VideoCapture::start(source, fps, on_frame).map_err(|e| e.to_string())?;

        // Audio.
        let mut audio = None;
        if cfg.audio_mode != 0 {
            let started = (|| -> Result<LoopbackCapture, CaptureError> {
                let mut opus = OpusEncoder::new()?;
                let mut buf: Vec<f32> = Vec::with_capacity(FRAME_VALUES * 4);
                let mut start_pts = 0u64;
                let on_frames = Box::new(move |pcm: &[f32]| {
                    if buf.is_empty() {
                        let dur = (pcm.len() / 2) as u64 * 1_000_000 / 48_000;
                        start_pts = qpc_now_us().saturating_sub(dur);
                    }
                    buf.extend_from_slice(pcm);
                    let mut used = 0;
                    while buf.len() - used >= FRAME_VALUES {
                        match opus.encode(&buf[used..used + FRAME_VALUES]) {
                            Ok(p) => sink.audio(&p, start_pts),
                            Err(e) => sink.error(&e.to_string()),
                        }
                        used += FRAME_VALUES;
                        start_pts += 20_000;
                    }
                    buf.drain(..used);
                });
                let on_err = Box::new(move |e: CaptureError| sink.error(&e.to_string()));
                let mut cap = LoopbackCapture::new();
                cap.start(cfg.audio_pid, cfg.audio_mode == 2, on_frames, on_err)?;
                Ok(cap)
            })();
            match started {
                Ok(c) => audio = Some(c),
                Err(e) => {
                    video.stop();
                    return Err(e.to_string());
                }
            }
        }
        Ok(Session { video: Some(video), audio, want_key, bitrate: new_bitrate })
    }
}
