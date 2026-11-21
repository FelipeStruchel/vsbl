//! webrtc-rs transport spike (Task 9, path 2).
//!
//!   rtc-webrtcrs-spike --signal http://localhost:8080 --room <slug> [--fps 30|60] [--seconds N]
//!   rtc-webrtcrs-spike --signal ... --room <slug> --recv     (receive + decode feasibility)
//!
//! Sender: native capture + hardware H.264 (vsbl-capture) -> TrackLocalStaticSample; Opus loopback
//! audio; bitrate steered by GCC/TWCC. Never stores or logs screen contents (counters/timings only).
mod common;
mod recv;
mod sender;
mod signal;
mod trace;

use std::sync::OnceLock;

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
    rtp_ts: sender::RtpTs,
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
        rtp_ts: sender::RtpTs::Capture,
        playout_ext: false,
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
            "--rtp-ts" => {
                a.rtp_ts = match val(&k)?.as_str() {
                    "capture" => sender::RtpTs::Capture,
                    "fixed" => sender::RtpTs::Fixed,
                    "emit" => sender::RtpTs::Emit,
                    o => return Err(format!("--rtp-ts: {o}?")),
                }
            }
            "--playout-ext" => a.playout_ext = true,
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
    use crate::sender::{Control, Media, SenderCfg};
    use anyhow::anyhow;
    use bytes::Bytes;
    use std::sync::atomic::Ordering;
    use std::sync::Arc;
    use tokio::sync::mpsc;
    use vsbl_capture::audio::LoopbackCapture;
    use vsbl_capture::encoder::{select_encoder, EncoderConfig, EncoderKind};
    use vsbl_capture::opus::{OpusEncoder, FRAME_VALUES};
    use vsbl_capture::video::{list_sources, qpc_now_us, CaptureSource, VideoCapture};
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};

    fn ft(f: FILETIME) -> u64 {
        ((f.dwHighDateTime as u64) << 32) | f.dwLowDateTime as u64
    }
    /// Process CPU time (kernel+user), 100 ns units.
    fn cpu_time() -> u64 {
        let (mut c, mut e, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        unsafe {
            let _ = GetProcessTimes(GetCurrentProcess(), &mut c, &mut e, &mut k, &mut u);
        }
        ft(k) + ft(u)
    }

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
        let (tx, rx) = mpsc::unbounded_channel::<Media>();

        // Capture -> encoder runs inside the capture callback; control knobs are polled per frame.
        let (c2, tx2) = (ctl.clone(), tx.clone());
        // `--window <substr>`: capture the (first) window whose title contains it, so the frame size is
        // the window's (e.g. exactly 1920x1080 on a 1440p monitor); default is the monitor.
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
        let cap = VideoCapture::start(
            source,
            a.fps,
            Box::new(move |frame| {
                if c2.want_key.swap(false, Ordering::SeqCst) {
                    enc.request_keyframe();
                }
                let t = c2.target_bps.swap(0, Ordering::SeqCst);
                if t != 0 {
                    enc.set_bitrate(t);
                }
                seq += 1;
                let tracing = trace::on();
                let t_cb = qpc_now_us();
                let t0 = t_cb;
                let res = enc.encode(&frame);
                let t1 = if tracing { qpc_now_us() } else { 0 };
                let mut key = false;
                if let Ok(units) = res {
                    for u in units {
                        key |= u.keyframe;
                        let _ = tx2.send(Media::Video { data: Bytes::from(u.data), pts_us: u.pts_us, key: u.keyframe, seq, emit_us: t_cb });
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
            // Exclude our own process = capture the whole system's audio.
            let mut opus = OpusEncoder::new().map_err(|e| anyhow!("{e}"))?;
            let mut buf: Vec<f32> = Vec::new();
            let tx3 = tx.clone();
            audio
                .start(
                    std::process::id(),
                    true,
                    Box::new(move |pcm| {
                        buf.extend_from_slice(pcm);
                        while buf.len() >= FRAME_VALUES {
                            let chunk: Vec<f32> = buf.drain(..FRAME_VALUES).collect();
                            if let Ok(p) = opus.encode(&chunk) {
                                let _ = tx3.send(Media::Audio(Bytes::from(p)));
                            }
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
            profile_level_id: a.profile_level_id,
            initial_bps: a.bitrate,
            min_bps: a.min_bitrate,
            max_bps: a.max_bitrate,
            fps: a.fps,
            seconds: a.seconds,
            initial_keyframe: !a.no_initial_keyframe,
            cpu_time,
            rtp_ts: a.rtp_ts,
            playout_ext: a.playout_ext,
        };
        let r = sender::run(scfg, ctl, rx).await;
        audio.stop();
        cap.stop();
        r
    }
}
