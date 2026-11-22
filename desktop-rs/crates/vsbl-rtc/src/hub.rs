//! Port of `web/src/rtc.ts`'s `PeerHub` over the `PeerEngine` trait: one connection per remote peer,
//! `offer` (host side), `accept` of `{sdp}` / `{candidate}` blobs, ICE candidates buffered until the
//! remote description is set, `close` / `close_all` / `has`, fan-out of encoded media.
use crate::engine::{ConnectionMetrics, PeerConnection, PeerEngine, PeerEvent, RtcError, SdpKind};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};
use tokio::task::JoinHandle;
use vsbl_capture::encoder::EncodedUnit;
use vsbl_signaling::IceServer;

/// Bound on remembered closed peer ids.
const MAX_TOMBSTONES: usize = 256;

pub type SignalSender = Arc<dyn Fn(&str, Value) + Send + Sync>;

struct Peer {
    conn: Box<dyn PeerConnection>,
    remote_set: bool,
    /// Candidates that arrived before the remote description.
    pending: Vec<Value>,
    forwarder: JoinHandle<()>,
    /// Cleared before the connection is closed so events it raises while closing (`Closed`, from another
    /// thread, racing `forwarder.abort()`) never reach the consumer as if they were the next connection's.
    alive: Arc<AtomicBool>,
}

pub struct PeerHub {
    engine: Arc<dyn PeerEngine>,
    ice: Vec<IceServer>,
    send: SignalSender,
    peers: HashMap<String, Peer>,
    /// Peers whose connection we closed (bounded): late candidates/answers addressed to them are dropped
    /// instead of re-creating a connection (a leaked native PeerConnection that also makes `has()` lie).
    closed: HashSet<String>,
    events_tx: UnboundedSender<(String, PeerEvent)>,
    events_rx: Option<UnboundedReceiver<(String, PeerEvent)>>,
}

impl PeerHub {
    pub fn new(engine: Arc<dyn PeerEngine>, ice: Vec<IceServer>, send: SignalSender) -> Self {
        let (events_tx, events_rx) = mpsc::unbounded_channel();
        PeerHub { engine, ice, send, peers: HashMap::new(), closed: HashSet::new(), events_tx, events_rx: Some(events_rx) }
    }

    /// Replaces the ICE servers used by connections created from now on (e.g. fresh TURN credentials after
    /// a signaling reconnect); existing connections keep theirs.
    pub fn set_ice_servers(&mut self, ice: Vec<IceServer>) {
        self.ice = ice;
    }

    /// Ids of the peers that currently have a connection.
    pub fn peer_ids(&self) -> Vec<String> {
        self.peers.keys().cloned().collect()
    }

    /// Everything the engine raises except local ICE candidates (those go straight to `send`):
    /// connection state, tracks, keyframe requests and congestion-control targets, tagged with the peer
    /// id. Source-level events (keyframe / bitrate) of a shared-source engine carry an arbitrary peer id.
    /// Can be taken once.
    pub fn take_events(&mut self) -> Option<UnboundedReceiver<(String, PeerEvent)>> {
        self.events_rx.take()
    }

    /// Needs a running tokio runtime (spawns the per-peer event forwarder).
    fn ensure(&mut self, peer_id: &str) -> &mut Peer {
        self.closed.remove(peer_id);
        if !self.peers.contains_key(peer_id) {
            let (tx, mut rx) = mpsc::unbounded_channel::<PeerEvent>();
            let conn = self.engine.new_connection(&self.ice, tx);
            let (send, events, id) = (self.send.clone(), self.events_tx.clone(), peer_id.to_owned());
            let alive = Arc::new(AtomicBool::new(true));
            let alive_f = alive.clone();
            let forwarder = tokio::spawn(async move {
                while let Some(ev) = rx.recv().await {
                    if !alive_f.load(Ordering::SeqCst) {
                        continue;
                    }
                    match ev {
                        PeerEvent::LocalCandidate(c) => send(&id, c),
                        other => {
                            let _ = events.send((id.clone(), other));
                        }
                    }
                }
            });
            self.peers.insert(peer_id.to_owned(), Peer { conn, remote_set: false, pending: vec![], forwarder, alive });
        }
        self.peers.get_mut(peer_id).expect("just inserted")
    }

