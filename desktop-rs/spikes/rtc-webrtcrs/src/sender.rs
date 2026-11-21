//! Host role: join the room, announce start-sharing, answer `peer-joined` with an H.264-first offer
//! (video from the native capture + hardware encoder through `TrackLocalStaticSample`, Opus audio),
//! and steer the encoder bitrate from the transport-wide-CC bandwidth estimate (+ log RR / PLI).
use crate::common::*;
use crate::signal::Signaling;
use anyhow::{anyhow, Result};
use bytes::Bytes;
use rtc::interceptor::{Gcc, Registry};
use rtc::media::Sample;
use rtc::media_stream::MediaStreamTrack;
use rtc::peer_connection::configuration::interceptor_registry::{
    configure_congestion_control, register_default_interceptors, CongestionFeedback,
};
use rtc::peer_connection::configuration::media_engine::MediaEngine;
use rtc::peer_connection::configuration::RTCConfigurationBuilder;
use rtc::peer_connection::sdp::RTCSessionDescription;
use rtc::peer_connection::transport::{RTCIceCandidateInit, RTCIceServer};
use rtc::rtp_transceiver::rtp_sender::{RTCRtpCodingParameters, RTCRtpEncodingParameters, RtpCodecKind};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use webrtc::media_stream::track_local::static_sample::TrackLocalStaticSample;
use webrtc::media_stream::track_local::{TrackLocal, TrackLocalEvent};
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCPeerConnectionIceEvent,
    RTCPeerConnectionState,
};

/// Encoded media coming from the capture side.
pub enum Media {
    Video { data: Bytes, pts_us: u64, key: bool, seq: u64, emit_us: u64 },
    Audio(Bytes),
}

/// Knobs shared with the capture thread (the encoder lives inside the capture callback, which
/// polls these before each frame).
#[derive(Default)]
pub struct Control {
    pub want_key: AtomicBool,
    /// 0 = no change requested.
    pub target_bps: AtomicU32,
    pub pli: AtomicU64,
    pub rr_lost_max: AtomicU32,
    pub frames_written: AtomicU64,
    pub keyframes_written: AtomicU64,
    pub bytes_written: AtomicU64,
    pub audio_written: AtomicU64,
    pub write_errors: AtomicU64,
    pub lat_us: Mutex<Vec<u64>>,
}

