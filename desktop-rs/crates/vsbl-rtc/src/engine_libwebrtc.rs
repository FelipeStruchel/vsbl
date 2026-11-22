//! Real engine: Google libwebrtc through LiveKit's `libwebrtc` crate 0.4.2 (Task 10 decision), logic ported
//! from `spikes/rtc-libwebrtc` (Task 9b).
//!
//! * Video: the hardware-encoded Annex B stream from vsbl-capture is injected through the pre-encoded
//!   pass-through (`NativeVideoSource::new_encoded` + `VideoEncoderBackend::PreEncoded`). One shared source
//!   feeds every peer, so media is pushed once at engine level (`PeerEngine::push_video`).
//! * Audio: libwebrtc has NO pre-encoded audio injection; it takes PCM and Opus-encodes itself. Hence
//!   `push_audio_pcm` (48 kHz interleaved stereo i16) and `PeerConnection::push_audio(&[u8])` (Opus) is
//!   ignored by this engine.
//! * Congestion control is libwebrtc's own (GCC). Its target and the PLI/FIR keyframe requests are polled
//!   from the source on a small thread and surfaced as `PeerEvent::BitrateTarget` / `KeyframeRequested`
//!   (the caller drives the encoder). They are source-level, so they go to one live connection only.
//! * Send-side playout-delay 0/0 (the 85 -> 48 ms latency fix of Task 9c/9b) comes from the vendored
//!   `webrtc-sys` patch (desktop-rs/vendor/webrtc-sys) via `PeerConnectionFactory::with_zero_playout_delay()`.
use crate::engine::{
    ConnState, ConnectionMetrics, EventTx, PeerConnection, PeerEngine, PeerEvent, QualityLimitation, RtcError, SdpKind,
};
use async_trait::async_trait;
use libwebrtc::audio_frame::AudioFrame;
use libwebrtc::audio_source::native::NativeAudioSource;
use libwebrtc::audio_source::AudioSourceOptions;
use libwebrtc::audio_track::RtcAudioTrack;
use libwebrtc::ice_candidate::IceCandidate;
use libwebrtc::media_stream_track::MediaStreamTrack;
use libwebrtc::peer_connection::{AnswerOptions, BitrateSettings, OfferOptions, PeerConnection as LwPc, PeerConnectionState};
use libwebrtc::peer_connection_factory::native::PeerConnectionFactoryExt;
use libwebrtc::peer_connection_factory::{IceServer as LwIceServer, PeerConnectionFactory, RtcConfiguration};
use libwebrtc::rtp_parameters::DegradationPreference;
use libwebrtc::rtp_sender::{RtpSender, VideoEncoderBackend};
use libwebrtc::rtp_transceiver::RtpTransceiverDirection;
use libwebrtc::session_description::{SdpType, SessionDescription};
use libwebrtc::stats::{IceCandidatePairState, QualityLimitationReason, RtcStats};
use libwebrtc::video_frame::{EncodedFrameType, EncodedVideoCodec, EncodedVideoFrame};
use libwebrtc::video_source::native::NativeVideoSource;
use libwebrtc::video_source::VideoResolution;
use libwebrtc::video_track::RtcVideoTrack;
use libwebrtc::MediaType;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::sync::mpsc::{self, UnboundedSender};
use vsbl_capture::encoder::EncodedUnit;
use vsbl_signaling::{IceServer, IceUrls};

#[derive(Debug, Clone)]
pub struct LibwebrtcConfig {
    /// Size of the pre-encoded stream (the source cannot scale; keep it equal to the encoder output).
    pub width: u32,
    pub height: u32,
    pub initial_bps: u32,
    pub min_bps: u32,
    pub max_bps: u32,
    /// Send playout-delay extension min=max=0 (vendored webrtc-sys patch). Default true.
    pub zero_playout_delay: bool,
}

impl Default for LibwebrtcConfig {
    fn default() -> Self {
        LibwebrtcConfig { width: 1920, height: 1080, initial_bps: 8_000_000, min_bps: 1_000_000, max_bps: 20_000_000, zero_playout_delay: true }
    }
}

