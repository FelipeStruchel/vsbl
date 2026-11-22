//! Headless host session (Task 14): the logic of `web/src/services/session.ts` without UI.
//!
//! One background actor task owns the signaling client, the `PeerHub`, the `RetryScheduler` and the running
//! `MediaSource`; `Session` is a cheap handle that sends it commands and reads a shared snapshot.
//!
//! Behaviour (mirrors the web/desktop host):
//! * `RoomJoined` / `PeerJoined` while live -> offer to the peer; `PeerLeft` -> close + cancel its retry.
//! * Peer state `Failed`/`Disconnected`/`Closed` -> the connection is closed and the `RetryScheduler`
//!   (1/2/4/8/15 s) re-offers while we are live; `Connected` -> recovered. A viewer's
//!   `{renegotiate:true}` signal resets the connection and re-offers.
//! * `switch_source` swaps the capture/encoder underneath; no peer connection is touched.
//! * Signaling loss does NOT close peer connections while the socket is down (media is peer to peer). The
//!   actor reconnects with a short backoff using the same client id, re-joins and re-announces sharing. The
//!   server restores ownership by client id but gives every socket a NEW peer id and tells the room the old
//!   one left; the web viewer closes its side on that, so after such a reconnect every viewer connection is
//!   reset and re-offered at once (Task 15 measurement). With an unchanged id, live connections are kept.
//! * Engine `KeyframeRequested` -> encoder keyframe; `BitrateTarget` -> `BitrateSmoother` -> encoder.
//! * Unlike the web client, `PeerStoppedSharing` does not close the connection: here connections carry OUR
//!   media to viewers, and a viewer that also presents must not lose our stream when it stops its own.
use std::collections::HashMap;
use std::future::pending;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::{mpsc, oneshot};
use vsbl_rtc::{ConnState, ConnectionMetrics, PeerEngine, PeerEvent, PeerHub};
use vsbl_signaling::{PeerInfo, RoomJoined, SignalingClient, SignalingError, SignalingEvent};

use crate::bitrate::BitrateSmoother;
#[cfg(not(windows))]
use crate::media::NoMedia;
use crate::media::{MediaBackend, MediaFailure, MediaOut, MediaRequest, MediaSource, SourceSpec};
use crate::quality::{default_bitrate_bps, find_quality_preset};
use crate::retry::RetryScheduler;

/// Reconnect backoff for the signaling socket, ms (last repeats).
/// Short on purpose (Task 15): the viewers drop their side the moment the server announces our old peer id
/// left, so every second until we are back on signaling is a second of frozen video.
const RECONNECT_DELAYS_MS: [u64; 3] = [250, 500, 1000];
const METRICS_EVERY: Duration = Duration::from_secs(1);

#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum SessionError {
    #[error("not joined to a room yet")]
    NotJoined,
    #[error("already live")]
    AlreadyLive,
    #[error("not live")]
    NotLive,
    #[error("media: {0}")]
    Media(String),
    #[error("session closed")]
    Closed,
}

