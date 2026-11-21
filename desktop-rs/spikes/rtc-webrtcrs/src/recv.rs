//! Viewing feasibility (Spec B): join the room as a plain viewer, answer the browser's offer,
//! receive its H.264 video, depacketize to Annex B access units and DECODE them with OpenH264
//! (webrtc-rs itself has no codecs), logging frame count and decoded size. Only counters are logged;
//! no pixel data is stored or printed.
use crate::common::*;
use crate::signal::Signaling;
use anyhow::{anyhow, Result};
use openh264::decoder::Decoder;
use openh264::formats::YUVSource;
use rtc::interceptor::Registry;
use rtc::peer_connection::configuration::interceptor_registry::register_default_interceptors;
use rtc::peer_connection::configuration::media_engine::MediaEngine;
use rtc::peer_connection::configuration::RTCConfigurationBuilder;
use rtc::peer_connection::sdp::RTCSessionDescription;
use rtc::peer_connection::transport::RTCIceCandidateInit;
use rtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication;
use rtc::rtp::codec::h264::H264Packet;
use rtc::rtp::packetizer::Depacketizer;
use rtc::rtp_transceiver::rtp_sender::RtpCodecKind;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use webrtc::media_stream::track_remote::{TrackRemote, TrackRemoteEvent};
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCPeerConnectionIceEvent,
    RTCPeerConnectionState,
};

#[derive(Default)]
struct Stats {
    rtp_packets: AtomicU64,
    access_units: AtomicU64,
    decoded_frames: AtomicU64,
    decode_errors: AtomicU64,
    keyframes_in: AtomicU64,
    width: AtomicU64,
    height: AtomicU64,
    audio_packets: AtomicU64,
}

