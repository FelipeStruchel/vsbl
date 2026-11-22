//! Task 13 e2e host: the real capture + encoder (vsbl-capture) -> `PeerHub` over `LibwebrtcEngine` ->
//! the real signaling server -> a real web viewer. Same CLI/stdout contract as the 9b spike so
//! `tools/baseline/viewer-e2e.mjs --spike-exe <this>` drives it unchanged:
//!
//!   vsbl-rtc-e2e --signal http://localhost:8080 --room <slug> [--fps 30] [--width 1920 --height 1080]
//!                [--bitrate 8000000] [--window <title>|--monitor N] [--seconds N] [--no-audio]
//!
//! Prints `READY` once sharing is announced, a per-second CSV (`t_s,...`), and `METRICS_OK`/`METRICS_FAIL`
//! (rtt_ms and fps from `PeerHub::metrics_all()` within 3 s of the first peer connecting).
//! Counters/timings only; screen content is never logged or stored.
#[cfg(not(windows))]
fn main() {
    eprintln!("vsbl-rtc-e2e only runs on Windows (native capture)");
    std::process::exit(2);
}

#[cfg(windows)]
fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("tokio");
    let code = match rt.block_on(win::run()) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("erro: {e}");
            1
        }
    };
    std::process::exit(code); // capture threads / reactors: do not wait for them
}

#[cfg(windows)]
mod win {
    use serde_json::Value;
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use tokio::sync::mpsc;
    use vsbl_capture::audio::LoopbackCapture;
    use vsbl_capture::encoder::{select_encoder, EncodedUnit, EncoderConfig};
    use vsbl_capture::video::{list_sources, CaptureSource, VideoCapture};
    use vsbl_rtc::engine_libwebrtc::{LibwebrtcConfig, LibwebrtcEngine};
    use vsbl_rtc::{ConnState, PeerEvent, PeerHub};
    use vsbl_signaling::{SignalingClient, SignalingEvent};