struct Shared {
    cfg: LibwebrtcConfig,
    factory: PeerConnectionFactory,
    vsrc: NativeVideoSource,
    vtrack: RtcVideoTrack,
    atrack: RtcAudioTrack,
    resolution: Mutex<(u32, u32)>,
    /// Connections currently in state Connected; media is only injected when > 0.
    connected: AtomicU32,
    /// Event senders of live connections (id, sender); source-level events go to the first one.
    senders: Mutex<Vec<(u64, EventTx)>>,
    next_id: AtomicU64,
    audio_tx: UnboundedSender<Vec<i16>>,
    audio_rest: Mutex<Vec<i16>>,
    frames_pushed: AtomicU64,
    push_errors: AtomicU64,
}

impl Shared {
    fn emit_source_event(&self, ev: PeerEvent) {
        if let Some((_, tx)) = self.senders.lock().unwrap().first() {
            let _ = tx.send(ev);
        }
    }
}

pub struct LibwebrtcEngine {
    shared: Arc<Shared>,
}

impl LibwebrtcEngine {
    /// Must be called from inside a tokio runtime (audio is fed to libwebrtc by a task on it).
    pub fn new(cfg: LibwebrtcConfig) -> Result<Self, RtcError> {
        let rt = tokio::runtime::Handle::try_current().map_err(|_| RtcError::new("LibwebrtcEngine::new needs a tokio runtime"))?;
        let initial_res = (cfg.width, cfg.height);
        let factory = if cfg.zero_playout_delay { PeerConnectionFactory::with_zero_playout_delay() } else { PeerConnectionFactory::default() };
        let vsrc = NativeVideoSource::new_encoded(VideoResolution { width: cfg.width, height: cfg.height });
        let vtrack = factory.create_video_track("vsbl-video", vsrc.clone());
        // 48 kHz stereo, no processing (system audio, not a microphone), 1 s queue.
        let asrc = NativeAudioSource::new(AudioSourceOptions { echo_cancellation: false, noise_suppression: false, auto_gain_control: false }, 48000, 2, 1000);
        let atrack = factory.create_audio_track("vsbl-audio", asrc.clone());
        let (audio_tx, mut audio_rx) = mpsc::unbounded_channel::<Vec<i16>>();
        rt.spawn(async move {
            while let Some(pcm) = audio_rx.recv().await {
                let frame = AudioFrame { data: pcm.into(), sample_rate: 48000, num_channels: 2, samples_per_channel: 480 };
                let _ = asrc.capture_frame(&frame).await;
            }
        });
        let shared = Arc::new(Shared {
            cfg,
            factory,
            vsrc: vsrc.clone(),
            vtrack,
            atrack,
            resolution: Mutex::new(initial_res),
            connected: AtomicU32::new(0),
            senders: Mutex::new(vec![]),
            next_id: AtomicU64::new(0),
            audio_tx,
            audio_rest: Mutex::new(vec![]),
            frames_pushed: AtomicU64::new(0),
            push_errors: AtomicU64::new(0),
        });
        // Poll the source for PLI/FIR keyframe requests and GCC targets (they are flags, not callbacks).
        let weak: Weak<Shared> = Arc::downgrade(&shared);
        std::thread::Builder::new()
            .name("vsbl-rtc-control".into())
            .spawn(move || {
                let mut last_bps = 0u32;
                while let Some(s) = weak.upgrade() {
                    if vsrc.take_keyframe_request() {
                        s.emit_source_event(PeerEvent::KeyframeRequested);
                    }
                    if let Some(r) = vsrc.take_rate_control_request() {
                        let t = (r.target_bitrate_bps.min(u32::MAX as u64) as u32).clamp(s.cfg.min_bps, s.cfg.max_bps);
                        if last_bps == 0 || (t as f64 - last_bps as f64).abs() / last_bps as f64 > 0.05 {
                            last_bps = t;
                            s.emit_source_event(PeerEvent::BitrateTarget(t));
                        }
                    }
                    drop(s);
                    std::thread::sleep(Duration::from_millis(5));
                }
            })
            .map_err(|e| RtcError::new(format!("control thread: {e}")))?;
        Ok(LibwebrtcEngine { shared })
    }

