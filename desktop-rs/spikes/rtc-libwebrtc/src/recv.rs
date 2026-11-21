//! Viewing feasibility (Spec B) over libwebrtc: join the room as a plain viewer, answer the browser's
//! offer, and consume the decoded I420 frames libwebrtc delivers (`NativeVideoStream`) -- libwebrtc
//! depacketizes, jitter-buffers and decodes internally. Only counters are logged; no pixel data is
//! stored or printed. Decode cost = `totalDecodeTime / framesDecoded` from getStats + process CPU.
use crate::common::*;
use crate::signal::Signaling;
use anyhow::{anyhow, Result};
use libwebrtc::media_stream_track::MediaStreamTrack;
use libwebrtc::peer_connection::PeerConnection;
use libwebrtc::peer_connection_factory::{PeerConnectionFactory, RtcConfiguration};
use libwebrtc::session_description::{SdpType, SessionDescription};
use libwebrtc::stats::RtcStats;
use libwebrtc::video_stream::native::NativeVideoStream;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio_stream::StreamExt;

#[derive(Default)]
struct Stats {
    frames: AtomicU64,
    width: AtomicU64,
    height: AtomicU64,
    i420_bytes: AtomicU64,
}

pub async fn run(signal: String, room: String, username: String, drop_turn: bool, seconds: u64) -> Result<()> {
    let (sig, mut events) = Signaling::connect(&signal).await?;
    sig.join_room(&room, &format!("spike-recv-{}", rand::random::<u32>()), &username).await?;
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<(String, Value)>();
    let stats = Arc::new(Stats::default());
    let factory = PeerConnectionFactory::default();
    let mut ice = vec![];
    let mut pc: Option<PeerConnection> = None;
    let mut pending: Vec<(String, i32, String)> = vec![];
    let mut remote_set = false;
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    let start = Instant::now();
    let mut last_decoded = 0u64;
    let (mut last_cpu, mut last_t) = (cpu_time(), Instant::now());
    let mut decoder_line_done = false;
    println!("t_s,rtp_packets,access_units,keyframes_in,decoded_frames,decoded_fps,decoded_size,decode_errors,audio_packets,cpu_pct_core,decode_ms_avg,delivered_frames");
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
                        let mut rc = RtcConfiguration::default();
                        rc.ice_servers = ice.clone();
                        let p = factory.create_peer_connection(rc).map_err(|e| anyhow!("create_peer_connection: {e:?}"))?;
                        { let (o, f) = (out_tx.clone(), from.clone()); p.on_ice_candidate(Some(Box::new(move |c| { let _ = o.send((f.clone(), candidate_json(&c))); }))); }
                        p.on_connection_state_change(Some(Box::new(|s| println!("recv: connection state {s:?}"))));
                        {
                            let st = stats.clone();
                            let rt = tokio::runtime::Handle::current(); // on_track fires on a libwebrtc thread
                            p.on_track(Some(Box::new(move |ev| {
                                match ev.track {
                                    MediaStreamTrack::Video(t) => {
                                        println!("recv: on_track kind=video id={}", t.id());
                                        let st = st.clone();
                                        rt.spawn(async move {
                                            let mut s = NativeVideoStream::new(t);
                                            while let Some(f) = s.next().await {
                                                st.width.store(f.buffer.width() as u64, Ordering::Relaxed);
                                                st.height.store(f.buffer.height() as u64, Ordering::Relaxed);
                                                // Touch the decoded planes (I420 conversion is a no-op copy for an I420 buffer).
                                                let i = f.buffer.to_i420();
                                                let (y, u, v) = i.data();
                                                st.i420_bytes.store((y.len() + u.len() + v.len()) as u64, Ordering::Relaxed);
                                                st.frames.fetch_add(1, Ordering::Relaxed);
                                            }
                                        });
                                    }
                                    MediaStreamTrack::Audio(_) => println!("recv: on_track kind=audio"),
                                }
                            })));
                        }
                        let offer = SessionDescription::parse(data["sdp"]["sdp"].as_str().unwrap_or(""), SdpType::Offer).map_err(|e| anyhow!("parse offer: {e}"))?;
                        p.set_remote_description(offer).await.map_err(|e| anyhow!("set_remote: {e:?}"))?;
                        remote_set = true;
                        let ans = p.create_answer(Default::default()).await.map_err(|e| anyhow!("create_answer: {e:?}"))?;
                        p.set_local_description(ans.clone()).await.map_err(|e| anyhow!("set_local: {e:?}"))?;
                        let sdp = ans.to_string();
                        let v: Vec<&str> = sdp.lines().filter(|l| l.starts_with("m=") || l.starts_with("a=rtpmap")).collect();
                        println!("recv: answer: {}", v.join(" | "));
                        sig.signal(&from, json!({ "sdp": { "type": "answer", "sdp": sdp } })).await?;
                        for (m, i, c) in pending.drain(..) { if let Ok(c) = libwebrtc::ice_candidate::IceCandidate::parse(&m, i, &c) { let _ = p.add_ice_candidate(c).await; } }
                        pc = Some(p);
                    } else if let Some(c) = parse_candidate(&data["candidate"]) {
                        match (&pc, remote_set) { (Some(p), true) => { let _ = p.add_ice_candidate(c).await; } _ => pending.push((c.sdp_mid(), c.sdp_mline_index(), c.candidate())) }
                    }
                }
                "error-msg" => return Err(anyhow!("signaling error: {v}")),
                _ => {}
            },
            Some((peer, data)) = out_rx.recv() => { sig.signal(&peer, data).await?; }
            _ = tick.tick() => {
                let t = start.elapsed().as_secs();
                let now = Instant::now();
                let cpu = cpu_time();
                let cpu_core = cpu.saturating_sub(last_cpu) as f64 / 1e7 / now.duration_since(last_t).as_secs_f64() * 100.0;
                last_cpu = cpu; last_t = now;
                let (mut pk, mut dec, mut keys, mut errs, mut apk, mut dms) = (0u64, 0u64, 0u64, 0u64, 0u64, 0f64);
                if let Some(p) = &pc {
                    if let Ok(list) = p.get_stats().await {
                        for s in list {
                            if let RtcStats::InboundRtp(i) = s {
                                if i.stream.kind == "video" {
                                    pk = i.received.packets_received; dec = i.inbound.frames_decoded as u64; keys = i.inbound.key_frames_decoded as u64;
                                    errs = i.received.packets_lost.max(0) as u64;
                                    if dec > 0 { dms = i.inbound.total_decode_time / dec as f64 * 1000.0; }
                                    if !decoder_line_done && dec > 30 {
                                        decoder_line_done = true;
                                        println!("recv: decoder_implementation='{}' power_efficient={}", i.inbound.decoder_implementation, i.inbound.power_efficient_decoder);
                                    }
                                } else { apk = i.received.packets_received; }
                            }
                        }
                    }
                }
                let delivered = stats.frames.load(Ordering::Relaxed);
                println!("{t},{pk},{dec},{keys},{dec},{},{}x{},{errs},{apk},{cpu_core:.1},{dms:.2},{delivered}", dec - last_decoded.min(dec), stats.width.load(Ordering::Relaxed), stats.height.load(Ordering::Relaxed));
                last_decoded = dec;
                if seconds > 0 && t >= seconds { break; }
            }
        }
    }
    if let Some(p) = pc { p.close(); }
    sig.disconnect().await;
    Ok(())
}
