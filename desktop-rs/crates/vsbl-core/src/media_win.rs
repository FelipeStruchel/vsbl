//! Real capture + encoder + system-audio backend (Windows only): the glue that used to live in
//! `vsbl-rtc-e2e`. Video: `VideoCapture` -> `select_encoder` (hardware MFT first) -> `MediaOut::Video`;
//! audio: `LoopbackCapture` (f32 -> i16) -> `MediaOut::AudioPcm`.
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;
use vsbl_capture::audio::LoopbackCapture;
use vsbl_capture::encoder::{select_encoder, select_software_encoder, EncoderConfig, EncoderKind, VideoEncoder};
use vsbl_capture::video::{CaptureSource, VideoCapture, VideoFrame};

use crate::media::{MediaBackend, MediaFailure, MediaOut, MediaRequest, MediaSink, MediaSource, SourceSpec};
use crate::session::SessionError;

pub struct WinMedia;

#[derive(Default)]
struct Ctl {
    want_key: AtomicBool,
    want_bps: AtomicU32,
}

/// Consecutive encode errors before the encoder is replaced (hardware -> software) or given up on.
const MAX_ENCODE_ERRORS: u32 = 5;
/// How often the watcher checks whether the captured window/monitor went away.
const CLOSED_POLL: Duration = Duration::from_millis(250);

/// Encodes captured frames and reports what goes wrong instead of swallowing it: a changed picture size,
/// a hardware encoder that died (one mid-stream fallback to OpenH264) and an unrecoverable encoder.
struct VideoPump {
    enc: Box<dyn VideoEncoder>,
    ctl: Arc<Ctl>,
    sink: MediaSink,
    fps: u32,
    bitrate_bps: u32,
    size: (u32, u32),
    errors: u32,
    fell_back: bool,
    dead: bool,
}

impl VideoPump {
    fn on_frame(&mut self, frame: VideoFrame) {
        if self.dead {
            return;
        }
        let size = (frame.width & !1, frame.height & !1);
        if size != self.size {
            self.size = size;
            let _ = self.sink.send(MediaOut::Resolution { width: size.0, height: size.1 });
        }
        if self.ctl.want_key.swap(false, Ordering::SeqCst) {
            self.enc.request_keyframe();
        }
        let bps = self.ctl.want_bps.swap(0, Ordering::SeqCst);
        if bps > 0 {
            self.bitrate_bps = bps;
            self.enc.set_bitrate(bps);
        }
        match self.enc.encode(&frame) {
            Ok(units) => {
                self.errors = 0;
                for u in units {
                    let _ = self.sink.send(MediaOut::Video(u));
                }
            }
            Err(e) => {
                self.errors += 1;
                if self.errors <= 3 || self.errors.is_multiple_of(60) {
                    eprintln!("vsbl-core: encode error #{}: {e}", self.errors);
                }
                if self.errors >= MAX_ENCODE_ERRORS {
                    self.recover(&e.to_string(), size);
                }
            }
        }
    }

    fn recover(&mut self, why: &str, size: (u32, u32)) {
        if self.enc.kind() == EncoderKind::Hardware && !self.fell_back {
            self.fell_back = true;
            let cfg = EncoderConfig { width: size.0, height: size.1, fps: self.fps, bitrate_bps: self.bitrate_bps };
            match select_software_encoder(&cfg) {
                Ok(sw) => {
                    self.enc = sw; // a fresh stream starts on a keyframe
                    self.errors = 0;
                    let _ = self.sink.send(MediaOut::Failed(MediaFailure::notice(format!(
                        "o encoder de hardware falhou ({why}); usando encoder por software"
                    ))));
                    return;
                }
                Err(e) => {
                    self.fail(format!("o encoder de hardware falhou ({why}) e o de software também ({e})"));
                    return;
                }
            }
        }
        self.fail(format!("o encoder de vídeo falhou repetidamente: {why}"));
    }

    fn fail(&mut self, message: String) {
        self.dead = true;
        let _ = self.sink.send(MediaOut::Failed(MediaFailure::fatal(message)));
    }
}