    /// New encoder output size (e.g. after a source switch).
    pub fn set_resolution(&self, width: u32, height: u32) {
        *self.shared.resolution.lock().unwrap() = (width, height);
    }
    pub fn frames_pushed(&self) -> u64 {
        self.shared.frames_pushed.load(Ordering::Relaxed)
    }
    pub fn push_errors(&self) -> u64 {
        self.shared.push_errors.load(Ordering::Relaxed)
    }
    pub fn connected_peers(&self) -> u32 {
        self.shared.connected.load(Ordering::SeqCst)
    }
}

fn to_lw_ice(ice: &[IceServer]) -> Vec<LwIceServer> {
    ice.iter()
        .filter_map(|s| {
            let urls = match &s.urls {
                IceUrls::One(u) => vec![u.clone()],
                IceUrls::Many(v) => v.clone(),
            };
            (!urls.is_empty()).then(|| LwIceServer { urls, username: s.username.clone().unwrap_or_default(), password: s.credential.clone().unwrap_or_default() })
        })
        .collect()
}

fn map_state(s: PeerConnectionState) -> ConnState {
    match s {
        PeerConnectionState::New => ConnState::New,
        PeerConnectionState::Connecting => ConnState::Connecting,
        PeerConnectionState::Connected => ConnState::Connected,
        PeerConnectionState::Disconnected => ConnState::Disconnected,
        PeerConnectionState::Failed => ConnState::Failed,
        PeerConnectionState::Closed => ConnState::Closed,
    }
}

struct Conn {
    id: u64,
    shared: Arc<Shared>,
    pc: Option<LwPc>,
    init_error: Option<String>,
    vsender: Option<RtpSender>,
    connected: Arc<AtomicBool>,
}

fn err<E: std::fmt::Debug>(what: &str) -> impl FnOnce(E) -> RtcError + '_ {
    move |e| RtcError::new(format!("{what}: {e:?}"))
}

fn mark_disconnected(shared: &Shared, flag: &AtomicBool) {
    if flag.swap(false, Ordering::SeqCst) {
        shared.connected.fetch_sub(1, Ordering::SeqCst);
    }
}

fn build_pc(shared: &Arc<Shared>, ice: &[IceServer], on_event: &EventTx, connected: &Arc<AtomicBool>) -> Result<(LwPc, RtpSender), RtcError> {
    let mut rc = RtcConfiguration::default();
    rc.ice_servers = to_lw_ice(ice);
    let pc = shared.factory.create_peer_connection(rc).map_err(err("create_peer_connection"))?;
    {
        let tx = on_event.clone();
        pc.on_ice_candidate(Some(Box::new(move |c| {
            let _ = tx.send(PeerEvent::LocalCandidate(json!({ "candidate": { "candidate": c.candidate(), "sdpMid": c.sdp_mid(), "sdpMLineIndex": c.sdp_mline_index() } })));
        })));
    }
    {
        let (tx, shared, flag) = (on_event.clone(), shared.clone(), connected.clone());
        pc.on_connection_state_change(Some(Box::new(move |s| {
            match s {
                PeerConnectionState::Connected => {
                    if !flag.swap(true, Ordering::SeqCst) {
                        shared.connected.fetch_add(1, Ordering::SeqCst);
                    }
                    // A fresh peer needs a keyframe to start decoding (the pass-through cannot make one).
                    let _ = tx.send(PeerEvent::State(ConnState::Connected));
                    let _ = tx.send(PeerEvent::KeyframeRequested);
                    return;
                }
                PeerConnectionState::Disconnected | PeerConnectionState::Failed | PeerConnectionState::Closed => mark_disconnected(&shared, &flag),
                _ => {}
            }
            let _ = tx.send(PeerEvent::State(map_state(s)));
        })));
    }
    {
        let tx = on_event.clone();
        pc.on_track(Some(Box::new(move |_| {
            let _ = tx.send(PeerEvent::Track);
        })));
    }
    let vsender = pc.add_track(MediaStreamTrack::Video(shared.vtrack.clone()), &["vsbl-stream"]).map_err(err("add video track"))?;
    vsender.set_video_encoder_backend(VideoEncoderBackend::PreEncoded);
    pc.add_track(MediaStreamTrack::Audio(shared.atrack.clone()), &["vsbl-stream"]).map_err(err("add audio track"))?;
    // H.264 only (web/src/rtc.ts puts H.264 first and keeps the rest; here the bytes ARE H.264 and the
    // pass-through matches by codec name, so any other codec could never carry them). Opus is the audio default.
    let h264: Vec<_> = shared.factory.get_rtp_sender_capabilities(MediaType::Video).codecs.iter().filter(|c| c.mime_type.eq_ignore_ascii_case("video/H264")).cloned().collect();
    if !h264.is_empty() {
        for t in pc.transceivers() {
            if matches!(t.direction(), RtpTransceiverDirection::SendRecv | RtpTransceiverDirection::SendOnly) {
                if let Some(MediaStreamTrack::Video(_)) = t.sender().track() {
                    t.set_codec_preferences(h264.clone()).map_err(err("codec preferences"))?;
                }
            }
        }
    }
    let c = &shared.cfg;
    let _ = pc.set_bitrate(BitrateSettings { min_bitrate_bps: Some(c.min_bps as u64), start_bitrate_bps: Some(c.initial_bps as u64), max_bitrate_bps: Some(c.max_bps as u64) });
    Ok((pc, vsender))
}