    type Res<T> = Result<T, Box<dyn std::error::Error>>;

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
        seconds: u64,
        no_audio: bool,
    }

    fn parse() -> Res<Args> {
        let mut a = Args { signal: "http://localhost:8080".into(), room: String::new(), username: "rtc-e2e".into(), monitor: 0, window: None, fps: 30, width: 1920, height: 1080, bitrate: 8_000_000, seconds: 0, no_audio: false };
        let mut it = std::env::args().skip(1);
        while let Some(k) = it.next() {
            let mut val = |n: &str| it.next().ok_or(format!("{n} precisa de valor"));
            match k.as_str() {
                "--signal" => a.signal = val(&k)?,
                "--room" => a.room = val(&k)?,
                "--username" => a.username = val(&k)?,
                "--window" => a.window = Some(val(&k)?.to_lowercase()),
                "--monitor" => a.monitor = val(&k)?.parse()?,
                "--fps" => a.fps = val(&k)?.parse()?,
                "--width" => a.width = val(&k)?.parse()?,
                "--height" => a.height = val(&k)?.parse()?,
                "--bitrate" => a.bitrate = val(&k)?.parse()?,
                "--seconds" => a.seconds = val(&k)?.parse()?,
                "--no-audio" => a.no_audio = true,
                "--no-initial-keyframe" | "--trace" => {} // accepted for harness compatibility
                _ => return Err(format!("argumento desconhecido: {k}").into()),
            }
        }
        if a.room.is_empty() {
            return Err("--room obrigatorio".into());
        }
        Ok(a)
    }

    #[derive(Default)]
    struct Ctl {
        want_key: AtomicBool,
        want_bps: AtomicU32,
        frames: AtomicU64,
        bytes: AtomicU64,
        keyframes: AtomicU64,
        kf_requests: AtomicU64,
    }

    pub async fn run() -> Res<i32> {
        let a = parse()?;
        let ctl = Arc::new(Ctl::default());
        let cfg = EncoderConfig { width: a.width, height: a.height, fps: a.fps, bitrate_bps: a.bitrate };
        let mut enc = select_encoder(&cfg).map_err(|e| e.to_string())?;
        println!("encoder: kind={:?} name={}", enc.kind(), enc.name());
        println!("config: {}x{}@{} bitrate={} room={}", a.width, a.height, a.fps, a.bitrate, a.room);

        let engine = Arc::new(LibwebrtcEngine::new(LibwebrtcConfig { width: a.width, height: a.height, initial_bps: a.bitrate, ..Default::default() })?);

        let source = match &a.window {
            Some(t) => {
                let s = list_sources().into_iter().find(|s| s.title.to_lowercase().contains(t.as_str())).ok_or(format!("nenhuma janela com titulo contendo '{t}'"))?;
                println!("capture: window '{}' {}x{}", s.title, s.width, s.height);
                s.source
            }
            None => CaptureSource::Monitor(a.monitor),
        };
        let (unit_tx, mut unit_rx) = mpsc::unbounded_channel::<EncodedUnit>();
        let c2 = ctl.clone();
        let cap = VideoCapture::start(
            source,
            a.fps,
            Box::new(move |frame| {
                if c2.want_key.swap(false, Ordering::SeqCst) {
                    enc.request_keyframe();
                }
                let bps = c2.want_bps.swap(0, Ordering::SeqCst);
                if bps > 0 {
                    println!("bitrate: encoder -> {} kbps", bps / 1000);
                    enc.set_bitrate(bps);
                }
                if let Ok(units) = enc.encode(&frame) {
                    for u in units {
                        let _ = unit_tx.send(u);
                    }
                }
            }),
        )
        .map_err(|e| e.to_string())?;

        let (pcm_tx, mut pcm_rx) = mpsc::unbounded_channel::<Vec<i16>>();
        let mut audio = LoopbackCapture::new();
        if !a.no_audio {
            audio
                .start(
                    std::process::id(),
                    true,
                    Box::new(move |pcm| {
                        let _ = pcm_tx.send(pcm.iter().map(|v| (v.clamp(-1.0, 1.0) * 32767.0) as i16).collect());
                    }),
                    Box::new(|e| eprintln!("audio erro: {e}")),
                )
                .map_err(|e| e.to_string())?;
        }

        let (sig, mut events) = SignalingClient::connect(&a.signal, &format!("rtc-e2e-{}", std::process::id())).await?;
        sig.join_room(&a.room, None, Some(&a.username));
        let sig = Arc::new(sig);
        let mut hub: Option<PeerHub> = None;
        let mut hub_events: Option<mpsc::UnboundedReceiver<(String, PeerEvent)>> = None;
        let connected_at: Mutex<Option<Instant>> = Mutex::new(None);
        let (mut metrics_ok, mut metrics_done) = (false, false);
        let mut last_metrics = (None, None);
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        let mut mtick = tokio::time::interval(Duration::from_millis(250));
        let (mut t_s, mut last_frames, mut last_bytes) = (0u64, 0u64, 0u64);
        let mut started: Option<Instant> = None;
        println!("t_s,frames_s,kbps_out,pli_total,keyframes,enc_target_kbps,write_errors,rtt_ms,metric_fps");

        let result: Res<()> = async {
            loop {
                tokio::select! {
                    Some(ev) = events.recv() => match ev {
                        SignalingEvent::RoomJoined(r) => {
                            let s2 = sig.clone();
                            let mut h = PeerHub::new(engine.clone(), r.ice_servers.clone(), Arc::new(move |to: &str, v: Value| s2.signal(to, v)));
                            hub_events = h.take_events();
                            sig.start_sharing();
                            println!("room-joined: self={} peers={} ice_servers={}", r.self_id, r.peers.len(), r.ice_servers.len());
                            println!("READY");
                            for p in &r.peers { h.offer(&p.id).await?; }
                            hub = Some(h);
                        }
                        SignalingEvent::PeerJoined(p) => { if let Some(h) = hub.as_mut() { println!("peer-joined {}", p.id); h.offer(&p.id).await?; } }
                        SignalingEvent::PeerLeft(p) => { if let Some(h) = hub.as_mut() { h.close(&p.id); println!("peer {} left", p.id); } }
                        SignalingEvent::Signal(m) => { if let Some(h) = hub.as_mut() { h.accept(&m.from, m.data).await?; } }
                        SignalingEvent::Error(e) => return Err(format!("signaling error: {} {}", e.code, e.message).into()),
                        SignalingEvent::Disconnected(why) => return Err(format!("signaling disconnected: {why}").into()),
                        _ => {}
                    },
                    Some((peer, ev)) = async { match hub_events.as_mut() { Some(r) => r.recv().await, None => std::future::pending().await } } => match ev {
                        PeerEvent::State(s) => {
                            println!("peer {peer}: connection state {s:?}");
                            if s == ConnState::Connected {
                                connected_at.lock().unwrap().get_or_insert_with(Instant::now);
                                started.get_or_insert_with(Instant::now);
                            }
                        }
                        PeerEvent::KeyframeRequested => { ctl.kf_requests.fetch_add(1, Ordering::Relaxed); ctl.want_key.store(true, Ordering::SeqCst); }
                        PeerEvent::BitrateTarget(b) => { ctl.want_bps.store(b, Ordering::SeqCst); }
                        _ => {}
                    },
                    Some(u) = unit_rx.recv() => {
                        if let Some(h) = hub.as_mut() {
                            ctl.frames.fetch_add(1, Ordering::Relaxed);
                            ctl.bytes.fetch_add(u.data.len() as u64, Ordering::Relaxed);
                            if u.keyframe { ctl.keyframes.fetch_add(1, Ordering::Relaxed); }
                            h.push_video(&u);
                        }
                    }
                    Some(p) = pcm_rx.recv() => { if let Some(h) = hub.as_mut() { h.push_audio_pcm(&p); } }
                    _ = mtick.tick() => {
                        let at = *connected_at.lock().unwrap();
                        if let (Some(h), Some(at)) = (hub.as_mut(), at) {
                            if !metrics_done {
                                let m = h.metrics_all().await;
                                if let Some(x) = m.values().find(|x| x.rtt_ms.is_some() && x.fps.is_some()) {
                                    println!("METRICS_OK after {} ms: rtt_ms={:?} fps={:?} limitation={:?}", at.elapsed().as_millis(), x.rtt_ms, x.fps, x.limitation);
                                    metrics_ok = true; metrics_done = true;
                                } else if at.elapsed() > Duration::from_secs(3) {
                                    println!("METRICS_FAIL after {} ms: last={:?}", at.elapsed().as_millis(), m);
                                    metrics_done = true;
                                } else if let Some(x) = m.values().next() { last_metrics = (x.rtt_ms, x.fps); }
                            }
                        }
                    }
                    _ = tick.tick() => {
                        t_s += 1;
                        let (f, b) = (ctl.frames.load(Ordering::Relaxed), ctl.bytes.load(Ordering::Relaxed));
                        let (rtt, mfps) = if let Some(h) = hub.as_mut() {
                            let m = h.metrics_all().await;
                            let x = m.values().next().copied().unwrap_or_default();
                            (x.rtt_ms, x.fps)
                        } else { (None, None) };
                        if started.is_some() {
                            println!("{t_s},{},{:.0},{},{},{},{},{},{}", f - last_frames, (b - last_bytes) as f64 * 8.0 / 1000.0, ctl.kf_requests.load(Ordering::Relaxed), ctl.keyframes.load(Ordering::Relaxed),
                                ctl.want_bps.load(Ordering::Relaxed) / 1000, engine.push_errors(), rtt.map_or(-1, |v| v as i64), mfps.map_or(-1, |v| v as i64));
                        }
                        last_frames = f; last_bytes = b;
                        if a.seconds > 0 { if let Some(s) = started { if s.elapsed().as_secs() >= a.seconds { println!("done: {} s since first peer connected", a.seconds); break; } } }
                    }
                }
            }
            Ok(())
        }
        .await;
        let _ = last_metrics;
        if let Some(h) = hub.as_mut() {
            h.close_all();
        }
        audio.stop();
        cap.stop();
        sig.disconnect();
        result?;
        // Not a failure when nobody ever connected (plain host run); a failure when a peer connected but metrics never showed.
        Ok(if connected_at.lock().unwrap().is_some() && !metrics_ok { 3 } else { 0 })
    }
}
