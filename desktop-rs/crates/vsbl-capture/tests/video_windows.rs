#![cfg(windows)]

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use vsbl_capture::video::{list_sources, qpc_now_us, CaptureSource, VideoCapture, VideoFrame};

#[test]
fn lists_at_least_one_monitor() {
    let s = list_sources();
    let mon: Vec<_> = s.iter().filter(|i| matches!(i.source, CaptureSource::Monitor(_))).collect();
    assert!(!mon.is_empty());
    assert!(mon[0].width > 0 && mon[0].height > 0);
}

#[test]
fn primary_monitor_30fps_is_steady() {
    type FrameLog = Arc<Mutex<Vec<(Instant, u64, u32, u32)>>>;
    let frames: FrameLog = Arc::new(Mutex::new(vec![]));
    let f2 = frames.clone();
    let before = qpc_now_us();
    let cap = VideoCapture::start(
        CaptureSource::Monitor(0),
        30,
        Box::new(move |f: VideoFrame| {
            f2.lock().unwrap().push((Instant::now(), f.qpc_us, f.width, f.height));
        }),
    )
    .expect("start capture (needs an interactive desktop)");
    std::thread::sleep(Duration::from_secs(2));
    cap.stop();
    let after = qpc_now_us();
    let v = frames.lock().unwrap();
    assert!((50..=62).contains(&v.len()), "frames={}", v.len());
    let mut gaps: Vec<f64> = v.windows(2).map(|w| (w[1].0 - w[0].0).as_secs_f64() * 1000.0).collect();
    gaps.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let p99 = gaps[((gaps.len() as f64 * 0.99).ceil() as usize).saturating_sub(1).min(gaps.len() - 1)];
    println!("frames={} p99={p99:.1}ms max={:.1}ms", v.len(), gaps.last().unwrap());
    assert!(p99 <= 50.0, "p99 gap {p99} ms");
    // qpc_us is a real capture time on the qpc_now_us() timebase.
    for (_, q, w, h) in v.iter() {
        assert!(*q + 1_000_000 >= before && *q <= after, "qpc_us {q} outside [{before},{after}]");
        assert!(*w > 0 && *h > 0);
    }
}

#[test]
fn stop_ends_callbacks() {
    let n = Arc::new(AtomicUsize::new(0));
    let n2 = n.clone();
    let cap = VideoCapture::start(
        CaptureSource::Monitor(0),
        30,
        Box::new(move |_| {
            n2.fetch_add(1, Ordering::SeqCst);
        }),
    )
    .expect("start");
    std::thread::sleep(Duration::from_millis(500));
    cap.stop();
    let at_stop = n.load(Ordering::SeqCst);
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(n.load(Ordering::SeqCst), at_stop);
}

#[test]
fn nonexistent_source_is_err_not_panic() {
    assert!(VideoCapture::start(CaptureSource::Monitor(9999), 30, Box::new(|_| {})).is_err());
    assert!(VideoCapture::start(CaptureSource::Window(0x1234_5678), 30, Box::new(|_| {})).is_err());
    assert!(VideoCapture::start(CaptureSource::Monitor(0), 0, Box::new(|_| {})).is_err());
}