impl PeerEngine for LibwebrtcEngine {
    fn set_resolution(&self, width: u32, height: u32) {
        LibwebrtcEngine::set_resolution(self, width, height);
    }

    fn new_connection(&self, ice: &[IceServer], on_event: EventTx) -> Box<dyn PeerConnection> {
        let shared = self.shared.clone();
        let id = shared.next_id.fetch_add(1, Ordering::Relaxed);
        let connected = Arc::new(AtomicBool::new(false));
        shared.senders.lock().unwrap().push((id, on_event.clone()));
        let (pc, vsender, init_error) = match build_pc(&shared, ice, &on_event, &connected) {
            Ok((pc, s)) => (Some(pc), Some(s), None),
            Err(e) => (None, None, Some(e.0)),
        };
        Box::new(Conn { id, shared, pc, init_error, vsender, connected })
    }

    fn push_video(&self, unit: &EncodedUnit) -> bool {
        let s = &self.shared;
        if s.connected.load(Ordering::SeqCst) == 0 {
            return true; // nobody to send to: handled (dropped)
        }
        let (width, height) = *s.resolution.lock().unwrap();
        let ok = s.vsrc.capture_encoded_frame(&EncodedVideoFrame {
            codec: EncodedVideoCodec::H264,
            payload: &unit.data,
            timestamp_us: 0, // 0 = "now"; libwebrtc derives the RTP timestamp
            frame_type: if unit.keyframe { EncodedFrameType::Key } else { EncodedFrameType::Delta },
            resolution: VideoResolution { width, height },
            frame_metadata: None,
        });
        if ok {
            s.frames_pushed.fetch_add(1, Ordering::Relaxed);
        } else {
            s.push_errors.fetch_add(1, Ordering::Relaxed);
        }
        true
    }

    fn push_audio_pcm(&self, pcm: &[i16]) -> bool {
        let s = &self.shared;
        if s.connected.load(Ordering::SeqCst) == 0 {
            s.audio_rest.lock().unwrap().clear();
            return true;
        }
        let mut rest = s.audio_rest.lock().unwrap();
        rest.extend_from_slice(pcm);
        while rest.len() >= 960 {
            let chunk: Vec<i16> = rest.drain(..960).collect(); // 10 ms stereo
            let _ = s.audio_tx.send(chunk);
        }
        true
    }
}

impl Conn {
    fn pc(&self) -> Result<&LwPc, RtcError> {
        self.pc.as_ref().ok_or_else(|| RtcError::new(self.init_error.clone().unwrap_or_else(|| "connection closed".into())))
    }
}

#[async_trait]
impl PeerConnection for Conn {
    async fn create_offer(&mut self) -> Result<String, RtcError> {
        let pc = self.pc()?;
        let offer = pc.create_offer(OfferOptions::default()).await.map_err(err("create_offer"))?;
        pc.set_local_description(offer.clone()).await.map_err(err("set_local_description"))?;
        Ok(offer.to_string())
    }

    async fn create_answer(&mut self) -> Result<String, RtcError> {
        let pc = self.pc()?;
        let answer = pc.create_answer(AnswerOptions::default()).await.map_err(err("create_answer"))?;
        pc.set_local_description(answer.clone()).await.map_err(err("set_local_description"))?;
        Ok(answer.to_string())
    }

