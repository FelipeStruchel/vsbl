//! libwebrtc transport spike (Task 9b, path 1): LiveKit `libwebrtc` crate, pre-encoded H.264 pass-through.
//!
//!   rtc-libwebrtc-spike --signal http://localhost:8080 --room <slug> [--fps 30|60] [--seconds N]
//!   rtc-libwebrtc-spike --signal ... --room <slug> --recv     (receive + decode feasibility)
//!
//! Sender: native capture + hardware H.264 (vsbl-capture) injected pre-encoded into libwebrtc; system audio
//! PCM into libwebrtc (it Opus-encodes); bitrate steered by libwebrtc GCC. Never stores or logs screen
//! contents (counters/timings only).
mod common;
mod recv;
mod sender;
mod signal;
mod trace;

use std::sync::atomic::AtomicU64;
use std::sync::OnceLock;

/// Encoder bitrate currently applied (bits/s), for the CSV.
pub static CUR_BPS: AtomicU64 = AtomicU64::new(0);

/// Capture-timebase "now" (QPC microseconds), injected so the portable modules stay platform-free.
pub static NOW_US: OnceLock<fn() -> u64> = OnceLock::new();

struct Args {
    signal: String,
    room: String,
    username: String,
    monitor: u32,
    window: Option<String>,
    fps: u32,
    width: u32,
    height: u32,
    bitrate: u32,
    min_bitrate: u32,
    max_bitrate: u32,
    seconds: u64,
    no_audio: bool,
    recv: bool,
    keep_turn: bool,
    no_initial_keyframe: bool,
    profile_level_id: String,
    trace: bool,
    playout_ext: bool,
    trace_strip_y: Option<u32>,
}

fn parse() -> Result<Args, String> {
    let mut a = Args {
        signal: "http://localhost:8080".into(),
        room: String::new(),
        username: "spike".into(),
        monitor: 0,
        window: None,
        fps: 30,
        width: 1920,
        height: 1080,
        bitrate: 8_000_000,
        min_bitrate: 1_000_000,
        max_bitrate: 20_000_000,
        seconds: 0,
        no_audio: false,
        recv: false,
        keep_turn: false,
        no_initial_keyframe: false,
        profile_level_id: "42e01f".into(),
        trace: false,
        playout_ext: true,
        trace_strip_y: None,
    };
    let mut it = std::env::args().skip(1);
    while let Some(k) = it.next() {
        let mut val = |n: &str| it.next().ok_or(format!("{n} precisa de valor"));
        let num = |s: String, n: &str| s.parse::<u64>().map_err(|_| format!("{n} inválido"));
        match k.as_str() {
            "--signal" => a.signal = val(&k)?,
            "--room" => a.room = val(&k)?,
            "--username" => a.username = val(&k)?,
            "--window" => a.window = Some(val(&k)?.to_lowercase()),
            "--monitor" => a.monitor = num(val(&k)?, &k)? as u32,
            "--fps" => a.fps = num(val(&k)?, &k)? as u32,
            "--width" => a.width = num(val(&k)?, &k)? as u32,
            "--height" => a.height = num(val(&k)?, &k)? as u32,
            "--bitrate" => a.bitrate = num(val(&k)?, &k)? as u32,
            "--min-bitrate" => a.min_bitrate = num(val(&k)?, &k)? as u32,
            "--max-bitrate" => a.max_bitrate = num(val(&k)?, &k)? as u32,
            "--seconds" => a.seconds = num(val(&k)?, &k)?,
            "--profile-level-id" => a.profile_level_id = val(&k)?,
            "--trace" => a.trace = true,
            "--no-playout-ext" => a.playout_ext = false,
            "--trace-strip-y" => a.trace_strip_y = Some(num(val(&k)?, &k)? as u32),
            "--no-audio" => a.no_audio = true,
            "--recv" => a.recv = true,
            "--keep-turn" => a.keep_turn = true,
            "--no-initial-keyframe" => a.no_initial_keyframe = true,
            _ => return Err(format!("argumento desconhecido: {k}")),
        }
    }
    if a.room.is_empty() {
        return Err("--room obrigatório".into());
    }
    Ok(a)
}

fn main() {
    let a = match parse() {
        Ok(a) => a,
        Err(e) => {
            eprintln!("erro: {e}");
            std::process::exit(2);
        }
    };
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("tokio");
    let res = rt.block_on(async {
        if a.recv {
            // The TURN entries from the local signaling server point at a coturn that is not running.
            recv::run(a.signal.clone(), a.room.clone(), a.username.clone(), !a.keep_turn, a.seconds).await
        } else {
            run_sender(a).await
        }
    });
    if let Err(e) = res {
        eprintln!("erro: {e:#}");
        std::process::exit(1);
    }
    std::process::exit(0); // capture threads / reactors: do not wait for them
}