#[derive(Debug, Clone)]
pub struct ShareOptions {
    pub source: SourceSpec,
    /// Process tree excluded from the captured system audio (`None` = our own process).
    pub exclude_pid: Option<u32>,
    pub quality_id: String,
    pub fps: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SignalingStatus {
    Connected,
    /// Socket lost; reconnecting (peer connections are untouched).
    Reconnecting(String),
}

#[derive(Debug, Clone)]
pub enum SessionEvent {
    Signaling(SignalingStatus),
    Joined { self_id: String, is_owner: bool, username: String, room_created: bool },
    PeersChanged(Vec<PeerInfo>),
    /// Per-viewer connection state.
    PeerState { peer_id: String, state: ConnState },
    /// Per-viewer metrics (rtt / fps / limitation), about once per second while live.
    Metrics { peer_id: String, metrics: ConnectionMetrics },
    LiveChanged(bool),
    /// Encoder bitrate changed by congestion control (after smoothing).
    BitrateApplied(u32),
    /// The capture/encoder side broke by itself. `fatal`: the live session was stopped (a `LiveChanged(false)`
    /// follows); otherwise only a notice (audio lost, encoder fell back to software, ...).
    MediaFailed { fatal: bool, message: String },
    /// Server error (`password-required`, `password-incorrect`, room full, ...) or an internal failure.
    Error { code: String, message: String },
}

#[derive(Default)]
struct Snapshot {
    self_id: Option<String>,
    is_owner: bool,
    username: String,
    peers: Vec<PeerInfo>,
    live: bool,
    signaling_connected: bool,
}

struct JoinParams {
    slug: String,
    password: Option<String>,
    username: Option<String>,
}

enum Msg {
    Join(JoinParams),
    GoLive(ShareOptions, oneshot::Sender<Result<(), SessionError>>),
    Switch(SourceSpec, String, u32, oneshot::Sender<Result<(), SessionError>>),
    StopLive(oneshot::Sender<()>),
    DropSocket,
    Shutdown(oneshot::Sender<()>),
    Retry(String),
    Connected(Result<(SignalingClient, mpsc::Receiver<SignalingEvent>), SignalingError>),
}

pub struct Session {
    tx: mpsc::UnboundedSender<Msg>,
    snap: Arc<Mutex<Snapshot>>,
    events: Mutex<Option<mpsc::UnboundedReceiver<SessionEvent>>>,
}

impl Session {
    /// Session with the platform's real capture backend (none outside Windows: `go_live` then fails).
    /// Must be called inside a tokio runtime (spawns the actor).
    pub fn new(url: &str, client_id: &str, engine: Arc<dyn PeerEngine>) -> Session {
        #[cfg(windows)]
        let media: Arc<dyn MediaBackend> = Arc::new(crate::media_win::WinMedia);
        #[cfg(not(windows))]
        let media: Arc<dyn MediaBackend> = Arc::new(NoMedia);
        Session::with_media(url, client_id, engine, media)
    }

    pub fn with_media(url: &str, client_id: &str, engine: Arc<dyn PeerEngine>, media: Arc<dyn MediaBackend>) -> Session {
        let (tx, rx) = mpsc::unbounded_channel();
        let (events_tx, events_rx) = mpsc::unbounded_channel();
        let snap = Arc::new(Mutex::new(Snapshot::default()));
        let sig_slot: Arc<Mutex<Option<Arc<SignalingClient>>>> = Arc::new(Mutex::new(None));
        let (media_tx, media_rx) = mpsc::unbounded_channel();
        let retry_tx = tx.clone();
        let actor = Actor {
            url: url.to_string(),
            client_id: client_id.to_string(),
            engine,
            backend: media,
            snap: snap.clone(),
            events: events_tx,
            msg_tx: tx.clone(),
            sig_slot,
            sig_rx: None,
            hub: None,
            hub_rx: None,
            retry: RetryScheduler::new(Arc::new(move |id: &str| {
                let _ = retry_tx.send(Msg::Retry(id.to_string()));
            })),
            states: HashMap::new(),
            join: None,
            resume_token: None,
            want_conn: false,
            connecting: false,
            attempt: 0,
            media: None,
            media_tx,
            media_rx,
            request: None,
            smoother: None,
        };
        tokio::spawn(actor.run(rx));
        Session { tx, snap, events: Mutex::new(Some(events_rx)) }
    }

    /// The event stream. Can be taken once.
    pub fn events(&self) -> mpsc::UnboundedReceiver<SessionEvent> {
        self.events.lock().unwrap().take().expect("Session::events() already taken")
    }

    /// Connects (with automatic reconnect from then on) and joins the room. Outcome arrives as events
    /// (`Joined`, or `Error` e.g. `password-required`). Calling it again on a live socket re-submits
    /// `join-room` (e.g. with the password after `password-required`).
    pub fn join(&self, slug: &str, password: Option<&str>, username: Option<&str>) {
        let _ = self.tx.send(Msg::Join(JoinParams {
            slug: slug.to_string(),
            password: password.map(str::to_string),
            username: username.map(str::to_string),
        }));
    }

    /// Starts capture + encode and announces sharing; offers to every peer in the room.
    pub async fn go_live(&self, opts: ShareOptions) -> Result<(), SessionError> {
        let (r, rx) = oneshot::channel();
        self.tx.send(Msg::GoLive(opts, r)).map_err(|_| SessionError::Closed)?;
        rx.await.map_err(|_| SessionError::Closed)?
    }

