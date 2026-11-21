//! Capture -> encoder (+ optional audio -> Opus) harness, no network. Prints one line per second.
//! Never stores or logs screen contents; only counters and timings.

#[cfg(not(windows))]
fn main() {
    eprintln!("vsbl-capture-cli só funciona no Windows");
    std::process::exit(2);
}

#[cfg(windows)]
fn main() {
    if let Err(e) = win::run() {
        eprintln!("erro: {e}");
        std::process::exit(1);
    }
}

#[cfg(windows)]
mod win {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use vsbl_capture::audio::LoopbackCapture;
    use vsbl_capture::encoder::{select_encoder, EncoderConfig, EncoderKind};
    use vsbl_capture::opus::{OpusEncoder, FRAME_VALUES};
    use vsbl_capture::process::enumerate_processes;
    use vsbl_capture::video::{qpc_now_us, CaptureSource, VideoCapture};
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};

    struct Args {
        monitor: u32,
        fps: u32,
        width: u32,
        height: u32,
        bitrate: u32,
        seconds: u64,
        exclude_app: Option<String>,
        audio: bool,
    }

    fn parse() -> Result<Args, String> {
        let mut a = Args { monitor: 0, fps: 60, width: 1920, height: 1080, bitrate: 8_000_000, seconds: 10, exclude_app: None, audio: true };
        let mut it = std::env::args().skip(1);
        while let Some(k) = it.next() {
            let mut val = |name: &str| it.next().ok_or(format!("{name} precisa de valor"));
            let num = |s: String, n: &str| s.parse::<u64>().map_err(|_| format!("{n} inválido"));
            match k.as_str() {
                "--monitor" => a.monitor = num(val(&k)?, &k)? as u32,
                "--fps" => a.fps = num(val(&k)?, &k)? as u32,
                "--width" => a.width = num(val(&k)?, &k)? as u32,
                "--height" => a.height = num(val(&k)?, &k)? as u32,
                "--bitrate" => a.bitrate = num(val(&k)?, &k)? as u32,
                "--seconds" => a.seconds = num(val(&k)?, &k)?,
                "--exclude-app" => a.exclude_app = Some(val(&k)?.to_lowercase()),
                "--no-audio" => a.audio = false,
                _ => return Err(format!("argumento desconhecido: {k}")),
            }
        }
        Ok(a)
    }

    fn ft(f: FILETIME) -> u64 {
        ((f.dwHighDateTime as u64) << 32) | f.dwLowDateTime as u64
    }

    /// Process CPU time (kernel+user) in 100 ns units.
    fn cpu_time() -> u64 {
        let (mut c, mut e, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        unsafe {
            let _ = GetProcessTimes(GetCurrentProcess(), &mut c, &mut e, &mut k, &mut u);
        }
        ft(k) + ft(u)
    }

    fn pct(sorted: &[u64], p: f64) -> f64 {
        if sorted.is_empty() {
            return 0.0;
        }
        let i = ((sorted.len() as f64 * p).ceil() as usize).clamp(1, sorted.len()) - 1;
        sorted[i] as f64 / 1000.0
    }

    pub fn run() -> Result<(), String> {
        let a = parse()?;
        let cfg = EncoderConfig { width: a.width, height: a.height, fps: a.fps, bitrate_bps: a.bitrate };
        let mut enc = select_encoder(&cfg).map_err(|e| e.to_string())?;
        let kind = enc.kind();
        let kind_s = match kind {
            EncoderKind::Hardware => "Hardware",
            EncoderKind::Software => "Software",
        };
        let name = enc.name();
        println!("config: monitor={} {}x{}@{} bitrate={} exclude_app={:?}", a.monitor, a.width, a.height, a.fps, a.bitrate, a.exclude_app);
        println!("encoder: kind={kind_s} name={name}");

        let frames = Arc::new(AtomicU64::new(0));
        let encoded = Arc::new(AtomicU64::new(0));
        let enc_bytes = Arc::new(AtomicU64::new(0));
        let enc_errors = Arc::new(AtomicU64::new(0));
        let fresh = Arc::new(AtomicU64::new(0));
        let lat: Arc<Mutex<Vec<u64>>> = Arc::new(Mutex::new(Vec::new()));
        let (f2, e2, b2, er2, l2, fr2) = (frames.clone(), encoded.clone(), enc_bytes.clone(), enc_errors.clone(), lat.clone(), fresh.clone());
        // The pacer re-delivers the newest frame when the screen is static, so its capture
        // timestamp keeps ageing. Latency is only meaningful for frames with a NEW timestamp.
        let mut last_pts = 0u64;
        let cap = VideoCapture::start(
            CaptureSource::Monitor(a.monitor),
            a.fps,
            Box::new(move |frame| {
                f2.fetch_add(1, Ordering::Relaxed);
                let is_fresh = frame.qpc_us != last_pts;
                last_pts = frame.qpc_us;
                if is_fresh {
                    fr2.fetch_add(1, Ordering::Relaxed);
                }
                match enc.encode(&frame) {
                    Ok(units) => {
                        let now = qpc_now_us();
                        for u in units {
                            e2.fetch_add(1, Ordering::Relaxed);
                            b2.fetch_add(u.data.len() as u64, Ordering::Relaxed);
                            if is_fresh {
                                l2.lock().unwrap().push(now.saturating_sub(u.pts_us));
                            }
                        }
                    }
                    Err(_) => {
                        er2.fetch_add(1, Ordering::Relaxed);
                    }
                }
            }),
        )
        .map_err(|e| e.to_string())?;

        // Audio: exclude mode against the target app, or against ourselves (= whole system).
        let a_frames = Arc::new(AtomicU64::new(0)); // opus packets
        let a_nonzero = Arc::new(AtomicU64::new(0)); // callbacks with non-zero amplitude
        let a_peak = Arc::new(AtomicU64::new(0)); // peak * 1e6
        let mut audio = LoopbackCapture::new();
        if a.audio {
            let procs = enumerate_processes();
            let pid = match &a.exclude_app {
                Some(n) => {
                    let exe = if n.ends_with(".exe") { n.clone() } else { format!("{n}.exe") };
                    let m = vsbl_capture::process::find_comms_apps(&procs).into_iter().find(|m| m.exe_name == exe);
                    match m {
                        Some(m) => {
                            println!("audio: excluindo {} (pid {})", m.exe_name, m.pid);
                            m.pid
                        }
                        None => {
                            println!("audio: {exe} NÃO está rodando; usando o próprio processo (captura do sistema inteiro)");
                            std::process::id()
                        }
                    }
                }
                None => std::process::id(),
            };
            let mut opus = OpusEncoder::new().map_err(|e| e.to_string())?;
            let mut buf: Vec<f32> = Vec::new();
            let (af, an, ap) = (a_frames.clone(), a_nonzero.clone(), a_peak.clone());
            audio
                .start(
                    pid,
                    true,
                    Box::new(move |pcm| {
                        let peak = pcm.iter().fold(0f32, |m, s| m.max(s.abs()));
                        if peak > 0.0 {
                            an.fetch_add(1, Ordering::Relaxed);
                            ap.fetch_max((peak * 1e6) as u64, Ordering::Relaxed);
                        }
                        buf.extend_from_slice(pcm);
                        while buf.len() >= FRAME_VALUES {
                            let chunk: Vec<f32> = buf.drain(..FRAME_VALUES).collect();
                            if opus.encode(&chunk).is_ok() {
                                af.fetch_add(1, Ordering::Relaxed);
                            }
                        }
                    }),
                    Box::new(|e| eprintln!("audio erro: {e}")),
                )
                .map_err(|e| e.to_string())?;
        }

        let ncpu = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1) as f64;
        let start = Instant::now();
        let (mut last_t, mut last_cpu, mut last_f, mut last_e) = (start, cpu_time(), 0u64, 0u64);
        let (mut tot_f, mut tot_e) = (0u64, 0u64);
        let mut last_fresh = 0u64;
        println!("t_s,cap_fps,fresh_fps,enc_fps,lat_p50_ms,lat_p95_ms,lat_p99_ms,cpu_pct_core,cpu_pct_total,kbps,audio_pkts,audio_nonzero_cb,audio_peak,encoder");
        for sec in 1..=a.seconds {
            let target = start + Duration::from_secs(sec);
            std::thread::sleep(target.saturating_duration_since(Instant::now()));
            let now = Instant::now();
            let dt = now.duration_since(last_t).as_secs_f64();
            let cpu = cpu_time();
            let cpu_core = (cpu - last_cpu) as f64 / 1e7 / dt * 100.0;
            let (f, e) = (frames.load(Ordering::Relaxed), encoded.load(Ordering::Relaxed));
            let fr = fresh.load(Ordering::Relaxed);
            let mut l = std::mem::take(&mut *lat.lock().unwrap());
            l.sort_unstable();
            let bytes = enc_bytes.swap(0, Ordering::Relaxed);
            println!(
                "{sec},{:.1},{:.1},{:.1},{:.2},{:.2},{:.2},{:.1},{:.1},{:.0},{},{},{:.4},{kind_s}",
                (f - last_f) as f64 / dt,
                (fr - last_fresh) as f64 / dt,
                (e - last_e) as f64 / dt,
                pct(&l, 0.50),
                pct(&l, 0.95),
                pct(&l, 0.99),
                cpu_core,
                cpu_core / ncpu,
                bytes as f64 * 8.0 / dt / 1000.0,
                a_frames.load(Ordering::Relaxed),
                a_nonzero.load(Ordering::Relaxed),
                a_peak.load(Ordering::Relaxed) as f64 / 1e6,
            );
            tot_f += f - last_f;
            tot_e += e - last_e;
            last_t = now;
            last_cpu = cpu;
            last_f = f;
            last_fresh = fr;
            last_e = e;
        }
        audio.stop();
        cap.stop();
        let total = start.elapsed().as_secs_f64();
        println!(
            "summary: seconds={total:.1} avg_cap_fps={:.2} avg_enc_fps={:.2} encode_errors={} kind={kind_s} name={name} logical_cpus={ncpu}",
            tot_f as f64 / total,
            tot_e as f64 / total,
            enc_errors.load(Ordering::Relaxed)
        );
        Ok(())
    }
}
