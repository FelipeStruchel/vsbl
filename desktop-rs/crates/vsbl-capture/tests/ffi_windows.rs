#![cfg(windows)]

use libloading::{Library, Symbol};
use std::ffi::{c_char, c_void, CStr};
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use windows::Win32::System::Diagnostics::ToolHelp::*;
use windows::Win32::System::Threading::GetCurrentProcessId;

#[repr(C)]
struct Config {
    struct_size: u32,
    source_kind: i32,
    source_id: i64,
    fps: u32,
    bitrate_bps: u32,
    audio_mode: i32,
    audio_pid: u32,
    on_video: Option<unsafe extern "C" fn(*mut c_void, *const u8, usize, i32, u64)>,
    on_audio: Option<unsafe extern "C" fn(*mut c_void, *const u8, usize, u64)>,
    on_error: Option<unsafe extern "C" fn(*mut c_void, *const c_char)>,
    user: *mut c_void,
}

#[derive(Default)]
struct Counters {
    video: AtomicUsize,
    keys: AtomicUsize,
    audio: AtomicUsize,
    errors: AtomicUsize,
}

unsafe extern "C" fn on_video(u: *mut c_void, d: *const u8, len: usize, key: i32, _pts: u64) {
    let c = &*(u as *const Counters);
    assert!(!d.is_null() && len > 4);
    c.video.fetch_add(1, Ordering::SeqCst);
    if key != 0 {
        c.keys.fetch_add(1, Ordering::SeqCst);
    }
}
unsafe extern "C" fn on_audio(u: *mut c_void, _d: *const u8, len: usize, _pts: u64) {
    let c = &*(u as *const Counters);
    assert!(len > 0 && len < 1300);
    c.audio.fetch_add(1, Ordering::SeqCst);
}
unsafe extern "C" fn on_error(u: *mut c_void, m: *const c_char) {
    let c = &*(u as *const Counters);
    eprintln!("ffi error cb: {}", CStr::from_ptr(m).to_string_lossy());
    c.errors.fetch_add(1, Ordering::SeqCst);
}

fn thread_count() -> usize {
    let pid = unsafe { GetCurrentProcessId() };
    let mut n = 0;
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0).unwrap();
        let mut e = THREADENTRY32 { dwSize: std::mem::size_of::<THREADENTRY32>() as u32, ..Default::default() };
        if Thread32First(snap, &mut e).is_ok() {
            loop {
                if e.th32OwnerProcessID == pid {
                    n += 1;
                }
                if Thread32Next(snap, &mut e).is_err() {
                    break;
                }
            }
        }
        let _ = windows::Win32::Foundation::CloseHandle(snap);
    }
    n
}

/// Thread count once exited threads have been reaped (minimum over a short window).
fn settled_thread_count() -> usize {
    std::thread::sleep(Duration::from_millis(500));
    (0..5)
        .map(|_| {
            std::thread::sleep(Duration::from_millis(100));
            thread_count()
        })
        .min()
        .unwrap()
}

fn build_dll() -> PathBuf {
    // The test exe lives somewhere under <target>/<profile>/ (layout varies with cargo's build-dir).
    let profile_dir = std::env::current_exe()
        .unwrap()
        .ancestors()
        .find(|p| matches!(p.file_name().and_then(|n| n.to_str()), Some("debug" | "release")))
        .expect("profile dir")
        .to_path_buf();
    let mut cmd = Command::new(std::env::var("CARGO").unwrap_or_else(|_| "cargo".into()));
    cmd.args(["build", "-p", "vsbl-capture"]);
    if profile_dir.file_name().unwrap() == "release" {
        cmd.arg("--release");
    }
    assert!(cmd.status().unwrap().success(), "cargo build of the cdylib failed");
    let dll = profile_dir.join("vsbl_capture.dll");
    assert!(dll.exists(), "{dll:?}");
    dll
}