    /// Swaps the capture source / quality under the live peer connections (none is closed).
    pub async fn switch_source(&self, source: SourceSpec, quality_id: &str, fps: u32) -> Result<(), SessionError> {
        let (r, rx) = oneshot::channel();
        self.tx.send(Msg::Switch(source, quality_id.to_string(), fps, r)).map_err(|_| SessionError::Closed)?;
        rx.await.map_err(|_| SessionError::Closed)?
    }

    /// Stops capture, announces it and closes the viewer connections.
    pub async fn stop_live(&self) -> Result<(), SessionError> {
        let (r, rx) = oneshot::channel();
        self.tx.send(Msg::StopLive(r)).map_err(|_| SessionError::Closed)?;
        rx.await.map_err(|_| SessionError::Closed)
    }

    /// Stops everything (media, connections, socket) and ends the actor.
    pub async fn shutdown(&self) {
        let (r, rx) = oneshot::channel();
        if self.tx.send(Msg::Shutdown(r)).is_ok() {
            let _ = rx.await;
        }
    }

    pub fn peers(&self) -> Vec<PeerInfo> {
        self.snap.lock().unwrap().peers.clone()
    }
    pub fn self_id(&self) -> Option<String> {
        self.snap.lock().unwrap().self_id.clone()
    }
    pub fn is_owner(&self) -> bool {
        self.snap.lock().unwrap().is_owner
    }
    pub fn is_live(&self) -> bool {
        self.snap.lock().unwrap().live
    }
    pub fn is_signaling_connected(&self) -> bool {
        self.snap.lock().unwrap().signaling_connected
    }

    /// Test hook: closes the signaling socket as a network drop would (the actor then reconnects).
    #[doc(hidden)]
    pub fn drop_socket_for_test(&self) {
        let _ = self.tx.send(Msg::DropSocket);
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let (r, _rx) = oneshot::channel();
        let _ = self.tx.send(Msg::Shutdown(r));
    }
}

struct Actor {
    url: String,
    client_id: String,
    engine: Arc<dyn PeerEngine>,
    backend: Arc<dyn MediaBackend>,
    snap: Arc<Mutex<Snapshot>>,
    events: mpsc::UnboundedSender<SessionEvent>,
    msg_tx: mpsc::UnboundedSender<Msg>,
    /// Read by the hub's signal sender, so the hub survives socket replacement.
    sig_slot: Arc<Mutex<Option<Arc<SignalingClient>>>>,
    sig_rx: Option<mpsc::Receiver<SignalingEvent>>,
    hub: Option<PeerHub>,
    hub_rx: Option<mpsc::UnboundedReceiver<(String, PeerEvent)>>,
    retry: RetryScheduler,
    /// Last known connection state per peer with a connection.
    states: HashMap<String, ConnState>,
    join: Option<JoinParams>,
    /// `resumeToken` of our peer from the last `room-joined`; sent on re-join so the server accepts the takeover.
    resume_token: Option<String>,
    want_conn: bool,
    connecting: bool,
    attempt: usize,
    media: Option<Box<dyn MediaSource>>,
    media_tx: mpsc::UnboundedSender<MediaOut>,
    media_rx: mpsc::UnboundedReceiver<MediaOut>,
    /// Request of the running source (for `switch_source` to inherit `exclude_pid`, and to restore on failure).
    request: Option<MediaRequest>,
    smoother: Option<BitrateSmoother>,
}

async fn recv_opt<T>(r: &mut Option<mpsc::Receiver<T>>) -> Option<T> {
    match r {
        Some(r) => r.recv().await,
        None => pending().await,
    }
}

async fn recv_opt_unbounded<T>(r: &mut Option<mpsc::UnboundedReceiver<T>>) -> Option<T> {
    match r {
        Some(r) => r.recv().await,
        None => pending().await,
    }
}

impl Actor {
    fn emit(&self, ev: SessionEvent) {
        let _ = self.events.send(ev);
    }

    fn sig(&self) -> Option<Arc<SignalingClient>> {
        self.sig_slot.lock().unwrap().clone()
    }

    fn live(&self) -> bool {
        self.snap.lock().unwrap().live
    }