#[cfg(not(windows))]
async fn run_sender(_a: Args) -> anyhow::Result<()> {
    anyhow::bail!("o modo remetente (captura nativa) só funciona no Windows; use --recv no Linux")
}

#[cfg(windows)]
async fn run_sender(a: Args) -> anyhow::Result<()> {
    win::run_sender(a).await
}

#[cfg(windows)]
mod win {
    use super::*;
    use crate::sender::{Control, Rtc, SenderCfg};
    use anyhow::anyhow;
    use libwebrtc::audio_frame::AudioFrame;
    use libwebrtc::video_frame::{EncodedFrameType, EncodedVideoCodec, EncodedVideoFrame};
    use libwebrtc::video_source::VideoResolution;
    use std::sync::atomic::Ordering;
    use std::sync::Arc;
    use tokio::sync::mpsc;
    use vsbl_capture::audio::LoopbackCapture;
    use vsbl_capture::encoder::{select_encoder, EncoderConfig, EncoderKind};
    use vsbl_capture::video::{list_sources, qpc_now_us, CaptureSource, VideoCapture};

    pub async fn run_sender(a: Args) -> anyhow::Result<()> {
        let _ = NOW_US.set(qpc_now_us);
        if a.trace {
            trace::ENABLED.store(true, Ordering::Relaxed);
            // Pair wall clock (what Date.now() reads) with QPC; keep the tightest of 7 samples.
            let mut best = (u64::MAX, 0u64, 0u64);
            for _ in 0..7 {
                let q0 = qpc_now_us();
                let e = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_micros() as u64;
                let q1 = qpc_now_us();
                if q1 - q0 < best.0 {
                    best = (q1 - q0, e, (q0 + q1) / 2);
                }
            }
            println!("TRCLOCK,{},{}", best.1, best.2);
        }
        let mut strip = trace::StripReader::new(a.trace_strip_y);
        let mut seq = 0u64;
        let cfg = EncoderConfig { width: a.width, height: a.height, fps: a.fps, bitrate_bps: a.bitrate };
        let mut enc = select_encoder(&cfg).map_err(|e| anyhow!("{e}"))?;
        let kind = match enc.kind() {
            EncoderKind::Hardware => "Hardware",
            EncoderKind::Software => "Software",
        };
        println!("config: monitor={} {}x{}@{} bitrate={} room={}", a.monitor, a.width, a.height, a.fps, a.bitrate, a.room);
        println!("encoder: kind={kind} name={}", enc.name());

        let ctl = Arc::new(Control::default());
        let rtc = Arc::new(Rtc::new(a.width, a.height, a.playout_ext));
        println!("libwebrtc: ForceSendPlayoutDelay 0/0 field trial (vendored webrtc-sys patch) {}", if a.playout_ext { "ON" } else { "off" });
        CUR_BPS.store(a.bitrate as u64, Ordering::Relaxed);

        let source = match &a.window {
            Some(t) => {
                let s = list_sources().into_iter().find(|s| s.title.to_lowercase().contains(t.as_str()));
                match s {
                    Some(s) => {
                        println!("capture: window '{}' {}x{}", s.title, s.width, s.height);
                        s.source
                    }
                    None => return Err(anyhow!("nenhuma janela com título contendo '{t}'")),
                }
            }
            None => CaptureSource::Monitor(a.monitor),
        };
        let (c2, vsrc) = (ctl.clone(), rtc.vsrc.clone());
        let (min_bps, max_bps) = (a.min_bitrate, a.max_bitrate);
        let mut cur_bps = a.bitrate;
        let cap = VideoCapture::start(
            source,
            a.fps,
            Box::new(move |frame| {
                // libwebrtc -> encoder control: keyframe requests (PLI/FIR) and its congestion-control target.
                if c2.want_key.swap(false, Ordering::SeqCst) {
                    enc.request_keyframe();
                }
                if vsrc.take_keyframe_request() {
                    c2.kf_requests.fetch_add(1, Ordering::Relaxed);
                    enc.request_keyframe();
                }
                if let Some(r) = vsrc.take_rate_control_request() {
                    c2.rate_requests.fetch_add(1, Ordering::Relaxed);
                    c2.rate_req_bps.store(r.target_bitrate_bps, Ordering::Relaxed);
                    let t = (r.target_bitrate_bps.min(u32::MAX as u64) as u32).clamp(min_bps, max_bps);
                    if (t as f64 - cur_bps as f64).abs() / cur_bps as f64 > 0.05 {
                        println!("bitrate: encoder {} -> {} kbps (libwebrtc target {} kbps @ {:.0} fps)", cur_bps / 1000, t / 1000, r.target_bitrate_bps / 1000, r.framerate_fps);
                        cur_bps = t;
                        CUR_BPS.store(t as u64, Ordering::Relaxed);
                        enc.set_bitrate(t);
                    }
                }
                seq += 1;
                let tracing = trace::on();
                let (t_cb, t0) = if tracing { let t = qpc_now_us(); (t, t) } else { (0, 0) };
                let res = enc.encode(&frame);
                let t1 = if tracing { qpc_now_us() } else { 0 };
                let mut key = false;
                let mut counted = false;
                if let Ok(units) = res {
                    for u in units {
                        key |= u.keyframe;
                        if c2.connected.load(Ordering::SeqCst) == 0 {
                            continue;
                        }
                        let w0 = qpc_now_us();
                        let ok = vsrc.capture_encoded_frame(&EncodedVideoFrame {
                            codec: EncodedVideoCodec::H264,
                            payload: &u.data,
                            timestamp_us: 0, // 0 = "now" on the wall clock; libwebrtc derives the RTP timestamp
                            frame_type: if u.keyframe { EncodedFrameType::Key } else { EncodedFrameType::Delta },
                            resolution: VideoResolution { width: frame.width, height: frame.height },
                            frame_metadata: None,
                        });
                        let w1 = qpc_now_us();
                        if tracing && !counted {
                            trace::push(format!("TRW,{seq},{w0},{w1},{},{}", u.data.len(), u.keyframe as u8));
                        }
                        if ok {
                            if !counted {
                                counted = true;
                                c2.frames_written.fetch_add(1, Ordering::Relaxed);
                                c2.bytes_written.fetch_add(u.data.len() as u64, Ordering::Relaxed);
                                if u.keyframe {
                                    c2.keyframes_written.fetch_add(1, Ordering::Relaxed);
                                }
                                c2.lat_us.lock().unwrap().push(w1.saturating_sub(u.pts_us));
                            }
                        } else {
                            c2.write_errors.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                }
                if tracing {
                    let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u32;
                    let band = strip.read(&frame.texture, now_ms).map(|b| b as i64).unwrap_or(-1);
                    trace::push(format!("TRC,{seq},{},{t_cb},{t0},{t1},{band},{}", frame.qpc_us, key as u8));
                }
            }),
        )
        .map_err(|e| anyhow!("{e}"))?;

        let mut audio = LoopbackCapture::new();
        if !a.no_audio {
            // Exclude our own process = capture the whole system's audio. libwebrtc Opus-encodes it.
            let (atx, mut arx) = mpsc::unbounded_channel::<Vec<i16>>();
            let asrc = rtc.asrc.clone();
            let ctl_a = ctl.clone();
            tokio::spawn(async move {
                while let Some(pcm) = arx.recv().await {
                    let frame = AudioFrame { data: pcm.into(), sample_rate: 48000, num_channels: 2, samples_per_channel: 480 };
                    if asrc.capture_frame(&frame).await.is_ok() {
                        ctl_a.audio_frames.fetch_add(1, Ordering::Relaxed);
                    } else {
                        ctl_a.write_errors.fetch_add(1, Ordering::Relaxed);
                    }
                }
            });
            let mut buf: Vec<f32> = Vec::new();
            audio
                .start(
                    std::process::id(),
                    true,
                    Box::new(move |pcm| {
                        buf.extend_from_slice(pcm);
                        // 10 ms (480 samples x 2 ch) chunks, f32 -> i16
                        while buf.len() >= 960 {
                            let chunk: Vec<i16> = buf.drain(..960).map(|v| (v.clamp(-1.0, 1.0) * 32767.0) as i16).collect();
                            let _ = atx.send(chunk);
                        }
                    }),
                    Box::new(|e| eprintln!("audio erro: {e}")),
                )
                .map_err(|e| anyhow!("{e}"))?;
        }

        let scfg = SenderCfg {
            signal: a.signal,
            room: a.room,
            username: a.username,
            drop_turn: !a.keep_turn,
            initial_bps: a.bitrate,
            min_bps: a.min_bitrate,
            max_bps: a.max_bitrate,
            seconds: a.seconds,
            initial_keyframe: !a.no_initial_keyframe,
            cpu_time: common::cpu_time,
        };
        let r = sender::run(scfg, rtc, ctl).await;
        audio.stop();
        cap.stop();
        r
    }
}
