#![cfg(windows)]

use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use vsbl_capture::audio::{LoopbackCapture, CHANNELS, SAMPLE_RATE};
use vsbl_capture::CaptureError;

type ErrLog = Arc<Mutex<Vec<CaptureError>>>;

type FramesCb = Box<dyn FnMut(&[f32]) + Send>;

fn noop_frames() -> FramesCb {
    Box::new(|_| {})
}
fn noop_err() -> Box<dyn FnMut(CaptureError) + Send> {
    Box::new(|_| {})
}

/// A long-lived process that makes no sound.
fn spawn_silent_target() -> Child {
    Command::new("ping")
        .args(["-n", "60", "127.0.0.1"])
        .stdout(Stdio::null())
        .spawn()
        .expect("spawn ping")
}

#[test]
fn dead_pid_is_rejected_before_activation() {
    let mut c = LoopbackCapture::new();
    let r = c.start(u32::MAX - 3, true, noop_frames(), noop_err());
    assert_eq!(r, Err(CaptureError::DeadPid(u32::MAX - 3)));
    assert!(!c.is_running());
}

#[test]
fn second_start_on_same_instance_fails() {
    let mut target = spawn_silent_target();
    let mut c = LoopbackCapture::new();
    c.start(target.id(), true, noop_frames(), noop_err()).expect("first start");
    let second = c.start(target.id(), true, noop_frames(), noop_err());
    assert!(second.is_err());
    c.stop();
    let _ = target.kill();
    let _ = target.wait();
}

#[test]
fn stop_without_start_is_fine() {
    let mut c = LoopbackCapture::new();
    c.stop();
    c.stop();
    assert!(!c.is_running());
}

#[test]
fn killing_target_during_capture_reports_error() {
    let mut target = spawn_silent_target();
    let errors: ErrLog = Arc::default();
    let e2 = errors.clone();
    let mut c = LoopbackCapture::new();
    c.start(
        target.id(),
        true,
        noop_frames(),
        Box::new(move |e| e2.lock().unwrap().push(e)),
    )
    .expect("start");
    std::thread::sleep(Duration::from_millis(1000));
    let pid = target.id();
    target.kill().unwrap();
    let _ = target.wait();
    let deadline = Instant::now() + Duration::from_secs(5);
    while errors.lock().unwrap().is_empty() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    c.stop();
    let errs = errors.lock().unwrap();
    assert!(!errs.is_empty(), "on_error was not called after target died");
    assert!(
        errs.contains(&CaptureError::DeadPid(pid)),
        "unexpected errors: {errs:?}"
    );
}

fn write_quiet_tone_wav(path: &std::path::Path) {
    // 3 s, 440 Hz, amplitude ~3% of full scale, 48 kHz mono 16-bit.
    let rate = 48_000u32;
    let n = rate * 3;
    let mut data = Vec::with_capacity(n as usize * 2);
    for i in 0..n {
        let s = (f64::sin(2.0 * std::f64::consts::PI * 440.0 * i as f64 / rate as f64) * 1000.0)
            as i16;
        data.extend_from_slice(&s.to_le_bytes());
    }
    let mut w = Vec::new();
    w.extend_from_slice(b"RIFF");
    w.extend_from_slice(&(36 + data.len() as u32).to_le_bytes());
    w.extend_from_slice(b"WAVEfmt ");
    w.extend_from_slice(&16u32.to_le_bytes());
    w.extend_from_slice(&1u16.to_le_bytes());
    w.extend_from_slice(&1u16.to_le_bytes());
    w.extend_from_slice(&rate.to_le_bytes());
    w.extend_from_slice(&(rate * 2).to_le_bytes());
    w.extend_from_slice(&2u16.to_le_bytes());
    w.extend_from_slice(&16u16.to_le_bytes());
    w.extend_from_slice(b"data");
    w.extend_from_slice(&(data.len() as u32).to_le_bytes());
    w.extend_from_slice(&data);
    std::fs::write(path, w).unwrap();
}

/// Plays an audible (quiet, ~2 s) tone, so ignored by default.
/// Run with: cargo test -p vsbl-capture --test audio_windows -- --ignored
#[test]
#[ignore = "toca um tom audível (curto e baixo) e exige sessão de áudio; rode com --ignored"]
fn include_mode_captures_tone_from_other_process() {
    let wav = std::env::temp_dir().join("vsbl_test_tone.wav");
    write_quiet_tone_wav(&wav);
    let mut player = Command::new("powershell")
        .args([
            "-NoProfile",
            "-Command",
            &format!("(New-Object Media.SoundPlayer '{}').PlaySync()", wav.display()),
        ])
        .stdout(Stdio::null())
        .spawn()
        .expect("spawn powershell");

    let frames = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(Mutex::new(0f32));
    let (f2, p2) = (frames.clone(), peak.clone());
    let mut c = LoopbackCapture::new();
    c.start(
        player.id(),
        false, // include: capture only the tone player
        Box::new(move |s| {
            f2.fetch_add(s.len() / CHANNELS as usize, Ordering::SeqCst);
            let m = s.iter().fold(0f32, |a, v| a.max(v.abs()));
            let mut g = p2.lock().unwrap();
            if m > *g {
                *g = m;
            }
        }),
        noop_err(),
    )
    .expect("start");
    std::thread::sleep(Duration::from_millis(2200));
    c.stop();
    let _ = player.kill();
    let _ = player.wait();
    let got = frames.load(Ordering::SeqCst);
    assert!(got >= SAMPLE_RATE as usize, "only {got} frames");
    assert!(*peak.lock().unwrap() > 0.0, "all-zero audio");
}