pub struct SenderCfg {
    pub signal: String,
    pub room: String,
    pub username: String,
    pub drop_turn: bool,
    pub profile_level_id: String,
    pub initial_bps: u32,
    pub min_bps: u32,
    pub max_bps: u32,
    pub fps: u32,
    pub seconds: u64,
    /// false = test hook: do not force a keyframe when a peer connects, so the browser has to ask (PLI).
    pub initial_keyframe: bool,
    pub cpu_time: fn() -> u64,
    /// Experiment (Task 9c): how RTP video timestamps advance. Capture = capture-time deltas (9a behaviour).
    pub rtp_ts: RtpTs,
    /// Experiment (Task 9c): negotiate + send the playout-delay RTP header extension with min=max=0.
    pub playout_ext: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum RtpTs {
    /// Deltas of the WGC capture timestamps (re-submitted frames fall back to one period).
    Capture,
    /// Always exactly one frame period.
    Fixed,
    /// Deltas of the time the pacer handed the frame to the encoder.
    Emit,
}

struct Peer {
    pc: Arc<dyn PeerConnection>,
    vtrack: Arc<TrackLocalStaticSample>,
    atrack: Arc<TrackLocalStaticSample>,
    vssrc: u32,
    assrc: u32,
    vpt: AtomicU32,
    apt: AtomicU32,
    connected: Arc<AtomicBool>,
    need_key: Arc<AtomicBool>,
    est: Arc<AtomicU64>,
    last_pts: AtomicU64,
    pending: Mutex<Vec<RTCIceCandidateInit>>,
    remote_set: AtomicBool,
    closed: Arc<AtomicBool>,
}

struct Handler {
    peer: String,
    out: mpsc::UnboundedSender<(String, Value)>,
    connected: Arc<AtomicBool>,
    need_key: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
    ctl: Arc<Control>,
    first_connected: mpsc::UnboundedSender<()>,
    initial_keyframe: bool,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Handler {
    async fn on_ice_candidate(&self, ev: RTCPeerConnectionIceEvent) {
        if let Ok(init) = ev.candidate.to_json() {
            let _ = self.out.send((self.peer.clone(), json!({ "candidate": init })));
        }
    }
    async fn on_connection_state_change(&self, s: RTCPeerConnectionState) {
        println!("peer {}: connection state {s}", self.peer);
        match s {
            RTCPeerConnectionState::Connected => {
                if self.initial_keyframe {
                    self.need_key.store(true, Ordering::SeqCst);
                    self.ctl.want_key.store(true, Ordering::SeqCst);
                }
                self.connected.store(true, Ordering::SeqCst);
                let _ = self.first_connected.send(());
            }
            RTCPeerConnectionState::Disconnected | RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed => {
                self.connected.store(false, Ordering::SeqCst);
                if s != RTCPeerConnectionState::Disconnected {
                    self.closed.store(true, Ordering::SeqCst);
                }
            }
            _ => {}
        }
    }
}

type Peers = Arc<tokio::sync::RwLock<HashMap<String, Arc<Peer>>>>;

fn track(kind: RtpCodecKind, id: &str, ssrc: u32, codec: &rtc::rtp_transceiver::rtp_sender::RTCRtpCodec) -> Result<Arc<TrackLocalStaticSample>> {
    Ok(Arc::new(TrackLocalStaticSample::new(
        Instant::now(),
        MediaStreamTrack::new(
            "vsbl-stream".to_owned(),
            id.to_owned(),
            id.to_owned(),
            kind,
            vec![RTCRtpEncodingParameters {
                rtp_coding_parameters: RTCRtpCodingParameters { ssrc: Some(ssrc), ..Default::default() },
                codec: codec.clone(),
                ..Default::default()
            }],
        ),
    )?))
}

#[allow(clippy::too_many_arguments)]
async fn add_peer(
    cfg: &SenderCfg,
    ice: &[RTCIceServer],
    peer_id: &str,
    ctl: &Arc<Control>,
    out: &mpsc::UnboundedSender<(String, Value)>,
    first_connected: &mpsc::UnboundedSender<()>,
) -> Result<(Arc<Peer>, Value)> {
    let vcodec = h264_codec(&cfg.profile_level_id, H264_PT_BASE);
    let acodec = opus_codec();
    let mut me = MediaEngine::default();
    me.register_codec(vcodec.clone(), RtpCodecKind::Video)?;
    me.register_codec(acodec.clone(), RtpCodecKind::Audio)?;
    if cfg.playout_ext {
        me.register_header_extension(
            rtc::rtp_transceiver::rtp_sender::RTCRtpHeaderExtensionCapability { uri: PLAYOUT_DELAY_URI.to_owned() },
            RtpCodecKind::Video,
            None,
        )?;
    }
    let (est, est_handle) = ReportingEstimator::new(Gcc::new(cfg.initial_bps as f64, cfg.min_bps as f64, cfg.max_bps as f64));
    let registry = configure_congestion_control(Registry::new(), est, CongestionFeedback::Twcc, &mut me)?;
    let registry = register_default_interceptors(registry, &mut me)?;
    let registry = registry.with(forwarder_slot(), RtcpForwarder::default());

    let connected = Arc::new(AtomicBool::new(false));
    let need_key = Arc::new(AtomicBool::new(cfg.initial_keyframe));
    let closed = Arc::new(AtomicBool::new(false));
    let handler = Handler {
        peer: peer_id.to_owned(),
        out: out.clone(),
        connected: connected.clone(),
        need_key: need_key.clone(),
        closed: closed.clone(),
        ctl: ctl.clone(),
        first_connected: first_connected.clone(),
        initial_keyframe: cfg.initial_keyframe,
    };
    let pc = PeerConnectionBuilder::new()
        .with_configuration(RTCConfigurationBuilder::new().with_ice_servers(ice.to_vec()).build())
        .with_media_engine(me)
        .with_interceptor_registry(registry)
        .with_handler(Arc::new(handler))
        .with_runtime(webrtc::runtime::default_runtime().ok_or_else(|| anyhow!("no runtime"))?)
        .with_udp_addrs(vec!["0.0.0.0:0".to_string()])
        .build()
        .await?;
    let pc: Arc<dyn PeerConnection> = Arc::new(pc);

    let vssrc = rand::random::<u32>();
    let assrc = rand::random::<u32>();
    let vtrack = track(RtpCodecKind::Video, "vsbl-video", vssrc, &vcodec.rtp_codec)?;
    let atrack = track(RtpCodecKind::Audio, "vsbl-audio", assrc, &acodec.rtp_codec)?;
    pc.add_track(vtrack.clone() as Arc<dyn TrackLocal>).await?;
    pc.add_track(atrack.clone() as Arc<dyn TrackLocal>).await?;

    let offer = pc.create_offer(None).await?;
    pc.set_local_description(offer).await?;
    let local = pc.local_description().await.ok_or_else(|| anyhow!("no local description"))?;
    let sdp = serde_json::to_value(&local)?;
    let peer = Arc::new(Peer {
        pc,
        vtrack,
        atrack,
        vssrc,
        assrc,
        vpt: AtomicU32::new(0),
        apt: AtomicU32::new(0),
        connected,
        need_key,
        est: est_handle,
        last_pts: AtomicU64::new(0),
        pending: Mutex::new(vec![]),
        remote_set: AtomicBool::new(false),
        closed,
    });
    Ok((peer, json!({ "sdp": sdp })))
}

async fn apply_answer(peer: &Arc<Peer>, sdp: Value, ctl: &Arc<Control>) -> Result<()> {
    let answer: RTCSessionDescription = serde_json::from_value(sdp)?;
    peer.pc.set_remote_description(answer).await?;
    peer.remote_set.store(true, Ordering::SeqCst);
    // Negotiated payload types (write_sample stamps them on every packet).
    for s in peer.pc.get_senders().await {
        let params = s.get_parameters().await?;
        if let Some(c) = params.rtp_parameters.codecs.first() {
            let mime = c.rtp_codec.mime_type.to_lowercase();
            if mime.contains("h264") {
                peer.vpt.store(c.payload_type as u32, Ordering::SeqCst);
                println!("negotiated video: {} pt={} fmtp={}", c.rtp_codec.mime_type, c.payload_type, c.rtp_codec.sdp_fmtp_line);
            } else if mime.contains("opus") {
                peer.apt.store(c.payload_type as u32, Ordering::SeqCst);
                println!("negotiated audio: {} pt={}", c.rtp_codec.mime_type, c.payload_type);
            }
        }
    }
    let pending: Vec<_> = std::mem::take(&mut *peer.pending.lock().unwrap());
    for c in pending {
        let _ = peer.pc.add_ice_candidate(c).await;
    }
    // RTCP feedback from the browser: PLI/FIR -> keyframe, RR -> loss.
    let (p, c) = (peer.clone(), ctl.clone());
    tokio::spawn(async move {
        loop {
            while let Some(ev) = p.vtrack.poll().await {
                let TrackLocalEvent::OnRtcpPacket(pk) = ev else { continue };
                let (key, lost) = classify(&pk);
                if key > 0 {
                    c.pli.fetch_add(key as u64, Ordering::Relaxed);
                    p.need_key.store(true, Ordering::SeqCst);
                    c.want_key.store(true, Ordering::SeqCst);
                }
                if let Some(l) = lost {
                    c.rr_lost_max.fetch_max(l as u32, Ordering::Relaxed);
                }
            }
            if p.closed.load(Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    });
    Ok(())
}

const PLAYOUT_DELAY_URI: &str = "http://www.webrtc.org/experiments/rtp-hdrext/playout-delay";

async fn dispatch(mut rx: mpsc::UnboundedReceiver<Media>, peers: Peers, ctl: Arc<Control>, fps: u32, rtp_ts: RtpTs, playout_ext: bool) {
    let period_us = 1_000_000 / fps.max(1) as u64;
    while let Some(m) = rx.recv().await {
        let list: Vec<Arc<Peer>> = peers.read().await.values().cloned().collect();
        match m {
            Media::Video { data, pts_us, key, seq, emit_us } => {
                let mut counted = false;
                for p in &list {
                    let pt = p.vpt.load(Ordering::SeqCst);
                    if !p.connected.load(Ordering::SeqCst) || pt == 0 {
                        continue;
                    }
                    if p.need_key.load(Ordering::SeqCst) {
                        if !key {
                            continue;
                        }
                        p.need_key.store(false, Ordering::SeqCst);
                    }
                    let basis = if rtp_ts == RtpTs::Emit { emit_us } else { pts_us };
                    let last = p.last_pts.swap(basis, Ordering::SeqCst);
                    let dur_us = if rtp_ts == RtpTs::Fixed || last == 0 || basis <= last { period_us } else { (basis - last).min(500_000) };
                    let sample = Sample { data: data.clone(), duration: Duration::from_micros(dur_us), ..Sample::new(Instant::now()) };
                    let w0 = vsbl_now_us();
                    let mut w = p.vtrack.sample_writer(p.vssrc, pt as u8);
                    if playout_ext {
                        w = w.with_extension(rtc::rtp::extension::HeaderExtension::PlayoutDelay(
                            rtc::rtp::extension::playout_delay_extension::PlayoutDelayExtension { min_delay: 0, max_delay: 0 },
                        ));
                    }
                    let wr = w.write_sample(&sample).await;
                    if !counted && crate::trace::on() {
                        crate::trace::push(format!("TRW,{seq},{w0},{},{},{}", vsbl_now_us(), data.len(), key as u8));
                    }
                    match wr {
                        Ok(()) => {
                            if !counted {
                                counted = true;
                                ctl.frames_written.fetch_add(1, Ordering::Relaxed);
                                ctl.bytes_written.fetch_add(data.len() as u64, Ordering::Relaxed);
                                if key {
                                    ctl.keyframes_written.fetch_add(1, Ordering::Relaxed);
                                }
                                ctl.lat_us.lock().unwrap().push(vsbl_now_us().saturating_sub(pts_us));
                            }
                        }
                        Err(_) => {
                            ctl.write_errors.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                }
            }
            Media::Audio(data) => {
                for p in &list {
                    let pt = p.apt.load(Ordering::SeqCst);
                    if !p.connected.load(Ordering::SeqCst) || pt == 0 {
                        continue;
                    }
                    let sample = Sample { data: data.clone(), duration: Duration::from_millis(20), ..Sample::new(Instant::now()) };
                    if p.atrack.sample_writer(p.assrc, pt as u8).write_sample(&sample).await.is_ok() {
                        ctl.audio_written.fetch_add(1, Ordering::Relaxed);
                    } else {
                        ctl.write_errors.fetch_add(1, Ordering::Relaxed);
                    }
                }
            }
        }
    }
}

/// QPC-based "now" injected by main (capture timestamps live on that timebase).
pub fn vsbl_now_us() -> u64 {
    crate::NOW_US.get().map(|f| f()).unwrap_or(0)
}

fn pct(sorted: &[u64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let i = ((sorted.len() as f64 * p).ceil() as usize).clamp(1, sorted.len()) - 1;
    sorted[i] as f64 / 1000.0
}

pub async fn run(cfg: SenderCfg, ctl: Arc<Control>, media_rx: mpsc::UnboundedReceiver<Media>) -> Result<()> {
    let (sig, mut events) = Signaling::connect(&cfg.signal).await?;
    println!("signaling: socket connected to {}", cfg.signal);
    sig.join_room(&cfg.room, &format!("spike-{}", rand::random::<u32>()), &cfg.username).await?;

    let peers: Peers = Default::default();
    tokio::spawn(dispatch(media_rx, peers.clone(), ctl.clone(), cfg.fps, cfg.rtp_ts, cfg.playout_ext));

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<(String, Value)>();
    let (fc_tx, mut fc_rx) = mpsc::unbounded_channel::<()>();
    let mut ice: Vec<RTCIceServer> = vec![];
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    let mut cur_bps = cfg.initial_bps;
    let mut started: Option<Instant> = None;
    let (mut last_frames, mut last_bytes, mut last_audio) = (0u64, 0u64, 0u64);
    let (mut last_cpu, mut last_t) = ((cfg.cpu_time)(), Instant::now());
    let mut t_s = 0u64;
    println!("t_s,frames_s,kbps_out,audio_pkts_s,est_kbps,enc_target_kbps,pli_total,keyframes,rr_lost_max_of256,write_lat_p50_ms,p95,p99,write_errors,cpu_pct_core");

    loop {
        tokio::select! {
            Some((name, v)) = events.recv() => match name.as_str() {
                "room-joined" => {
                    ice = ice_servers(&v["iceServers"], cfg.drop_turn);
                    println!("room-joined: self={} owner={} peers={} ice_servers={}", v["selfId"], v["isOwner"], v["peers"].as_array().map_or(0, |a| a.len()), ice.len());
                    sig.start_sharing().await?;
                    println!("READY");
                    // Peers already in the room when we joined: offer to them too.
                    for p in v["peers"].as_array().cloned().unwrap_or_default() {
                        if let Some(id) = p["id"].as_str() { offer_to(&cfg, &ice, id, &ctl, &out_tx, &fc_tx, &peers, &sig).await?; }
                    }
                }
                "peer-joined" => {
                    if let Some(id) = v["id"].as_str() { offer_to(&cfg, &ice, id, &ctl, &out_tx, &fc_tx, &peers, &sig).await?; }
                }
                "peer-left" => {
                    if let Some(id) = v["id"].as_str() {
                        if let Some(p) = peers.write().await.remove(id) { p.closed.store(true, Ordering::SeqCst); let _ = p.pc.close().await; }
                        println!("peer {id} left");
                    }
                }
                "signal" => {
                    let from = v["from"].as_str().unwrap_or("").to_owned();
                    let data = &v["data"];
                    let peer = peers.read().await.get(&from).cloned();
                    let Some(peer) = peer else { continue };
                    if data["sdp"]["type"] == "answer" {
                        apply_answer(&peer, data["sdp"].clone(), &ctl).await?;
                    } else if let Ok(c) = serde_json::from_value::<RTCIceCandidateInit>(data["candidate"].clone()) {
                        if c.candidate.is_empty() { continue; }
                        if peer.remote_set.load(Ordering::SeqCst) { let _ = peer.pc.add_ice_candidate(c).await; }
                        else { peer.pending.lock().unwrap().push(c); }
                    }
                }
                "error-msg" => return Err(anyhow!("signaling error: {v}")),
                _ => {}
            },
            Some((peer, data)) = out_rx.recv() => { sig.signal(&peer, data).await?; }
            Some(()) = fc_rx.recv() => { started.get_or_insert_with(Instant::now); }
            _ = tick.tick() => {
                t_s += 1;
                crate::trace::flush();
                let now = Instant::now();
                let dt = now.duration_since(last_t).as_secs_f64();
                let cpu = (cfg.cpu_time)();
                let cpu_core = (cpu.saturating_sub(last_cpu)) as f64 / 1e7 / dt * 100.0;
                last_cpu = cpu; last_t = now;
                // Bitrate loop: lowest estimate over connected peers drives the (single) encoder.
                let mut est_bps: Option<f64> = None;
                for p in peers.read().await.values() {
                    if p.connected.load(Ordering::SeqCst) {
                        let e = f64::from_bits(p.est.load(Ordering::Relaxed));
                        est_bps = Some(est_bps.map_or(e, |x: f64| x.min(e)));
                    }
                }
                if let Some(e) = est_bps {
                    let target = (e as u32).clamp(cfg.min_bps, cfg.max_bps);
                    if (target as f64 - cur_bps as f64).abs() / cur_bps as f64 > 0.10 {
                        println!("bitrate: encoder {} -> {} kbps (GCC estimate {:.0} kbps)", cur_bps / 1000, target / 1000, e / 1000.0);
                        cur_bps = target;
                        ctl.target_bps.store(target, Ordering::SeqCst);
                    }
                }
                let (f, b, a) = (ctl.frames_written.load(Ordering::Relaxed), ctl.bytes_written.load(Ordering::Relaxed), ctl.audio_written.load(Ordering::Relaxed));
                let mut l = std::mem::take(&mut *ctl.lat_us.lock().unwrap());
                l.sort_unstable();
                if started.is_some() || f > 0 {
                    println!("{t_s},{:.1},{:.0},{:.1},{:.0},{},{},{},{},{:.2},{:.2},{:.2},{},{:.1}",
                        (f - last_frames) as f64 / dt, (b - last_bytes) as f64 * 8.0 / dt / 1000.0, (a - last_audio) as f64 / dt,
                        est_bps.unwrap_or(0.0) / 1000.0, cur_bps / 1000,
                        ctl.pli.load(Ordering::Relaxed), ctl.keyframes_written.load(Ordering::Relaxed), ctl.rr_lost_max.load(Ordering::Relaxed),
                        pct(&l, 0.5), pct(&l, 0.95), pct(&l, 0.99), ctl.write_errors.load(Ordering::Relaxed), cpu_core);
                }
                last_frames = f; last_bytes = b; last_audio = a;
                if cfg.seconds > 0 { if let Some(s) = started { if s.elapsed().as_secs() >= cfg.seconds { println!("done: {} s since first peer connected", cfg.seconds); break; } } }
            }
        }
    }
    for p in peers.write().await.drain().map(|(_, p)| p) {
        p.closed.store(true, Ordering::SeqCst);
        let _ = p.pc.close().await;
    }
    sig.disconnect().await;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn offer_to(
    cfg: &SenderCfg,
    ice: &[RTCIceServer],
    id: &str,
    ctl: &Arc<Control>,
    out: &mpsc::UnboundedSender<(String, Value)>,
    fc: &mpsc::UnboundedSender<()>,
    peers: &Peers,
    sig: &Signaling,
) -> Result<()> {
    println!("peer-joined {id}: building H.264-first offer");
    let (peer, offer) = add_peer(cfg, ice, id, ctl, out, fc).await?;
    if let Some(sdp) = offer["sdp"]["sdp"].as_str() {
        let v: Vec<&str> = sdp.lines().filter(|l| l.starts_with("m=") || l.starts_with("a=rtpmap") || l.starts_with("a=fmtp")).collect();
        println!("offer: {}", v.join(" | "));
    }
    peers.write().await.insert(id.to_owned(), peer);
    sig.signal(id, offer).await?;
    Ok(())
}
