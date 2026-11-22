//! Peer-connection hub over an engine trait (Task 13). `PeerHub` ports the behaviour of
//! `web/src/rtc.ts`'s `PeerHub` (offer / accept / close, ICE candidates buffered until the remote
//! description is set); the transport itself is a `PeerEngine` (`FakeEngine` for tests, libwebrtc for real).
pub mod engine;
pub mod fake;
pub mod hub;

#[cfg(feature = "libwebrtc")]
pub mod engine_libwebrtc;

pub use engine::{
    ConnState, ConnectionMetrics, EventTx, PeerConnection, PeerEngine, PeerEvent, QualityLimitation, RtcError, SdpKind,
};
pub use hub::PeerHub;
