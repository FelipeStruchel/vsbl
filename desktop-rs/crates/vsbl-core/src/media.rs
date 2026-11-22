//! The capture + encode side of a live session, behind traits so `Session` can be tested with a fake.
//! The real implementation is `media_win::WinMedia` (`#[cfg(windows)]`).
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc::UnboundedSender;
use vsbl_capture::encoder::EncodedUnit;

use crate::session::SessionError;

/// Platform-neutral capture source (maps onto `vsbl_capture::video::CaptureSource` on Windows).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceSpec {
    /// Index into the monitor list (primary = 0).
    Monitor(u32),
    /// HWND value.
    Window(isize),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaRequest {
    pub source: SourceSpec,
    /// System audio is captured excluding this process tree (e.g. a chat app that would echo);
    /// `None` = exclude our own process.
    pub exclude_pid: Option<u32>,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_bps: u32,
}

/// What a running source produces.
pub enum MediaOut {
    /// One Annex B H.264 access unit.
    Video(EncodedUnit),
    /// Interleaved 48 kHz stereo PCM.
    AudioPcm(Vec<i16>),
    /// The encoded picture size changed (first frame, or the source switched to a different size): sent
    /// before the first unit of that size so the transport can label frames correctly.
    Resolution { width: u32, height: u32 },
    /// Something in the source broke on its own (capture item closed, encoder dead, audio gone).
    Failed(MediaFailure),
}

/// A source-side failure reported through the sink. `fatal`: the stream cannot continue and `Session` stops
/// the live session; otherwise it is only a notice (e.g. audio lost, video still flowing, or the encoder
/// fell back to software).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaFailure {
    pub fatal: bool,
    pub message: String,
}

impl MediaFailure {
    pub fn fatal(message: impl Into<String>) -> Self {
        Self { fatal: true, message: message.into() }
    }
    pub fn notice(message: impl Into<String>) -> Self {
        Self { fatal: false, message: message.into() }
    }
}

pub type MediaSink = UnboundedSender<MediaOut>;

/// A started capture + encoder (+ audio). Dropping it without `stop` must not leak threads, but `Session`
/// always calls `stop`.
pub trait MediaSource: Send {
    fn set_bitrate(&mut self, bps: u32);
    fn request_keyframe(&mut self);
    /// Stops capture; no more units are sent afterwards.
    fn stop(&mut self);
}

pub trait MediaBackend: Send + Sync {
    fn start(&self, req: &MediaRequest, sink: MediaSink) -> Result<Box<dyn MediaSource>, SessionError>;
}

/// Backend for platforms without native capture: every start fails.
pub struct NoMedia;

impl MediaBackend for NoMedia {
    fn start(&self, _req: &MediaRequest, _sink: MediaSink) -> Result<Box<dyn MediaSource>, SessionError> {
        Err(SessionError::Media("no capture backend on this platform".into()))
    }
}

// ---------- fake, for tests (and for Task 15 tooling) ----------

#[derive(Default)]
pub struct FakeMediaState {
    pub starts: Mutex<Vec<MediaRequest>>,
    pub sinks: Mutex<Vec<MediaSink>>,
    pub stops: AtomicU32,
    pub keyframes: AtomicU32,
    pub bitrates: Mutex<Vec<u32>>,
    pub fail_next_start: AtomicBool,
    /// Number of upcoming `start` calls that fail (in addition to `fail_next_start`).
    pub fail_starts: AtomicU32,
}

/// Records every call; tests push media through `state.sinks`.
#[derive(Clone, Default)]
pub struct FakeMedia {
    pub state: Arc<FakeMediaState>,
}

impl FakeMedia {
    pub fn new() -> Self {
        Self::default()
    }
}

struct FakeSource {
    state: Arc<FakeMediaState>,
}

impl MediaSource for FakeSource {
    fn set_bitrate(&mut self, bps: u32) {
        self.state.bitrates.lock().unwrap().push(bps);
    }
    fn request_keyframe(&mut self) {
        self.state.keyframes.fetch_add(1, Ordering::SeqCst);
    }
    fn stop(&mut self) {
        self.state.stops.fetch_add(1, Ordering::SeqCst);
    }
}

impl MediaBackend for FakeMedia {
    fn start(&self, req: &MediaRequest, sink: MediaSink) -> Result<Box<dyn MediaSource>, SessionError> {
        let left = self.state.fail_starts.load(Ordering::SeqCst);
        let counted = left > 0;
        if counted {
            self.state.fail_starts.store(left - 1, Ordering::SeqCst);
        }
        if counted || self.state.fail_next_start.swap(false, Ordering::SeqCst) {
            return Err(SessionError::Media("fake start failure".into()));
        }
        self.state.starts.lock().unwrap().push(req.clone());
        self.state.sinks.lock().unwrap().push(sink);
        Ok(Box::new(FakeSource { state: self.state.clone() }))
    }
}