#[test]
fn dll_start_stop_without_leaking_threads() {
    let dll = build_dll();
    unsafe {
        let lib = Library::new(&dll).expect("load dll");
        let version: Symbol<unsafe extern "C" fn() -> *const c_char> = lib.get(b"vsbl_capture_version\0").unwrap();
        let free: Symbol<unsafe extern "C" fn(*mut c_char)> = lib.get(b"vsbl_capture_free_string\0").unwrap();
        let start: Symbol<unsafe extern "C" fn(*const Config, *mut *mut c_char) -> *mut c_void> =
            lib.get(b"vsbl_capture_start\0").unwrap();
        let stop: Symbol<unsafe extern "C" fn(*mut c_void)> = lib.get(b"vsbl_capture_stop\0").unwrap();
        let keyframe: Symbol<unsafe extern "C" fn(*mut c_void)> = lib.get(b"vsbl_capture_request_keyframe\0").unwrap();

        let v = CStr::from_ptr(version()).to_str().unwrap();
        assert!(v.split('.').count() == 3, "version {v}");

        // Error paths: null config, bad source, bad fps.
        let mut err: *mut c_char = std::ptr::null_mut();
        assert!(start(std::ptr::null(), &mut err).is_null());
        assert!(!err.is_null());
        free(err);
        let counters = Counters::default();
        let mut cfg = Config {
            struct_size: std::mem::size_of::<Config>() as u32,
            source_kind: 7,
            source_id: 0,
            fps: 30,
            bitrate_bps: 4_000_000,
            audio_mode: 2,
            audio_pid: GetCurrentProcessId(),
            on_video: Some(on_video),
            on_audio: Some(on_audio),
            on_error: Some(on_error),
            user: &counters as *const Counters as *mut c_void,
        };
        err = std::ptr::null_mut();
        assert!(start(&cfg, &mut err).is_null());
        assert!(!err.is_null());
        println!("bad source error: {}", CStr::from_ptr(err).to_string_lossy());
        free(err);
        cfg.source_kind = 0;
        cfg.fps = 0;
        err = std::ptr::null_mut();
        assert!(start(&cfg, &mut err).is_null() && !err.is_null());
        free(err);
        cfg.fps = 30;

        // Real runs. The first one is a warm-up: GPU drivers, Media Foundation and WinRT start
        // process-wide worker threads that live on by design. Every later run must leave the
        // thread count exactly where the warm-up left it, i.e. start/stop leaks nothing.
        let mut baseline = 0;
        for run in 0..4 {
            if run == 1 {
                baseline = settled_thread_count();
            }
            err = std::ptr::null_mut();
            let s = start(&cfg, &mut err);
            assert!(!s.is_null(), "start failed: {}", if err.is_null() { "?".into() } else { CStr::from_ptr(err).to_string_lossy().into_owned() });
            assert!(err.is_null());
            std::thread::sleep(Duration::from_millis(300));
            keyframe(s);
            std::thread::sleep(Duration::from_millis(1000));
            stop(s);
            let (v, a) = (counters.video.load(Ordering::SeqCst), counters.audio.load(Ordering::SeqCst));
            std::thread::sleep(Duration::from_millis(300));
            assert_eq!(v, counters.video.load(Ordering::SeqCst), "video callback after stop");
            assert_eq!(a, counters.audio.load(Ordering::SeqCst), "audio callback after stop");
        }
        println!(
            "video={} keys={} audio={} errors={}",
            counters.video.load(Ordering::SeqCst),
            counters.keys.load(Ordering::SeqCst),
            counters.audio.load(Ordering::SeqCst),
            counters.errors.load(Ordering::SeqCst)
        );
        assert!(counters.video.load(Ordering::SeqCst) > 0, "no video units");
        assert!(counters.keys.load(Ordering::SeqCst) > 0, "no keyframe");
        assert!(counters.audio.load(Ordering::SeqCst) > 20, "no audio packets");
        // Give the OS a moment to reap exited threads.
        let after = settled_thread_count();
        assert!(after <= baseline, "threads leaked: baseline {baseline}, after {after}");
        stop(std::ptr::null_mut());
    }
}