    async fn set_remote_description(&mut self, kind: SdpKind, sdp: &str) -> Result<(), RtcError> {
        let ty = if kind == SdpKind::Offer { SdpType::Offer } else { SdpType::Answer };
        let desc = SessionDescription::parse(sdp, ty).map_err(|e| RtcError::new(format!("parse {}: {e}", kind.as_str())))?;
        self.pc()?.set_remote_description(desc).await.map_err(err("set_remote_description"))?;
        if kind == SdpKind::Answer {
            // The default max bitrate for 1080p is far below our targets; keep frames over resolution
            // (the pass-through cannot scale, dropped deltas force a keyframe).
            if let Some(v) = &self.vsender {
                let mut p = v.parameters();
                if let Some(e) = p.encodings.first_mut() {
                    e.max_bitrate = Some(self.shared.cfg.max_bps as u64);
                }
                p.set_degradation_preference(DegradationPreference::MaintainFramerateAndResolution);
                let _ = v.set_parameters(p);
            }
        }
        Ok(())
    }

    async fn add_ice_candidate(&mut self, candidate: Value) -> Result<(), RtcError> {
        let Some(cand) = candidate["candidate"].as_str().filter(|c| !c.is_empty()) else { return Ok(()) }; // end-of-candidates
        let mid = candidate["sdpMid"].as_str().unwrap_or("0");
        let idx = candidate["sdpMLineIndex"].as_i64().unwrap_or(0) as i32;
        let c = IceCandidate::parse(mid, idx, cand).map_err(|e| RtcError::new(format!("parse candidate: {e}")))?;
        self.pc()?.add_ice_candidate(c).await.map_err(err("add_ice_candidate"))
    }

    async fn metrics(&mut self) -> ConnectionMetrics {
        let mut m = ConnectionMetrics::default();
        let Ok(pc) = self.pc() else { return m };
        let Ok(stats) = pc.get_stats().await else { return m };
        let mut remote_rtt = None;
        for st in stats {
            match st {
                RtcStats::CandidatePair(p) if p.candidate_pair.nominated && p.candidate_pair.state == Some(IceCandidatePairState::Succeeded) => {
                    if p.candidate_pair.current_round_trip_time > 0.0 {
                        m.rtt_ms = Some((p.candidate_pair.current_round_trip_time * 1000.0).round() as u32);
                    }
                }
                RtcStats::RemoteInboundRtp(r) if r.stream.kind == "video" && r.remote_inbound.round_trip_time > 0.0 => {
                    remote_rtt = Some((r.remote_inbound.round_trip_time * 1000.0).round() as u32);
                }
                RtcStats::OutboundRtp(o) if o.stream.kind == "video" => {
                    m.fps = Some(o.outbound.frames_per_second.round() as u32);
                    m.limitation = Some(match o.outbound.quality_limitation_reason {
                        QualityLimitationReason::None => QualityLimitation::None,
                        QualityLimitationReason::Cpu => QualityLimitation::Cpu,
                        QualityLimitationReason::Bandwidth => QualityLimitation::Bandwidth,
                        QualityLimitationReason::Other => QualityLimitation::Other,
                    });
                }
                RtcStats::InboundRtp(i) if i.stream.kind == "video" => m.fps = Some(i.inbound.frames_per_second.round() as u32),
                _ => {}
            }
        }
        m.rtt_ms = m.rtt_ms.or(remote_rtt);
        m
    }

    /// No-op: the shared source is fed once through `PeerEngine::push_video`.
    fn push_video(&mut self, _unit: &EncodedUnit) {}
    /// No-op: libwebrtc cannot send pre-encoded Opus; feed PCM through `push_audio_pcm`.
    fn push_audio(&mut self, _opus: &[u8]) {}

    fn close(&mut self) {
        if let Some(pc) = self.pc.take() {
            pc.close();
        }
        mark_disconnected(&self.shared, &self.connected);
        self.shared.senders.lock().unwrap().retain(|(i, _)| *i != self.id);
    }
}

impl Drop for Conn {
    fn drop(&mut self) {
        self.close();
    }
}