struct Handler {
    peer: String,
    out: mpsc::UnboundedSender<(String, Value)>,
    stats: Arc<Stats>,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Handler {
    async fn on_ice_candidate(&self, ev: RTCPeerConnectionIceEvent) {
        if let Ok(init) = ev.candidate.to_json() {
            let _ = self.out.send((self.peer.clone(), json!({ "candidate": init })));
        }
    }
    async fn on_connection_state_change(&self, s: RTCPeerConnectionState) {
        println!("recv: connection state {s}");
    }
    async fn on_track(&self, track: Arc<dyn TrackRemote>) {
        let kind = track.kind().await;
        let Some(ssrc) = track.ssrcs().await.first().copied() else { return };
        let mime = track.codec(ssrc).await.map(|c| c.mime_type).unwrap_or_default();
        println!("recv: on_track kind={kind} codec={mime} ssrc={ssrc}");
        let stats = self.stats.clone();
        if kind == RtpCodecKind::Audio {
            tokio::spawn(async move {
                while let Some(ev) = track.poll().await {
                    if let TrackRemoteEvent::OnRtpPacket(_) = ev {
                        stats.audio_packets.fetch_add(1, Ordering::Relaxed);
                    }
                }
            });
            return;
        }
        // Keyframe requests until the first frame decodes, then every 5 s (cheap, harmless).
        let pli_track = track.clone();
        let pli_stats = self.stats.clone();
        tokio::spawn(async move {
            loop {
                let _ = pli_track.write_rtcp(vec![Box::new(PictureLossIndication { sender_ssrc: 0, media_ssrc: ssrc })]).await;
                let wait = if pli_stats.decoded_frames.load(Ordering::Relaxed) == 0 { 500 } else { 5000 };
                tokio::time::sleep(Duration::from_millis(wait)).await;
            }
        });
        tokio::spawn(async move {
            let mut depack = H264Packet::default();
            let mut decoder = match Decoder::new() {
                Ok(d) => d,
                Err(e) => {
                    println!("recv: openh264 decoder init failed: {e}");
                    return;
                }
            };
            let mut au: Vec<u8> = Vec::new();
            let mut last_seq: Option<u16> = None;
            let mut need_key = true;
            while let Some(ev) = track.poll().await {
                let TrackRemoteEvent::OnRtpPacket(pkt) = ev else { continue };
                stats.rtp_packets.fetch_add(1, Ordering::Relaxed);
                if let Some(l) = last_seq {
                    if pkt.header.sequence_number != l.wrapping_add(1) {
                        au.clear();
                        need_key = true; // gap: drop until the next IDR
                    }
                }
                last_seq = Some(pkt.header.sequence_number);
                if let Ok(b) = depack.depacketize(&pkt.payload) {
                    au.extend_from_slice(&b);
                }
                if pkt.header.marker && !au.is_empty() {
                    stats.access_units.fetch_add(1, Ordering::Relaxed);
                    let types = vsbl_capture::encoder::annexb_nal_types(&au);
                    let is_idr = types.contains(&5);
                    if is_idr {
                        stats.keyframes_in.fetch_add(1, Ordering::Relaxed);
                        need_key = false;
                    }
                    if !need_key {
                        match decoder.decode(&au) {
                            Ok(Some(yuv)) => {
                                let (w, h) = yuv.dimensions();
                                stats.width.store(w as u64, Ordering::Relaxed);
                                stats.height.store(h as u64, Ordering::Relaxed);
                                stats.decoded_frames.fetch_add(1, Ordering::Relaxed);
                            }
                            Ok(None) => {}
                            Err(_) => {
                                stats.decode_errors.fetch_add(1, Ordering::Relaxed);
                            }
                        }
                    }
                    au.clear();
                }
            }
        });
    }
}

pub async fn run(signal: String, room: String, username: String, drop_turn: bool, seconds: u64) -> Result<()> {
    let (sig, mut events) = Signaling::connect(&signal).await?;
    sig.join_room(&room, &format!("spike-recv-{}", rand::random::<u32>()), &username).await?;
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<(String, Value)>();
    let stats = Arc::new(Stats::default());
    let mut ice = vec![];
    let mut pc: Option<Arc<dyn PeerConnection>> = None;
    let mut pending: Vec<RTCIceCandidateInit> = vec![];
    let mut remote_set = false;
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    let start = Instant::now();
    let mut last_decoded = 0u64;
    println!("t_s,rtp_packets,access_units,keyframes_in,decoded_frames,decoded_fps,decoded_size,decode_errors,audio_packets");
    loop {
        tokio::select! {
            Some((name, v)) = events.recv() => match name.as_str() {
                "room-joined" => {
                    ice = ice_servers(&v["iceServers"], drop_turn);
                    println!("room-joined: self={} owner={} peers={}", v["selfId"], v["isOwner"], v["peers"].as_array().map_or(0, |a| a.len()));
                    println!("READY");
                }
                "signal" => {
                    let from = v["from"].as_str().unwrap_or("").to_owned();
                    let data = &v["data"];
                    if data["sdp"]["type"] == "offer" {
                        let mut me = MediaEngine::default();
                        for (i, p) in ["42e01f", "42001f", "4d001f", "640c1f", "64001f"].iter().enumerate() {
                            me.register_codec(h264_codec(p, H264_PT_BASE + i as u8), RtpCodecKind::Video)?;
                        }
                        me.register_codec(opus_codec(), RtpCodecKind::Audio)?;
                        let registry = register_default_interceptors(Registry::new(), &mut me)?;
                        let handler = Handler { peer: from.clone(), out: out_tx.clone(), stats: stats.clone() };
                        let p = PeerConnectionBuilder::new()
                            .with_configuration(RTCConfigurationBuilder::new().with_ice_servers(ice.clone()).build())
                            .with_media_engine(me)
                            .with_interceptor_registry(registry)
                            .with_handler(Arc::new(handler))
                            .with_runtime(webrtc::runtime::default_runtime().ok_or_else(|| anyhow!("no runtime"))?)
                            .with_udp_addrs(vec!["0.0.0.0:0".to_string()])
                            .build().await?;
                        let p: Arc<dyn PeerConnection> = Arc::new(p);
                        let offer: RTCSessionDescription = serde_json::from_value(data["sdp"].clone())?;
                        p.set_remote_description(offer).await?;
                        remote_set = true;
                        let ans = p.create_answer(None).await?;
                        p.set_local_description(ans).await?;
                        let local = p.local_description().await.ok_or_else(|| anyhow!("no local description"))?;
                        sig.signal(&from, json!({ "sdp": serde_json::to_value(&local)? })).await?;
                        for c in pending.drain(..) { let _ = p.add_ice_candidate(c).await; }
                        pc = Some(p);
                    } else if let Ok(c) = serde_json::from_value::<RTCIceCandidateInit>(data["candidate"].clone()) {
                        if c.candidate.is_empty() { continue; }
                        match (&pc, remote_set) { (Some(p), true) => { let _ = p.add_ice_candidate(c).await; } _ => pending.push(c) }
                    }
                }
                "error-msg" => return Err(anyhow!("signaling error: {v}")),
                _ => {}
            },
            Some((peer, data)) = out_rx.recv() => { sig.signal(&peer, data).await?; }
            _ = tick.tick() => {
                let t = start.elapsed().as_secs();
                let d = stats.decoded_frames.load(Ordering::Relaxed);
                println!("{t},{},{},{},{d},{},{}x{},{},{}",
                    stats.rtp_packets.load(Ordering::Relaxed), stats.access_units.load(Ordering::Relaxed), stats.keyframes_in.load(Ordering::Relaxed),
                    d - last_decoded, stats.width.load(Ordering::Relaxed), stats.height.load(Ordering::Relaxed),
                    stats.decode_errors.load(Ordering::Relaxed), stats.audio_packets.load(Ordering::Relaxed));
                last_decoded = d;
                if seconds > 0 && t >= seconds { break; }
            }
        }
    }
    if let Some(p) = pc { let _ = p.close().await; }
    sig.disconnect().await;
    Ok(())
}
