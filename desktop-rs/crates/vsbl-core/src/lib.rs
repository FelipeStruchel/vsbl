//! Headless orchestration of a vsbl host (Task 14): quality presets, retry scheduling and `Session`
//! (signaling + peer hub + capture/encoder behind the `MediaBackend` trait).
pub mod bitrate;
pub mod media;
pub mod quality;
pub mod retry;
pub mod session;

#[cfg(windows)]
pub mod media_win;

pub use media::{FakeMedia, MediaBackend, MediaFailure, MediaOut, MediaRequest, MediaSink, MediaSource, SourceSpec};
pub use session::{Session, SessionError, SessionEvent, ShareOptions, SignalingStatus};
