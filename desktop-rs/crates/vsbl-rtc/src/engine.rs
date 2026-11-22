//! The transport abstraction the hub works against.
use async_trait::async_trait;
use serde_json::Value;
use tokio::sync::mpsc::UnboundedSender;
use vsbl_capture::encoder::EncodedUnit;
use vsbl_signaling::IceServer;

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct RtcError(pub String);

impl RtcError {
    pub fn new(msg: impl Into<String>) -> Self {
        RtcError(msg.into())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SdpKind {
    Offer,
    Answer,
}

impl SdpKind {
    pub fn as_str(self) -> &'static str {
        match self {
            SdpKind::Offer => "offer",
            SdpKind::Answer => "answer",
        }
    }
}

/// Why the outbound encode is capped (mirrors `qualityLimitationReason`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QualityLimitation {
    None,
    Bandwidth,
    Cpu,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ConnectionMetrics {
    /// Round-trip time on the active candidate pair, ms.
    pub rtt_ms: Option<u32>,
    /// Encoded (host) or decoded (viewer) frame rate.
    pub fps: Option<u32>,
    pub limitation: Option<QualityLimitation>,
}

/// `RTCPeerConnectionState`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnState {
    New,
    Connecting,
    Connected,
    Disconnected,
    Failed,
    Closed,
}

/// Events an engine connection raises (from arbitrary threads) through the sender it was created with.
#[derive(Debug, Clone, PartialEq)]
pub enum PeerEvent {
    /// A local ICE candidate, already in the wire shape `{candidate:{candidate,sdpMid,sdpMLineIndex}}`.
    LocalCandidate(Value),
    State(ConnState),
    Track,
    /// The remote side (PLI/FIR) or a freshly connected peer needs a keyframe: the caller must
    /// `request_keyframe()` on the encoder. Not part of the original plan; needed because the libwebrtc
    /// pre-encoded pass-through only surfaces these requests, it cannot produce the keyframe itself.
    KeyframeRequested,
    /// Congestion-control (GCC) target in bits/s: the caller applies it with `set_bitrate` on the encoder.
    BitrateTarget(u32),
}

pub type EventTx = UnboundedSender<PeerEvent>;

#[async_trait]
pub trait PeerConnection: Send {
    /// Builds the offer (H.264 preferred, see `PeerEngine`) and sets it as the local description;
    /// returns its SDP text.
    async fn create_offer(&mut self) -> Result<String, RtcError>;
    /// Builds the answer to the current remote offer and sets it locally; returns the SDP text.
    async fn create_answer(&mut self) -> Result<String, RtcError>;
    async fn set_remote_description(&mut self, kind: SdpKind, sdp: &str) -> Result<(), RtcError>;
    /// `candidate` is the `RTCIceCandidateInit` JSON (`candidate`, `sdpMid`, `sdpMLineIndex`).
    async fn add_ice_candidate(&mut self, candidate: Value) -> Result<(), RtcError>;
    async fn metrics(&mut self) -> ConnectionMetrics;
    /// One encoded Annex B access unit for this connection only (engines with a shared media source
    /// handle it in `PeerEngine::push_video` instead and ignore this).
    fn push_video(&mut self, unit: &EncodedUnit);
    /// One Opus packet. libwebrtc cannot send pre-encoded audio (it encodes Opus itself from PCM), so
    /// that engine ignores this and takes `push_audio_pcm`.
    fn push_audio(&mut self, opus: &[u8]);
    /// Interleaved 48 kHz stereo PCM, any whole number of 10 ms chunks (960 i16 per 10 ms).
    fn push_audio_pcm(&mut self, _pcm: &[i16]) {}
    fn close(&mut self);
}

pub trait PeerEngine: Send + Sync {
    /// New host-side connection (video + audio tracks already attached, H.264 first in the video codec
    /// preferences). Events are delivered through `on_event`.
    fn new_connection(&self, ice: &[IceServer], on_event: EventTx) -> Box<dyn PeerConnection>;

    /// Engines whose connections share one media source (libwebrtc: one `NativeVideoSource` feeds every
    /// peer) take the unit here, once. Returns false = not handled, the hub then calls
    /// `PeerConnection::push_video` on every open connection.
    fn push_video(&self, _unit: &EncodedUnit) -> bool {
        false
    }
    /// The encoded picture size changed (source switch / window resized). Engines that label frames with a
    /// resolution take it here; the default ignores it.
    fn set_resolution(&self, _width: u32, _height: u32) {}
    /// Same as `push_video`, for PCM audio.
    fn push_audio_pcm(&self, _pcm: &[i16]) -> bool {
        false
    }
}