    async fn run(mut self, mut rx: mpsc::UnboundedReceiver<Msg>) {
        let mut metrics_tick = tokio::time::interval(METRICS_EVERY);
        metrics_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                msg = rx.recv() => match msg {
                    Some(Msg::Shutdown(r)) => { self.shutdown(); let _ = r.send(()); return; }
                    Some(m) => self.on_msg(m).await,
                    None => { self.shutdown(); return; }
                },
                ev = recv_opt(&mut self.sig_rx) => match ev {
                    Some(ev) => self.on_signaling(ev).await,
                    None => self.on_signaling(SignalingEvent::Disconnected("event stream closed".into())).await,
                },
                Some((peer, ev)) = recv_opt_unbounded(&mut self.hub_rx) => self.on_peer_event(peer, ev).await,
                Some(out) = self.media_rx.recv() => self.on_media(out),
                _ = metrics_tick.tick() => self.on_metrics_tick().await,
            }
        }
    }

    fn shutdown(&mut self) {
        self.want_conn = false;
        self.retry.clear();
        if let Some(mut m) = self.media.take() {
            m.stop();
        }
        if let Some(h) = self.hub.as_mut() {
            h.close_all();
        }
        if let Some(s) = self.sig_slot.lock().unwrap().take() {
            s.disconnect();
        }
        self.sig_rx = None;
        let mut sn = self.snap.lock().unwrap();
        sn.live = false;
        sn.signaling_connected = false;
    }

    async fn on_msg(&mut self, m: Msg) {
        match m {
            Msg::Join(p) => {
                self.want_conn = true;
                if let Some(sig) = self.sig() {
                    // Already on a socket (e.g. password retry): just re-submit join-room.
                    sig.join_room(&p.slug, p.password.as_deref(), p.username.as_deref());
                    self.join = Some(p);
                } else {
                    self.join = Some(p);
                    self.spawn_connect(Duration::ZERO);
                }
            }
            Msg::GoLive(opts, reply) => {
                let r = self.go_live(opts).await;
                let _ = reply.send(r);
            }
            Msg::Switch(source, q, fps, reply) => {
                let r = self.switch_source(source, &q, fps);
                let _ = reply.send(r);
            }
            Msg::StopLive(reply) => {
                self.stop_live();
                let _ = reply.send(());
            }
            Msg::DropSocket => {
                if let Some(s) = self.sig() {
                    s.disconnect();
                }
            }
            Msg::Retry(peer) => self.on_retry(&peer).await,
            Msg::Connected(res) => self.on_connected(res),
            Msg::Shutdown(_) => unreachable!("handled in run"),
        }
    }

    // ---- signaling connection ----

    fn spawn_connect(&mut self, delay: Duration) {
        if self.connecting || !self.want_conn {
            return;
        }
        self.connecting = true;
        let (url, id, tx) = (self.url.clone(), self.client_id.clone(), self.msg_tx.clone());
        tokio::spawn(async move {
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            let _ = tx.send(Msg::Connected(SignalingClient::connect(&url, &id).await));
        });
    }

    fn backoff(&mut self) -> Duration {
        let d = RECONNECT_DELAYS_MS[self.attempt.min(RECONNECT_DELAYS_MS.len() - 1)];
        self.attempt += 1;
        Duration::from_millis(d)
    }

    fn on_connected(&mut self, res: Result<(SignalingClient, mpsc::Receiver<SignalingEvent>), SignalingError>) {
        self.connecting = false;
        if !self.want_conn {
            if let Ok((c, _)) = res {
                c.disconnect();
            }
            return;
        }
        match res {
            Ok((client, rx)) => {
                self.attempt = 0;
                client.set_resume_token(self.resume_token.clone());
                if let Some(j) = &self.join {
                    client.join_room(&j.slug, j.password.as_deref(), j.username.as_deref());
                }
                *self.sig_slot.lock().unwrap() = Some(Arc::new(client));
                self.sig_rx = Some(rx);
            }
            Err(e) => {
                self.emit(SessionEvent::Signaling(SignalingStatus::Reconnecting(e.to_string())));
                let d = self.backoff();
                self.spawn_connect(d);
            }
        }
    }

    async fn on_signaling(&mut self, ev: SignalingEvent) {
        match ev {
            SignalingEvent::Connected => {
                self.snap.lock().unwrap().signaling_connected = true;
                self.emit(SessionEvent::Signaling(SignalingStatus::Connected));
            }
            SignalingEvent::Disconnected(reason) => {
                // Peer connections are deliberately left alone.
                *self.sig_slot.lock().unwrap() = None;
                self.sig_rx = None;
                self.snap.lock().unwrap().signaling_connected = false;
                if self.want_conn {
                    self.emit(SessionEvent::Signaling(SignalingStatus::Reconnecting(reason)));
                    let d = self.backoff();
                    self.spawn_connect(d);
                }
            }
            SignalingEvent::RoomJoined(r) => self.on_room_joined(r).await,
            SignalingEvent::PeerJoined(p) => {
                {
                    let mut sn = self.snap.lock().unwrap();
                    match sn.peers.iter_mut().find(|x| x.id == p.id) {
                        Some(x) => *x = p.clone(),
                        None => sn.peers.push(p.clone()),
                    }
                }
                self.emit_peers();
                if self.live() && self.hub.as_ref().is_some_and(|h| !h.has(&p.id)) {
                    self.offer(&p.id).await;
                }
            }
            SignalingEvent::PeerLeft(p) => {
                self.snap.lock().unwrap().peers.retain(|x| x.id != p.id);
                self.drop_peer(&p.id);
                self.emit_peers();
            }
            SignalingEvent::PeerSharing(p) => self.set_sharing(&p.id, true),
            SignalingEvent::PeerStoppedSharing(p) => self.set_sharing(&p.id, false),
            SignalingEvent::Signal(m) => self.on_signal(m.from, m.data).await,
            SignalingEvent::Error(e) => self.emit(SessionEvent::Error { code: e.code, message: e.message }),
        }
    }

    async fn on_room_joined(&mut self, r: RoomJoined) {
        self.resume_token = r.resume_token.clone();
        if let Some(sig) = self.sig() {
            sig.set_resume_token(r.resume_token.clone());
        }
        let new_identity;
        {
            let mut sn = self.snap.lock().unwrap();
            new_identity = sn.self_id.as_ref().is_some_and(|old| old != &r.self_id);
            sn.self_id = Some(r.self_id.clone());
            sn.is_owner = r.is_owner;
            sn.username = r.username.clone();
            sn.peers = r.peers.clone();
        }
        if self.hub.is_none() {
            let slot = self.sig_slot.clone();
            let mut hub = PeerHub::new(
                self.engine.clone(),
                r.ice_servers.clone(),
                Arc::new(move |to: &str, v: Value| {
                    if let Some(c) = slot.lock().unwrap().as_ref() {
                        c.signal(to, v);
                    }
                }),
            );
            self.hub_rx = hub.take_events();
            self.hub = Some(hub);
        } else if let Some(h) = self.hub.as_mut() {
            h.set_ice_servers(r.ice_servers.clone());
        }
        self.emit(SessionEvent::Joined {
            self_id: r.self_id.clone(),
            is_owner: r.is_owner,
            username: r.username.clone(),
            room_created: r.room_created,
        });
        self.emit_peers();

        // Viewers that left while the socket was down: their connections go away.
        let stale: Vec<String> = self
            .hub
            .as_ref()
            .map(|h| h.peer_ids())
            .unwrap_or_default()
            .into_iter()
            .filter(|id| !r.peers.iter().any(|p| &p.id == id))
            .collect();
        for id in stale {
            self.drop_peer(&id);
        }

        if self.live() {
            if let Some(s) = self.sig() {
                s.start_sharing();
            }
            // Signaling loss itself does not close anything (peer connections only need the socket to
            // negotiate). But the server gives every socket a NEW peer id and tells the room the old one left,
            // and the web viewer closes its side on that `peer-left` (measured, Task 15): so after a
            // reconnect under a new id every old connection is dead on the viewer's end and would only be
            // noticed through ICE failure seconds later. Reset and re-offer right away instead. If the id is
            // unchanged (nothing told the viewers we left) live connections are kept.
            for p in &r.peers {
                let alive = !new_identity
                    && self.hub.as_ref().is_some_and(|h| h.has(&p.id))
                    && matches!(
                        self.states.get(&p.id),
                        None | Some(ConnState::New) | Some(ConnState::Connecting) | Some(ConnState::Connected)
                    );
                if !alive {
                    if let Some(h) = self.hub.as_mut() {
                        h.close(&p.id);
                    }
                    self.states.remove(&p.id);
                    self.retry.stop(&p.id); // superseded by this offer
                    self.offer(&p.id).await;
                }
            }
        }
    }

    fn set_sharing(&mut self, id: &str, sharing: bool) {
        if let Some(p) = self.snap.lock().unwrap().peers.iter_mut().find(|p| p.id == id) {
            p.sharing = sharing;
        }
        self.emit_peers();
    }

    fn emit_peers(&self) {
        let peers = self.snap.lock().unwrap().peers.clone();
        self.emit(SessionEvent::PeersChanged(peers));
    }

    fn drop_peer(&mut self, id: &str) {
        if let Some(h) = self.hub.as_mut() {
            h.close(id);
        }
        self.states.remove(id);
        self.retry.stop(id);
    }

    async fn on_signal(&mut self, from: String, data: Value) {
        let renegotiate = data.get("renegotiate").and_then(Value::as_bool).unwrap_or(false);
        if renegotiate {
            if self.live() {
                if let Some(h) = self.hub.as_mut() {
                    h.close(&from);
                }
                self.states.remove(&from);
                self.retry.stop(&from); // superseded by this offer: a pending retry would replace the new connection
                self.offer(&from).await;
            }
            return;
        }
        if let Some(h) = self.hub.as_mut() {
            if let Err(e) = h.accept(&from, data).await {
                self.emit(SessionEvent::Error { code: "signal-failed".into(), message: e.to_string() });
            }
        }
    }

    async fn offer(&mut self, peer: &str) {
        let Some(h) = self.hub.as_mut() else { return };
        match h.offer(peer).await {
            Ok(()) => {
                self.states.entry(peer.to_string()).or_insert(ConnState::New);
            }
            Err(e) => {
                // Drop the half-built connection and keep trying with backoff: without this the viewer would
                // never be offered again (until it asks to renegotiate).
                h.close(peer);
                self.states.remove(peer);
                self.emit(SessionEvent::Error { code: "offer-failed".into(), message: e.to_string() });
                let known = self.snap.lock().unwrap().peers.iter().any(|p| p.id == peer);
                if self.live() && known {
                    self.retry.lost(peer);
                }
            }
        }
    }

    // ---- peer connection events ----

    async fn on_peer_event(&mut self, peer: String, ev: PeerEvent) {
        match ev {
            PeerEvent::State(s) => {
                if !self.hub.as_ref().is_some_and(|h| h.has(&peer)) {
                    return; // stale event of a connection we already closed
                }
                self.states.insert(peer.clone(), s);
                self.emit(SessionEvent::PeerState { peer_id: peer.clone(), state: s });
                match s {
                    ConnState::Connected => self.retry.recovered(&peer),
                    ConnState::Failed | ConnState::Disconnected | ConnState::Closed => {
                        if let Some(h) = self.hub.as_mut() {
                            h.close(&peer);
                        }
                        self.states.remove(&peer);
                        let still_here = self.snap.lock().unwrap().peers.iter().any(|p| p.id == peer);
                        if self.live() && still_here {
                            self.retry.lost(&peer);
                        }
                    }
                    ConnState::New | ConnState::Connecting => {}
                }
            }
            PeerEvent::KeyframeRequested => {
                if let Some(m) = self.media.as_mut() {
                    m.request_keyframe();
                }
            }
            PeerEvent::BitrateTarget(bps) => {
                if let (Some(sm), Some(m)) = (self.smoother.as_mut(), self.media.as_mut()) {
                    if let Some(v) = sm.update(bps, Instant::now()) {
                        m.set_bitrate(v);
                        self.emit(SessionEvent::BitrateApplied(v));
                    }
                }
            }
            PeerEvent::Track | PeerEvent::LocalCandidate(_) => {}
        }
    }

    async fn on_retry(&mut self, peer: &str) {
        let known = self.snap.lock().unwrap().peers.iter().any(|p| p.id == peer);
        // A `Retry` already queued when the peer recovered / was re-offered / left is stale.
        if !(self.live() && known && self.retry.is_tracked(peer)) {
            return;
        }
        if let Some(h) = self.hub.as_mut() {
            h.close(peer);
        }
        self.states.remove(peer);
        self.offer(peer).await;
    }

    fn on_media(&mut self, out: MediaOut) {
        if !self.live() {
            return;
        }
        match out {
            MediaOut::Failed(MediaFailure { fatal, message }) => {
                eprintln!("vsbl-core: media {}: {message}", if fatal { "failed" } else { "notice" });
                self.emit(SessionEvent::MediaFailed { fatal, message });
                if fatal {
                    self.stop_live();
                }
            }
            MediaOut::Resolution { width, height } => self.engine.set_resolution(width, height),
            MediaOut::Video(u) => {
                if let Some(h) = self.hub.as_mut() {
                    h.push_video(&u);
                }
            }
            MediaOut::AudioPcm(p) => {
                if let Some(h) = self.hub.as_mut() {
                    h.push_audio_pcm(&p);
                }
            }
        }
    }

    async fn on_metrics_tick(&mut self) {
        if !self.live() {
            return;
        }
        let Some(h) = self.hub.as_mut() else { return };
        for (peer_id, metrics) in h.metrics_all().await {
            self.emit(SessionEvent::Metrics { peer_id, metrics });
        }
    }

    // ---- live control ----

    fn request_for(&self, source: SourceSpec, exclude_pid: Option<u32>, quality_id: &str, fps: u32) -> MediaRequest {
        let q = find_quality_preset(quality_id);
        MediaRequest {
            source,
            exclude_pid,
            width: q.width,
            height: q.height,
            fps,
            bitrate_bps: default_bitrate_bps(q.width, q.height, fps),
        }
    }

    async fn go_live(&mut self, opts: ShareOptions) -> Result<(), SessionError> {
        if self.live() {
            return Err(SessionError::AlreadyLive);
        }
        if self.hub.is_none() {
            return Err(SessionError::NotJoined);
        }
        let req = self.request_for(opts.source, opts.exclude_pid, &opts.quality_id, opts.fps);
        let src = self.backend.start(&req, self.media_tx.clone())?;
        self.media = Some(src);
        self.smoother = Some(BitrateSmoother::new(req.bitrate_bps));
        self.request = Some(req);
        self.snap.lock().unwrap().live = true;
        if let Some(s) = self.sig() {
            s.start_sharing();
        }
        self.emit(SessionEvent::LiveChanged(true));
        let ids: Vec<String> = self.snap.lock().unwrap().peers.iter().map(|p| p.id.clone()).collect();
        for id in ids {
            if self.hub.as_ref().is_some_and(|h| !h.has(&id)) {
                self.offer(&id).await;
            }
        }
        Ok(())
    }

    /// Stops the old source before starting the new one (two encoders must not interleave units into the
    /// shared video source); if the new one fails to start, the old request is restored.
    fn switch_source(&mut self, source: SourceSpec, quality_id: &str, fps: u32) -> Result<(), SessionError> {
        if !self.live() {
            return Err(SessionError::NotLive);
        }
        let old_req = self.request.clone().ok_or(SessionError::NotLive)?;
        let req = self.request_for(source, old_req.exclude_pid, quality_id, fps);
        if let Some(mut m) = self.media.take() {
            m.stop();
        }
        // Whatever the old source queued (units, a late failure notice) must not reach the new one.
        while self.media_rx.try_recv().is_ok() {}
        match self.backend.start(&req, self.media_tx.clone()) {
            Ok(src) => {
                self.media = Some(src);
                self.smoother = Some(BitrateSmoother::new(req.bitrate_bps));
                self.request = Some(req);
                Ok(())
            }
            Err(e) => {
                match self.backend.start(&old_req, self.media_tx.clone()) {
                    Ok(src) => self.media = Some(src),
                    Err(e2) => {
                        // Neither the new nor the old source runs: never stay "live" with nothing flowing.
                        self.emit(SessionEvent::MediaFailed {
                            fatal: true,
                            message: format!("falha ao trocar a fonte ({e}) e ao restaurar a anterior ({e2})"),
                        });
                        self.stop_live();
                    }
                }
                Err(e)
            }
        }
    }

    fn stop_live(&mut self) {
        if let Some(mut m) = self.media.take() {
            m.stop();
        }
        self.smoother = None;
        self.request = None;
        let was_live = std::mem::replace(&mut self.snap.lock().unwrap().live, false);
        self.retry.clear();
        if let Some(h) = self.hub.as_mut() {
            h.close_all();
        }
        self.states.clear();
        if let Some(s) = self.sig() {
            s.stop_sharing();
        }
        if was_live {
            self.emit(SessionEvent::LiveChanged(false));
        }
    }
}