struct WinSource {
    ctl: Arc<Ctl>,
    video: Option<VideoCapture>,
    audio: LoopbackCapture,
    stopped: Arc<AtomicBool>,
    watcher: Option<JoinHandle<()>>,
}

// The capture/audio handles hold OS handles and thread joins; they are only ever used from the session
// actor (start/stop), never concurrently.
unsafe impl Send for WinSource {}

impl MediaSource for WinSource {
    fn set_bitrate(&mut self, bps: u32) {
        self.ctl.want_bps.store(bps, Ordering::SeqCst);
    }
    fn request_keyframe(&mut self) {
        self.ctl.want_key.store(true, Ordering::SeqCst);
    }
    fn stop(&mut self) {
        self.stopped.store(true, Ordering::SeqCst);
        if let Some(w) = self.watcher.take() {
            let _ = w.join();
        }
        self.audio.stop();
        if let Some(v) = self.video.take() {
            v.stop();
        }
    }
}

impl Drop for WinSource {
    fn drop(&mut self) {
        self.stop();
    }
}

impl MediaBackend for WinMedia {
    fn start(&self, req: &MediaRequest, sink: MediaSink) -> Result<Box<dyn MediaSource>, SessionError> {
        vsbl_capture::platform::ensure_platform_supported().map_err(SessionError::Media)?;
        let cfg = EncoderConfig { width: req.width, height: req.height, fps: req.fps, bitrate_bps: req.bitrate_bps };
        let enc = select_encoder(&cfg).map_err(|e| SessionError::Media(e.to_string()))?;
        let ctl = Arc::new(Ctl::default());
        let source = match req.source {
            SourceSpec::Monitor(i) => CaptureSource::Monitor(i),
            SourceSpec::Window(h) => CaptureSource::Window(h),
        };
        let mut pump = VideoPump {
            enc,
            ctl: ctl.clone(),
            sink: sink.clone(),
            fps: req.fps,
            bitrate_bps: req.bitrate_bps,
            size: (0, 0),
            errors: 0,
            fell_back: false,
            dead: false,
        };
        let video = VideoCapture::start(source, req.fps, Box::new(move |frame| pump.on_frame(frame)))
            .map_err(|e| SessionError::Media(e.to_string()))?;

        let mut audio = LoopbackCapture::new();
        let pid = req.exclude_pid.unwrap_or_else(std::process::id);
        let (asink, esink) = (sink.clone(), sink.clone());
        let started = audio.start(
            pid,
            true,
            Box::new(move |pcm| {
                let v: Vec<i16> = pcm.iter().map(|s| (s.clamp(-1.0, 1.0) * 32767.0) as i16).collect();
                let _ = asink.send(MediaOut::AudioPcm(v));
            }),
            Box::new(move |e| {
                eprintln!("vsbl-core: audio error: {e}");
                // Video keeps flowing; viewers just lose the sound, and the UI is told.
                let _ = esink.send(MediaOut::Failed(MediaFailure::notice(format!("áudio indisponível: {e}"))));
            }),
        );
        if let Err(e) = started {
            video.stop();
            return Err(SessionError::Media(e.to_string()));
        }

        // The pacer thread exits silently when the captured window closes / the monitor goes away; poll the
        // flag so that does not look like a frozen stream.
        let stopped = Arc::new(AtomicBool::new(false));
        let (closed, st, wsink) = (video.closed_flag(), stopped.clone(), sink);
        let watcher = std::thread::Builder::new()
            .name("vsbl-capture-watch".into())
            .spawn(move || {
                while !st.load(Ordering::SeqCst) {
                    if closed.load(Ordering::SeqCst) {
                        let _ = wsink.send(MediaOut::Failed(MediaFailure::fatal(
                            "a fonte capturada foi fechada (janela fechada ou monitor removido)",
                        )));
                        return;
                    }
                    std::thread::sleep(CLOSED_POLL);
                }
            })
            .ok();
        Ok(Box::new(WinSource { ctl, video: Some(video), audio, stopped, watcher }))
    }
}
