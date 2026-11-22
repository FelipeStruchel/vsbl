//! Real capture + encoder + system-audio backend (Windows only): the glue that used to live in
//! `vsbl-rtc-e2e`. Video: `VideoCapture` -> `select_encoder` (hardware MFT first) -> `MediaOut::Video`;
//! audio: `LoopbackCapture` (f32 -> i16) -> `MediaOut::AudioPcm`.
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use vsbl_capture::audio::LoopbackCapture;
use vsbl_capture::encoder::{select_encoder, EncoderConfig};
use vsbl_capture::video::{CaptureSource, VideoCapture};

use crate::media::{MediaBackend, MediaOut, MediaRequest, MediaSink, MediaSource, SourceSpec};
use crate::session::SessionError;

pub struct WinMedia;

#[derive(Default)]
struct Ctl {
    want_key: AtomicBool,
    want_bps: AtomicU32,
}

struct WinSource {
    ctl: Arc<Ctl>,
    video: Option<VideoCapture>,
    audio: LoopbackCapture,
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
        let cfg = EncoderConfig { width: req.width, height: req.height, fps: req.fps, bitrate_bps: req.bitrate_bps };
        let mut enc = select_encoder(&cfg).map_err(|e| SessionError::Media(e.to_string()))?;
        let ctl = Arc::new(Ctl::default());
        let source = match req.source {
            SourceSpec::Monitor(i) => CaptureSource::Monitor(i),
            SourceSpec::Window(h) => CaptureSource::Window(h),
        };
        let (c2, vsink) = (ctl.clone(), sink.clone());
        let video = VideoCapture::start(
            source,
            req.fps,
            Box::new(move |frame| {
                if c2.want_key.swap(false, Ordering::SeqCst) {
                    enc.request_keyframe();
                }
                let bps = c2.want_bps.swap(0, Ordering::SeqCst);
                if bps > 0 {
                    enc.set_bitrate(bps);
                }
                if let Ok(units) = enc.encode(&frame) {
                    for u in units {
                        let _ = vsink.send(MediaOut::Video(u));
                    }
                }
            }),
        )
        .map_err(|e| SessionError::Media(e.to_string()))?;

        let mut audio = LoopbackCapture::new();
        let pid = req.exclude_pid.unwrap_or_else(std::process::id);
        let started = audio.start(
            pid,
            true,
            Box::new(move |pcm| {
                let v: Vec<i16> = pcm.iter().map(|s| (s.clamp(-1.0, 1.0) * 32767.0) as i16).collect();
                let _ = sink.send(MediaOut::AudioPcm(v));
            }),
            Box::new(|e| eprintln!("vsbl-core: audio error: {e}")),
        );
        if let Err(e) = started {
            video.stop();
            return Err(SessionError::Media(e.to_string()));
        }
        Ok(Box::new(WinSource { ctl, video: Some(video), audio }))
    }
}
