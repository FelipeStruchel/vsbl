//! `vsbl-headless` (Task 15): a vsbl host without UI. `Session` (signaling + `PeerHub` + capture/encoder)
//! over the real libwebrtc engine; Windows only.
//!
//!   vsbl-headless --signal http://localhost:8080 --room <slug> [--source screen|window] [--monitor N]
//!                 [--window <title substring>] [--exclude-pid PID] [--quality 1080p] [--fps 30]
//!                 [--seconds N] [--username NAME]
//!
//! CLI/stdout are compatible with `tools/baseline/viewer-e2e.mjs --spike-exe` (`--window`, `--fps`,
//! `--width/--height` (mapped to a quality preset), `--bitrate/--no-audio/--no-initial-keyframe/--trace`
//! are accepted; the bitrate is derived from the preset like the real app). stdout: `READY` once live,
//! a CSV (`t_s,frames_s,kbps_out,pli_total,keyframes,enc_target_kbps,write_errors,rtt_ms,metric_fps`,
//! unknown columns are -1), `METRICS peer=... rtt_ms=... fps=... limitation=...` per viewer each second,
//! `PEER-STATE` / `SIGNALING` lines with the time since start.
//!
//! stdin commands (one per line): `switch screen [N]`, `switch window <title substring>` (quality and fps
//! stay as started), `drop-socket`, `status`, `quit`.
//! Replies: `SWITCH-OK <w>x<h>` / `SWITCH-ERR <why>`. Counters/timings only; no screen content is logged.
#[cfg(not(windows))]
fn main() {
    eprintln!("vsbl-headless only runs on Windows (native capture)");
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
    use std::sync::Arc;
    use std::time::{Duration, Instant};
    use tokio::sync::mpsc;
    use vsbl_capture::video::{list_sources, CaptureSource};
    use vsbl_core::quality::{find_quality_preset, QUALITY_PRESETS};
    use vsbl_core::{Session, SessionEvent, ShareOptions, SignalingStatus, SourceSpec};
    use vsbl_rtc::engine_libwebrtc::{LibwebrtcConfig, LibwebrtcEngine};
    use vsbl_rtc::ConnState;

    type Res<T> = Result<T, Box<dyn std::error::Error>>;

    struct Args {
        signal: String,
        room: String,
        username: String,
        source: String,
        monitor: u32,
        window: Option<String>,
        exclude_pid: Option<u32>,
        quality: String,
        fps: u32,
        seconds: u64,
    }

    fn parse() -> Res<Args> {
        let mut a = Args {
            signal: "http://localhost:8080".into(),
            room: String::new(),
            username: "vsbl-headless".into(),
            source: "screen".into(),
            monitor: 0,
            window: None,
            exclude_pid: None,
            quality: "1080p".into(),
            fps: 30,
            seconds: 0,
        };
        let mut it = std::env::args().skip(1);
        while let Some(k) = it.next() {
            let mut val = |n: &str| it.next().ok_or(format!("{n} precisa de valor"));
            match k.as_str() {
                "--signal" => a.signal = val(&k)?,
                "--room" => a.room = val(&k)?,
                "--username" => a.username = val(&k)?,
                "--source" => a.source = val(&k)?,
                "--window" => {
                    a.window = Some(val(&k)?.to_lowercase());
                    a.source = "window".into();
                }
                "--monitor" => a.monitor = val(&k)?.parse()?,
                "--exclude-pid" => a.exclude_pid = Some(val(&k)?.parse()?),
                "--quality" => a.quality = val(&k)?,
                "--fps" => a.fps = val(&k)?.parse()?,
                "--seconds" => a.seconds = val(&k)?.parse()?,
                "--height" => {
                    let h: u32 = val(&k)?.parse()?;
                    if let Some(q) = QUALITY_PRESETS.iter().find(|q| q.height == h) {
                        a.quality = q.id.into();
                    }
                }
                "--width" | "--bitrate" => {
                    val(&k)?;
                }
                "--no-audio" | "--no-initial-keyframe" | "--trace" => {} // harness compatibility
                _ => return Err(format!("argumento desconhecido: {k}").into()),
            }
        }
        if a.room.is_empty() {
            return Err("--room obrigatorio".into());
        }
        Ok(a)
    }

    /// Resolves a source to the capture spec and its size.
    fn resolve(kind: &str, monitor: u32, window: Option<&str>) -> Res<(SourceSpec, u32, u32, String)> {
        let list = list_sources();
        match kind {
            "window" => {
                let t = window.ok_or("--source window precisa de --window <titulo>")?;
                let s = list
                    .into_iter()
                    .find(|s| matches!(s.source, CaptureSource::Window(_)) && s.title.to_lowercase().contains(t))
                    .ok_or(format!("nenhuma janela com titulo contendo '{t}'"))?;
                let CaptureSource::Window(h) = s.source else { unreachable!() };
                Ok((SourceSpec::Window(h), s.width, s.height, format!("window '{}'", s.title)))
            }
            "screen" => {
                let s = list
                    .into_iter()
                    .find(|s| s.source == CaptureSource::Monitor(monitor))
                    .ok_or(format!("monitor {monitor} nao existe"))?;
                Ok((SourceSpec::Monitor(monitor), s.width, s.height, format!("monitor {monitor} '{}'", s.title)))
            }
            other => Err(format!("--source deve ser screen ou window, nao '{other}'").into()),
        }
    }

    pub async fn run() -> Res<i32> {
        let a = parse()?;
        // Process-exclusion audio capture needs Windows 10 build 20348+: fail early and clearly.
        vsbl_capture::platform::ensure_platform_supported()?;
        let t0 = Instant::now();
        let ms = move || t0.elapsed().as_millis();
        let q = find_quality_preset(&a.quality);
        let (spec, sw, sh, what) = resolve(&a.source, a.monitor, a.window.as_deref())?;
        println!("config: {} {}@{} (source {what} {sw}x{sh}) room={}", q.id, q.width, a.fps, a.room);

        let engine = Arc::new(LibwebrtcEngine::new(LibwebrtcConfig { width: sw, height: sh, ..Default::default() })?);
        let session = Session::new(&a.signal, &format!("vsbl-headless-{}", std::process::id()), engine.clone());
        let mut events = session.events();
        session.join(&a.room, None, Some(&a.username));

        // stdin commands (a reader thread; EOF is not a quit so the harness can leave stdin closed).
        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<String>();
        std::thread::spawn(move || {
            let mut l = String::new();
            while std::io::stdin().read_line(&mut l).map(|n| n > 0).unwrap_or(false) {
                let _ = cmd_tx.send(l.trim().to_string());
                l.clear();
            }
        });

        let mut live_started = false;
        let mut connected_at: Option<Instant> = None;
        let (cur_q, cur_fps) = (a.quality.clone(), a.fps);
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        let (mut t_s, mut last_frames, mut last_bps) = (0u64, 0u64, 0u32);
        println!("t_s,frames_s,kbps_out,pli_total,keyframes,enc_target_kbps,write_errors,rtt_ms,metric_fps");
        let mut code = 0;
        let mut last_rtt: (i64, i64) = (-1, -1);
        loop {
            tokio::select! {
                Some(ev) = events.recv() => match ev {
                    SessionEvent::Joined { self_id, is_owner, .. } => {
                        println!("room-joined: self={self_id} owner={is_owner} t={}ms", ms());
                        if !live_started {
                            live_started = true;
                            let opts = ShareOptions { source: spec, exclude_pid: a.exclude_pid, quality_id: a.quality.clone(), fps: a.fps };
                            match session.go_live(opts).await {
                                Ok(()) => println!("READY"),
                                Err(e) => { eprintln!("go_live falhou: {e}"); code = 4; break; }
                            }
                        }
                    }
                    SessionEvent::Signaling(SignalingStatus::Connected) => println!("SIGNALING connected t={}ms", ms()),
                    SessionEvent::Signaling(SignalingStatus::Reconnecting(why)) => println!("SIGNALING reconnecting ({why}) t={}ms", ms()),
                    SessionEvent::PeersChanged(p) => println!("PEERS n={} t={}ms", p.len(), ms()),
                    SessionEvent::PeerState { peer_id, state } => {
                        println!("PEER-STATE {peer_id} {state:?} t={}ms", ms());
                        if state == ConnState::Connected { connected_at.get_or_insert_with(Instant::now); }
                    }
                    SessionEvent::Metrics { peer_id, metrics } => {
                        last_rtt = (metrics.rtt_ms.map_or(-1, i64::from), metrics.fps.map_or(-1, i64::from));
                        println!("METRICS peer={peer_id} rtt_ms={} fps={} limitation={:?}", last_rtt.0, last_rtt.1, metrics.limitation);
                    }
                    SessionEvent::LiveChanged(l) => println!("LIVE {l} t={}ms", ms()),
                    SessionEvent::BitrateApplied(b) => { last_bps = b; println!("bitrate: encoder -> {} kbps", b / 1000); }
                    SessionEvent::MediaFailed { fatal, message } => {
                        eprintln!("MEDIA-FAILED fatal={fatal} {message}");
                        if fatal { code = 6; break; }
                    }
                    SessionEvent::Error { code: c, message } => { eprintln!("session error: {c} {message}"); if c == "password-required" || c == "password-incorrect" { code = 5; break; } }
                },
                Some(line) = cmd_rx.recv() => {
                    let w: Vec<&str> = line.split_whitespace().collect();
                    match w.as_slice() {
                        ["quit"] => break,
                        ["drop-socket"] => { session.drop_socket_for_test(); println!("DROP-SOCKET t={}ms", ms()); }
                        ["status"] => println!("STATUS live={} signaling={} peers={} engine_connected={} t={}ms", session.is_live(), session.is_signaling_connected(), session.peers().len(), engine.connected_peers(), ms()),
                        ["switch", kind, rest @ ..] => {
                            let (title, mon) = if *kind == "window" { (Some(rest.join(" ").to_lowercase()), 0) } else { (None, rest.first().and_then(|s| s.parse().ok()).unwrap_or(0)) };
                            match resolve(kind, mon, title.as_deref()) {
                                Ok((spec, w, h, what)) => {
                                    engine.set_resolution(w, h);
                                    match session.switch_source(spec, &cur_q, cur_fps).await {
                                        Ok(()) => println!("SWITCH-OK {w}x{h} ({what}) t={}ms", ms()),
                                        Err(e) => println!("SWITCH-ERR {e}"),
                                    }
                                }
                                Err(e) => println!("SWITCH-ERR {e}"),
                            }
                        }
                        _ => println!("unknown command: {line}"),
                    }
                }
                _ = tick.tick() => {
                    t_s += 1;
                    let f = engine.frames_pushed();
                    if connected_at.is_some() {
                        println!("{t_s},{},-1,-1,-1,{},{},{},{}", f - last_frames, last_bps / 1000, engine.push_errors(), last_rtt.0, last_rtt.1);
                    }
                    last_frames = f;
                    if a.seconds > 0 { if let Some(s) = connected_at { if s.elapsed().as_secs() >= a.seconds { println!("done: {} s since first peer connected", a.seconds); break; } } }
                }
            }
        }
        session.shutdown().await;
        Ok(code)
    }
}