    /// Host side: build an offer (H.264 first, done by the engine) and send `{sdp:{type:"offer",sdp}}`.
    pub async fn offer(&mut self, peer_id: &str) -> Result<(), RtcError> {
        let sdp = self.ensure(peer_id).conn.create_offer().await?;
        (self.send)(peer_id, json!({ "sdp": { "type": "offer", "sdp": sdp } }));
        Ok(())
    }

    /// Either side: consume an incoming `{sdp}` or `{candidate}` blob.
    pub async fn accept(&mut self, peer_id: &str, data: Value) -> Result<(), RtcError> {
        if let Some(sdp) = data.get("sdp").filter(|v| !v.is_null()) {
            let kind = match sdp.get("type").and_then(Value::as_str) {
                Some("offer") => SdpKind::Offer,
                Some("answer") => SdpKind::Answer,
                other => return Err(RtcError::new(format!("unsupported sdp type {other:?}"))),
            };
            let text = sdp.get("sdp").and_then(Value::as_str).unwrap_or_default().to_owned();
            if kind == SdpKind::Answer && !self.peers.contains_key(peer_id) {
                return Ok(()); // answer to an offer of a connection that is gone
            }
            let peer = self.ensure(peer_id);
            peer.conn.set_remote_description(kind, &text).await?;
            peer.remote_set = true;
            for c in std::mem::take(&mut peer.pending) {
                if let Err(e) = peer.conn.add_ice_candidate(c).await {
                    eprintln!("addIceCandidate failed: {e}");
                }
            }
            if kind == SdpKind::Offer {
                let answer = peer.conn.create_answer().await?;
                (self.send)(peer_id, json!({ "sdp": { "type": "answer", "sdp": answer } }));
            }
        } else if let Some(c) = data.get("candidate").filter(|v| !v.is_null()) {
            if self.closed.contains(peer_id) && !self.peers.contains_key(peer_id) {
                return Ok(()); // stray candidate for a connection we closed
            }
            let peer = self.ensure(peer_id);
            if !peer.remote_set {
                peer.pending.push(c.clone());
                return Ok(());
            }
            if let Err(e) = peer.conn.add_ice_candidate(c.clone()).await {
                eprintln!("addIceCandidate failed: {e}");
            }
        }
        Ok(())
    }

    pub fn close(&mut self, peer_id: &str) {
        if let Some(mut p) = self.peers.remove(peer_id) {
            p.alive.store(false, Ordering::SeqCst);
            p.conn.close();
            p.forwarder.abort();
            if self.closed.len() >= MAX_TOMBSTONES {
                self.closed.clear();
            }
            self.closed.insert(peer_id.to_owned());
        }
    }

    pub fn close_all(&mut self) {
        let ids: Vec<String> = self.peers.keys().cloned().collect();
        for id in ids {
            self.close(&id);
        }
    }

    pub fn has(&self, peer_id: &str) -> bool {
        self.peers.contains_key(peer_id)
    }

    /// Sends one encoded unit to every open connection (once to the engine's shared source if it has one).
    pub fn push_video(&mut self, unit: &EncodedUnit) {
        if self.peers.is_empty() || self.engine.push_video(unit) {
            return;
        }
        for p in self.peers.values_mut() {
            p.conn.push_video(unit);
        }
    }

    /// Opus packet to every open connection (engines that cannot send pre-encoded audio ignore it).
    pub fn push_audio(&mut self, opus: &[u8]) {
        for p in self.peers.values_mut() {
            p.conn.push_audio(opus);
        }
    }

    /// 48 kHz interleaved stereo PCM, for engines that Opus-encode themselves (libwebrtc).
    pub fn push_audio_pcm(&mut self, pcm: &[i16]) {
        if self.peers.is_empty() || self.engine.push_audio_pcm(pcm) {
            return;
        }
        for p in self.peers.values_mut() {
            p.conn.push_audio_pcm(pcm);
        }
    }

    pub async fn metrics_all(&mut self) -> HashMap<String, ConnectionMetrics> {
        let mut out = HashMap::new();
        for (id, p) in self.peers.iter_mut() {
            out.insert(id.clone(), p.conn.metrics().await);
        }
        out
    }
}

impl Drop for PeerHub {
    fn drop(&mut self) {
        self.close_all();
    }
}
