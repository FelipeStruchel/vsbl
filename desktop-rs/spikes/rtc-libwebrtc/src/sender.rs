//! Host role over libwebrtc (LiveKit `libwebrtc` crate): join the room, announce start-sharing,
//! answer `peer-joined` with an H.264-only offer. Video = the already-encoded NVENC/MFT bitstream
//! from vsbl-capture, injected through the pre-encoded pass-through (`NativeVideoSource::new_encoded`
//! + `RtpSender::set_video_encoder_backend(PreEncoded)`); audio = PCM pushed into a native audio
//! source and Opus-encoded by libwebrtc itself (there is no pre-encoded audio injection).
//! Congestion control is libwebrtc's own (GCC); its target reaches the capture side through
//! `take_rate_control_request()` and is applied with `set_bitrate`; PLI/FIR -> `take_keyframe_request()`.
use crate::common::*;
use crate::signal::Signaling;
use anyhow::{anyhow, Result};
use libwebrtc::audio_source::native::NativeAudioSource;
use libwebrtc::audio_source::AudioSourceOptions;
use libwebrtc::audio_track::RtcAudioTrack;
use libwebrtc::media_stream_track::MediaStreamTrack;
use libwebrtc::peer_connection::{BitrateSettings, OfferOptions, PeerConnection, PeerConnectionState};
use libwebrtc::peer_connection_factory::native::PeerConnectionFactoryExt;
use libwebrtc::peer_connection_factory::{PeerConnectionFactory, RtcConfiguration};
use libwebrtc::rtp_parameters::DegradationPreference;
use libwebrtc::rtp_sender::{RtpSender, VideoEncoderBackend};
use libwebrtc::rtp_transceiver::RtpTransceiverDirection;
use libwebrtc::session_description::{SdpType, SessionDescription};
use libwebrtc::stats::RtcStats;
use libwebrtc::video_source::native::NativeVideoSource;
use libwebrtc::video_source::VideoResolution;
use libwebrtc::video_track::RtcVideoTrack;
use libwebrtc::MediaType;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

/// Knobs/counters shared with the capture thread (the encoder lives inside the capture callback).
#[derive(Default)]
pub struct Control {
    pub want_key: AtomicBool,
    /// Number of peers whose connection state is Connected; frames are only injected when > 0.
    pub connected: AtomicU32,
    /// Keyframe requests raised by libwebrtc (PLI/FIR from the browser, new-encoder init).
    pub kf_requests: AtomicU64,
    /// Last rate-control target libwebrtc asked for (bits/s) -- libwebrtc's congestion control output.
    pub rate_req_bps: AtomicU64,
    pub rate_requests: AtomicU64,
    pub frames_written: AtomicU64,
    pub keyframes_written: AtomicU64,
    pub bytes_written: AtomicU64,
    pub audio_frames: AtomicU64,
    pub write_errors: AtomicU64,
    pub rr_lost_max: AtomicI64,
    pub lat_us: Mutex<Vec<u64>>,
}

/// libwebrtc objects shared by all peers.
pub struct Rtc {
    pub factory: PeerConnectionFactory,
    pub vsrc: NativeVideoSource,
    pub vtrack: RtcVideoTrack,
    pub asrc: NativeAudioSource,
    pub atrack: RtcAudioTrack,
}

impl Rtc {
    pub fn new(width: u32, height: u32, playout_ext: bool) -> Rtc {
        // Send-side playout-delay (min=max=0). libwebrtc's public API has no knob for it, and upstream's
        // `with_zero_playout_delay()` only sets the receive-side WebRTC-ForcePlayoutDelay trial. Our vendored
        // webrtc-sys patch makes that same view also answer WebRTC-ForceSendPlayoutDelay=0/0, so
        // RTPSenderVideo stamps the extension (when negotiated) on every video frame.
        let factory = if playout_ext { PeerConnectionFactory::with_zero_playout_delay() } else { PeerConnectionFactory::default() };
        let vsrc = NativeVideoSource::new_encoded(VideoResolution { width, height });
        let vtrack = factory.create_video_track("vsbl-video", vsrc.clone());
        // 48 kHz stereo, no processing (system audio, not a microphone), 1 s queue.
        let asrc = NativeAudioSource::new(AudioSourceOptions { echo_cancellation: false, noise_suppression: false, auto_gain_control: false }, 48000, 2, 1000);
        let atrack = factory.create_audio_track("vsbl-audio", asrc.clone());
        Rtc { factory, vsrc, vtrack, asrc, atrack }
    }
}

