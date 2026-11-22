//! In-memory `PeerEngine` for tests: records every call, lets tests inject events.
use crate::engine::{ConnectionMetrics, EventTx, PeerConnection, PeerEngine, PeerEvent, RtcError, SdpKind};
use async_trait::async_trait;
use serde_json::Value;
use std::sync::{Arc, Mutex};
use vsbl_capture::encoder::EncodedUnit;
use vsbl_signaling::IceServer;

/// Shared log + per-connection handles, so a test can observe and drive connections the hub owns.
#[derive(Default)]
pub struct FakeShared {
    /// Chronological calls, "<conn index>:<call>", e.g. `0:set_remote(answer)`, `0:add_candidate(c1)`.
    pub log: Mutex<Vec<String>>,
    /// Video units received per connection index (first byte of data as an id), `closed` flags.
    pub video: Mutex<Vec<Vec<u8>>>,
    pub closed: Mutex<Vec<bool>>,
    pub events: Mutex<Vec<EventTx>>,
    pub ice_seen: Mutex<Vec<usize>>,
    pub metrics: Mutex<ConnectionMetrics>,
    /// Behave like libwebrtc: one shared media source, units taken once at engine level.
    pub shared_source: std::sync::atomic::AtomicBool,
    pub engine_video: Mutex<Vec<u8>>,
    pub resolutions: Mutex<Vec<(u32, u32)>>,
    /// Number of upcoming `create_offer` calls that fail.
    pub fail_offers: std::sync::atomic::AtomicU32,
}

#[derive(Clone, Default)]
pub struct FakeEngine {
    pub shared: Arc<FakeShared>,
}

impl FakeEngine {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn log(&self) -> Vec<String> {
        self.shared.log.lock().unwrap().clone()
    }
    /// Raise an engine event on connection `idx`.
    pub fn emit(&self, idx: usize, ev: PeerEvent) {
        let _ = self.shared.events.lock().unwrap()[idx].send(ev);
    }
}

struct FakeConn {
    idx: usize,
    shared: Arc<FakeShared>,
}

impl FakeConn {
    fn note(&self, s: String) {
        self.shared.log.lock().unwrap().push(format!("{}:{}", self.idx, s));
    }
}

#[async_trait]
impl PeerConnection for FakeConn {
    async fn create_offer(&mut self) -> Result<String, RtcError> {
        use std::sync::atomic::Ordering;
        let left = self.shared.fail_offers.load(Ordering::SeqCst);
        if left > 0 {
            self.shared.fail_offers.store(left - 1, Ordering::SeqCst);
            self.note("create_offer_failed".into());
            return Err(RtcError::new("fake create_offer failure"));
        }
        self.note("create_offer".into());
        Ok(format!("v=0 fake-offer-{}", self.idx))
    }
    async fn create_answer(&mut self) -> Result<String, RtcError> {
        self.note("create_answer".into());
        Ok(format!("v=0 fake-answer-{}", self.idx))
    }
    async fn set_remote_description(&mut self, kind: SdpKind, sdp: &str) -> Result<(), RtcError> {
        self.note(format!("set_remote({},{sdp})", kind.as_str()));
        Ok(())
    }
    async fn add_ice_candidate(&mut self, candidate: Value) -> Result<(), RtcError> {
        self.note(format!("add_candidate({})", candidate.as_str().unwrap_or("?")));
        Ok(())
    }
    async fn metrics(&mut self) -> ConnectionMetrics {
        *self.shared.metrics.lock().unwrap()
    }
    fn push_video(&mut self, unit: &EncodedUnit) {
        self.shared.video.lock().unwrap()[self.idx].push(unit.data.first().copied().unwrap_or(0));
    }
    fn push_audio(&mut self, _opus: &[u8]) {}
    fn close(&mut self) {
        self.note("close".into());
        self.shared.closed.lock().unwrap()[self.idx] = true;
    }
}

impl PeerEngine for FakeEngine {
    fn push_video(&self, unit: &EncodedUnit) -> bool {
        if !self.shared.shared_source.load(std::sync::atomic::Ordering::SeqCst) {
            return false;
        }
        self.shared.engine_video.lock().unwrap().push(unit.data.first().copied().unwrap_or(0));
        true
    }

    fn set_resolution(&self, width: u32, height: u32) {
        self.shared.resolutions.lock().unwrap().push((width, height));
    }

    fn new_connection(&self, ice: &[IceServer], on_event: EventTx) -> Box<dyn PeerConnection> {
        let idx = self.shared.video.lock().unwrap().len();
        self.shared.video.lock().unwrap().push(vec![]);
        self.shared.closed.lock().unwrap().push(false);
        self.shared.events.lock().unwrap().push(on_event);
        self.shared.ice_seen.lock().unwrap().push(ice.len());
        Box::new(FakeConn { idx, shared: self.shared.clone() })
    }
}