pub struct SenderCfg {
    pub signal: String,
    pub room: String,
    pub username: String,
    pub drop_turn: bool,
    pub initial_bps: u32,
    pub min_bps: u32,
    pub max_bps: u32,
    pub seconds: u64,
    pub initial_keyframe: bool,
    pub cpu_time: fn() -> u64,
}

struct Peer {
    pc: PeerConnection,
    vsender: RtpSender,
    connected: Arc<AtomicBool>,
    remote_set: AtomicBool,
    pending: Mutex<Vec<(String, i32, String)>>,
}

type Peers = Arc<tokio::sync::RwLock<HashMap<String, Arc<Peer>>>>;

fn pct(sorted: &[u64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let i = ((sorted.len() as f64 * p).ceil() as usize).clamp(1, sorted.len()) - 1;
    sorted[i] as f64 / 1000.0
}

async fn add_peer(
    cfg: &SenderCfg,
    rtc: &Rtc,
    ice: &[libwebrtc::peer_connection_factory::IceServer],
    peer_id: &str,
    ctl: &Arc<Control>,
    out: &mpsc::UnboundedSender<(String, Value)>,
    first_connected: &mpsc::UnboundedSender<()>,
) -> Result<(Arc<Peer>, Value)> {
    let mut rc = RtcConfiguration::default();
    rc.ice_servers = ice.to_vec();
    let pc = rtc.factory.create_peer_connection(rc).map_err(|e| anyhow!("create_peer_connection: {e:?}"))?;

    let connected = Arc::new(AtomicBool::new(false));
    {
        let (o, p) = (out.clone(), peer_id.to_owned());
        pc.on_ice_candidate(Some(Box::new(move |c| {
            let _ = o.send((p.clone(), candidate_json(&c)));
        })));
    }
    {
        let (c, ctl, p, fc, ik) = (connected.clone(), ctl.clone(), peer_id.to_owned(), first_connected.clone(), cfg.initial_keyframe);
        pc.on_connection_state_change(Some(Box::new(move |s| {
            println!("peer {p}: connection state {s:?}");
            match s {
                PeerConnectionState::Connected => {
                    if !c.swap(true, Ordering::SeqCst) {
                        ctl.connected.fetch_add(1, Ordering::SeqCst);
                    }
                    if ik {
                        ctl.want_key.store(true, Ordering::SeqCst);
                    }
                    let _ = fc.send(());
                }
                PeerConnectionState::Disconnected | PeerConnectionState::Failed | PeerConnectionState::Closed => {
                    if c.swap(false, Ordering::SeqCst) {
                        ctl.connected.fetch_sub(1, Ordering::SeqCst);
                    }
                }
                _ => {}
            }
        })));
    }

    let vsender = pc.add_track(MediaStreamTrack::Video(rtc.vtrack.clone()), &["vsbl-stream"]).map_err(|e| anyhow!("add video track: {e:?}"))?;
    vsender.set_video_encoder_backend(VideoEncoderBackend::PreEncoded);
    pc.add_track(MediaStreamTrack::Audio(rtc.atrack.clone()), &["vsbl-stream"]).map_err(|e| anyhow!("add audio track: {e:?}"))?;

    // H.264 only (the stream is H.264 bytes; the pass-through matches by codec name), Opus only for audio.
    let vcaps = rtc.factory.get_rtp_sender_capabilities(MediaType::Video);
    let h264: Vec<_> = vcaps.codecs.iter().filter(|c| c.mime_type.eq_ignore_ascii_case("video/H264")).cloned().collect();
    for t in pc.transceivers() {
        if t.direction() == RtpTransceiverDirection::SendRecv || t.direction() == RtpTransceiverDirection::SendOnly {
            if let Some(MediaStreamTrack::Video(_)) = t.sender().track() {
                if !h264.is_empty() {
                    t.set_codec_preferences(h264.clone()).map_err(|e| anyhow!("codec prefs: {e:?}"))?;
                }
            }
        }
    }
    let _ = pc.set_bitrate(BitrateSettings {
        min_bitrate_bps: Some(cfg.min_bps as u64),
        start_bitrate_bps: Some(cfg.initial_bps as u64),
        max_bitrate_bps: Some(cfg.max_bps as u64),
    });

    let offer = pc.create_offer(OfferOptions::default()).await.map_err(|e| anyhow!("create_offer: {e:?}"))?;
    pc.set_local_description(offer.clone()).await.map_err(|e| anyhow!("set_local_description: {e:?}"))?;
    let sdp = offer.to_string();
    let peer = Arc::new(Peer { pc, vsender, connected, remote_set: AtomicBool::new(false), pending: Mutex::new(vec![]) });
    Ok((peer, json!({ "sdp": { "type": "offer", "sdp": sdp } })))
}

async fn apply_answer(peer: &Arc<Peer>, cfg: &SenderCfg, sdp: &str) -> Result<()> {
    let answer = SessionDescription::parse(sdp, SdpType::Answer).map_err(|e| anyhow!("parse answer: {e}"))?;
    peer.pc.set_remote_description(answer).await.map_err(|e| anyhow!("set_remote_description: {e:?}"))?;
    peer.remote_set.store(true, Ordering::SeqCst);
    // What was negotiated (harness greps lines starting with "negotiated").
    let lines: Vec<&str> = sdp.lines().map(|l| l.trim_end()).collect();
    if let Some(m) = lines.iter().position(|l| l.starts_with("m=video")) {
        let pt = lines[m].split_whitespace().nth(3).unwrap_or("");
        let rtpmap = lines.iter().find(|l| l.starts_with(&format!("a=rtpmap:{pt} "))).copied().unwrap_or("");
        let fmtp = lines.iter().find(|l| l.starts_with(&format!("a=fmtp:{pt} "))).copied().unwrap_or("");
        println!("negotiated video: {} | {}", rtpmap.trim(), fmtp.trim());
    }
    if let Some(m) = lines.iter().position(|l| l.starts_with("m=audio")) {
        let pt = lines[m].split_whitespace().nth(3).unwrap_or("");
        let rtpmap = lines.iter().find(|l| l.starts_with(&format!("a=rtpmap:{pt} "))).copied().unwrap_or("");
        println!("negotiated audio: {}", rtpmap.trim());
    }
    println!("negotiated playout-delay ext: {}", lines.iter().any(|l| l.starts_with("a=extmap") && l.contains("playout-delay")));
    // Cap the sender's encoding bitrate (default for 1080p would be far below our targets); keep frames
    // (the pass-through cannot scale and deltas dropped before it force a keyframe).
    let mut p = peer.vsender.parameters();
    if let Some(e) = p.encodings.first_mut() {
        e.max_bitrate = Some(cfg.max_bps as u64);
    }
    p.set_degradation_preference(DegradationPreference::MaintainFramerateAndResolution);
    if let Err(e) = peer.vsender.set_parameters(p) {
        println!("warn: set_parameters: {e:?}");
    }
    let pending: Vec<_> = std::mem::take(&mut *peer.pending.lock().unwrap());
    for (mid, idx, c) in pending {
        if let Ok(c) = libwebrtc::ice_candidate::IceCandidate::parse(&mid, idx, &c) {
            let _ = peer.pc.add_ice_candidate(c).await;
        }
    }
    Ok(())
}

async fn video_stats(peers: &Peers, ctl: &Arc<Control>) -> Option<String> {
    let list: Vec<Arc<Peer>> = peers.read().await.values().cloned().collect();
    for p in list {
        if !p.connected.load(Ordering::SeqCst) {
            continue;
        }
        let Ok(stats) = p.pc.get_stats().await else { continue };
        let mut s = String::new();
        for st in stats {
            match st {
                RtcStats::RemoteInboundRtp(r) if r.received.packets_lost != 0 || r.stream.kind == "video" => {
                    if r.stream.kind == "video" {
                        ctl.rr_lost_max.fetch_max(r.received.packets_lost, Ordering::Relaxed);
                    }
                }
                RtcStats::OutboundRtp(o) if o.stream.kind == "video" => {
                    s = format!(
                        "libwebrtc outbound video: encoderImpl='{}' frames_encoded={} key_frames={} {}x{} fps={:.1} target_bitrate={:.0} nack={} pli={} fir={} retransmitted_pkts={} quality_limit={:?}",
                        o.outbound.encoder_implementation, o.outbound.frames_encoded, o.outbound.key_frames_encoded, o.outbound.frame_width, o.outbound.frame_height,
                        o.outbound.frames_per_second, o.outbound.target_bitrate, o.outbound.nack_count, o.outbound.pli_count, o.outbound.fir_count,
                        o.outbound.retransmitted_packets_sent, o.outbound.quality_limitation_reason
                    );
                }
                _ => {}
            }
        }
        if !s.is_empty() {
            return Some(s);
        }
    }
    None
}

pub async fn run(cfg: SenderCfg, rtc: Arc<Rtc>, ctl: Arc<Control>) -> Result<()> {
    let (sig, mut events) = Signaling::connect(&cfg.signal).await?;
    println!("signaling: socket connected to {}", cfg.signal);
    sig.join_room(&cfg.room, &format!("spike-{}", rand::random::<u32>()), &cfg.username).await?;

    let peers: Peers = Default::default();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<(String, Value)>();
    let (fc_tx, mut fc_rx) = mpsc::unbounded_channel::<()>();
    let mut ice = vec![];
    let mut tick = tokio::time::interval(Duration::from_secs(1));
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
                    for p in v["peers"].as_array().cloned().unwrap_or_default() {
                        if let Some(id) = p["id"].as_str() { offer_to(&cfg, &rtc, &ice, id, &ctl, &out_tx, &fc_tx, &peers, &sig).await?; }
                    }
                }
                "peer-joined" => {
                    if let Some(id) = v["id"].as_str() { offer_to(&cfg, &rtc, &ice, id, &ctl, &out_tx, &fc_tx, &peers, &sig).await?; }
                }
                "peer-left" => {
                    if let Some(id) = v["id"].as_str() {
                        if let Some(p) = peers.write().await.remove(id) { if p.connected.swap(false, Ordering::SeqCst) { ctl.connected.fetch_sub(1, Ordering::SeqCst); } p.pc.close(); }
                        println!("peer {id} left");
                    }
                }
                "signal" => {
                    let from = v["from"].as_str().unwrap_or("").to_owned();
                    let data = &v["data"];
                    let peer = peers.read().await.get(&from).cloned();
                    let Some(peer) = peer else { continue };
                    if data["sdp"]["type"] == "answer" {
                        apply_answer(&peer, &cfg, data["sdp"]["sdp"].as_str().unwrap_or("")).await?;
                    } else if let Some(c) = parse_candidate(&data["candidate"]) {
                        if peer.remote_set.load(Ordering::SeqCst) { let _ = peer.pc.add_ice_candidate(c).await; }
                        else { peer.pending.lock().unwrap().push((c.sdp_mid(), c.sdp_mline_index(), c.candidate())); }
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
                if t_s % 10 == 5 {
                    if let Some(s) = video_stats(&peers, &ctl).await { println!("{s}"); }
                }
                let (f, b, a) = (ctl.frames_written.load(Ordering::Relaxed), ctl.bytes_written.load(Ordering::Relaxed), ctl.audio_frames.load(Ordering::Relaxed));
                let mut l = std::mem::take(&mut *ctl.lat_us.lock().unwrap());
                l.sort_unstable();
                if started.is_some() || f > 0 {
                    println!("{t_s},{:.1},{:.0},{:.1},{:.0},{},{},{},{},{:.2},{:.2},{:.2},{},{:.1}",
                        (f - last_frames) as f64 / dt, (b - last_bytes) as f64 * 8.0 / dt / 1000.0, (a - last_audio) as f64 / dt,
                        ctl.rate_req_bps.load(Ordering::Relaxed) as f64 / 1000.0, crate::CUR_BPS.load(Ordering::Relaxed) / 1000,
                        ctl.kf_requests.load(Ordering::Relaxed), ctl.keyframes_written.load(Ordering::Relaxed), ctl.rr_lost_max.load(Ordering::Relaxed),
                        pct(&l, 0.5), pct(&l, 0.95), pct(&l, 0.99), ctl.write_errors.load(Ordering::Relaxed), cpu_core);
                }
                last_frames = f; last_bytes = b; last_audio = a;
                if cfg.seconds > 0 { if let Some(s) = started { if s.elapsed().as_secs() >= cfg.seconds { println!("done: {} s since first peer connected", cfg.seconds); break; } } }
            }
        }
    }
    for p in peers.write().await.drain().map(|(_, p)| p) {
        p.pc.close();
    }
    sig.disconnect().await;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn offer_to(
    cfg: &SenderCfg,
    rtc: &Rtc,
    ice: &[libwebrtc::peer_connection_factory::IceServer],
    id: &str,
    ctl: &Arc<Control>,
    out: &mpsc::UnboundedSender<(String, Value)>,
    fc: &mpsc::UnboundedSender<()>,
    peers: &Peers,
    sig: &Signaling,
) -> Result<()> {
    println!("peer-joined {id}: building H.264-only offer");
    let (peer, offer) = add_peer(cfg, rtc, ice, id, ctl, out, fc).await?;
    if let Some(sdp) = offer["sdp"]["sdp"].as_str() {
        let v: Vec<&str> = sdp.lines().filter(|l| l.starts_with("m=") || l.starts_with("a=rtpmap") || l.starts_with("a=fmtp") || (l.starts_with("a=extmap") && l.contains("playout"))).collect();
        println!("offer: {}", v.join(" | "));
    }
    peers.write().await.insert(id.to_owned(), peer);
    sig.signal(id, offer).await?;
    Ok(())
}
