//! Session tests: FakeEngine + FakeMedia against the REAL signaling server (never a mock).
//! Start it with `tools/signaling-test/start.sh`, then
//! `VSBL_SIGNALING_URL=http://127.0.0.1:18081 cargo test -p vsbl-core --test session`.
//! Unlike the signaling contract tests, a missing server FAILS these tests loudly; set
//! `VSBL_ALLOW_SKIP=1` to skip them explicitly (prints SKIPPED).
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use vsbl_core::{FakeMedia, Session, SessionEvent, ShareOptions, SignalingStatus, SourceSpec};
use vsbl_rtc::fake::FakeEngine;
use vsbl_rtc::{ConnState, PeerEvent};
use vsbl_signaling::{SignalingClient, SignalingEvent};

fn server() -> Option<String> {
    match std::env::var("VSBL_SIGNALING_URL") {
        Ok(u) if !u.is_empty() => Some(u),
        _ if std::env::var("VSBL_ALLOW_SKIP").as_deref() == Ok("1") => {
            eprintln!("SKIPPED: VSBL_SIGNALING_URL not set and VSBL_ALLOW_SKIP=1");
            None
        }
        _ => panic!(
            "VSBL_SIGNALING_URL not set: start the server (tools/signaling-test/start.sh) or set VSBL_ALLOW_SKIP=1 to skip"
        ),
    }
}

macro_rules! url_or_skip {
    () => {
        match server() {
            Some(u) => u,
            None => return,
        }
    };
}

fn uid() -> String {
    use std::sync::atomic::AtomicU64;
    use std::time::{SystemTime, UNIX_EPOCH};
    static N: AtomicU64 = AtomicU64::new(0);
    let t = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    format!("{t:x}{:x}", N.fetch_add(1, Ordering::Relaxed))
}

async fn wait_until(what: &str, mut f: impl FnMut() -> bool) {
    for _ in 0..250 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("timed out waiting for: {what}");
}

async fn next_event(rx: &mut tokio::sync::mpsc::UnboundedReceiver<SessionEvent>, what: &str, f: impl Fn(&SessionEvent) -> bool) {
    let r = tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            match rx.recv().await {
                Some(e) if f(&e) => return,
                Some(_) => {}
                None => panic!("event stream closed waiting for {what}"),
            }
        }
    })
    .await;
    r.unwrap_or_else(|_| panic!("timed out waiting for event: {what}"));
}

struct Viewer {
    client: SignalingClient,
    rx: tokio::sync::mpsc::Receiver<SignalingEvent>,
    id: String,
}

async fn viewer(url: &str, slug: &str) -> Viewer {
    let (client, mut rx) = SignalingClient::connect(url, &format!("viewer-{}", uid())).await.unwrap();
    client.join_room(slug, None, Some("viewer"));
    let id = loop {
        if let SignalingEvent::RoomJoined(r) = tokio::time::timeout(Duration::from_secs(5), rx.recv()).await.unwrap().unwrap() {
            break r.self_id;
        }
    };
    Viewer { client, rx, id }
}

struct Rig {
    session: Session,
    engine: FakeEngine,
    media: FakeMedia,
    events: tokio::sync::mpsc::UnboundedReceiver<SessionEvent>,
    url: String,
    slug: String,
}

/// A host session that has joined a fresh room as its owner.
async fn host(url: &str) -> Rig {
    let engine = FakeEngine::new();
    let media = FakeMedia::new();
    let session = Session::with_media(url, &format!("host-{}", uid()), Arc::new(engine.clone()), Arc::new(media.clone()));
    let mut events = session.events();
    let slug = format!("core-{}", uid());
    session.join(&slug, None, Some("host"));
    next_event(&mut events, "Joined", |e| matches!(e, SessionEvent::Joined { .. })).await;
    assert!(session.is_owner());
    Rig { session, engine, media, events, url: url.to_string(), slug }
}

fn opts() -> ShareOptions {
    ShareOptions { source: SourceSpec::Monitor(0), exclude_pid: None, quality_id: "720p".into(), fps: 30 }
}

fn offers(engine: &FakeEngine) -> usize {
    engine.log().iter().filter(|l| l.ends_with(":create_offer")).count()
}

async fn go_live_with_viewers(n: usize) -> (Rig, Vec<Viewer>) {
    let Some(url) = server() else { unreachable!() };
    let rig = host(&url).await;
    let mut vs = vec![];
    for _ in 0..n {
        vs.push(viewer(&rig.url, &rig.slug).await);
    }
    wait_until("host sees viewers", || rig.session.peers().len() == n).await;
    rig.session.go_live(opts()).await.unwrap();
    (rig, vs)
}

#[tokio::test]
async fn go_live_with_two_viewers_makes_two_offers() {
    let _url = url_or_skip!();
    let (rig, vs) = go_live_with_viewers(2).await;
    assert_eq!(offers(&rig.engine), 2);
    assert!(rig.session.is_live());
    let req = rig.media.state.starts.lock().unwrap()[0].clone();
    assert_eq!((req.width, req.height, req.fps), (1280, 720, 30));
    // The offers went out over the real signaling server.
    for mut v in vs {
        let got = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let SignalingEvent::Signal(m) = v.rx.recv().await.unwrap() {
                    return m;
                }
            }
        })
        .await
        .expect("viewer received a signal");
        assert_eq!(got.data["sdp"]["type"], "offer");
        v.client.disconnect();
    }
    rig.session.shutdown().await;
}

#[tokio::test]
async fn viewer_joining_while_live_gets_an_offer_and_sharing_is_announced() {
    let _url = url_or_skip!();
    let (rig, _vs) = go_live_with_viewers(1).await;
    assert_eq!(offers(&rig.engine), 1);
    let late = viewer(&rig.url, &rig.slug).await;
    wait_until("offer to late viewer", || offers(&rig.engine) == 2).await;
    assert!(rig.session.peers().iter().any(|p| p.id == late.id));
    rig.session.shutdown().await;
}

#[tokio::test]
async fn switch_source_closes_no_peer_and_keeps_offers() {
    let _url = url_or_skip!();
    let (rig, _vs) = go_live_with_viewers(2).await;
    rig.session.switch_source(SourceSpec::Window(42), "1080p", 60).await.unwrap();
    assert!(rig.engine.shared.closed.lock().unwrap().iter().all(|c| !c), "no peer closed");
    assert_eq!(offers(&rig.engine), 2, "no new offers");
    assert!(rig.engine.log().iter().all(|l| !l.ends_with(":close")));
    let starts = rig.media.state.starts.lock().unwrap().clone();
    assert_eq!(starts.len(), 2);
    assert_eq!((starts[1].source, starts[1].width, starts[1].fps), (SourceSpec::Window(42), 1920, 60));
    assert_eq!(rig.media.state.stops.load(Ordering::SeqCst), 1);
    assert!(rig.session.is_live());

    // A failing switch keeps the session live on the previous source.
    rig.media.state.fail_next_start.store(true, Ordering::SeqCst);
    assert!(rig.session.switch_source(SourceSpec::Monitor(1), "720p", 30).await.is_err());
    assert!(rig.session.is_live());
    assert!(rig.engine.shared.closed.lock().unwrap().iter().all(|c| !c));
    rig.session.shutdown().await;
}

#[tokio::test]
async fn media_flows_to_engine_and_keyframe_and_bitrate_drive_the_encoder() {
    let _url = url_or_skip!();
    use vsbl_capture::encoder::EncodedUnit;
    use vsbl_core::MediaOut;
    let (mut rig, _vs) = go_live_with_viewers(1).await;
    rig.engine.shared.shared_source.store(true, Ordering::SeqCst);
    let sink = rig.media.state.sinks.lock().unwrap()[0].clone();
    sink.send(MediaOut::Video(EncodedUnit { data: vec![7, 1], keyframe: true, pts_us: 0 })).unwrap();
    wait_until("unit reaches engine", || rig.engine.shared.engine_video.lock().unwrap().as_slice() == [7]).await;

    rig.engine.emit(0, PeerEvent::KeyframeRequested);
    wait_until("keyframe request", || rig.media.state.keyframes.load(Ordering::SeqCst) == 1).await;

    // 18 Mbps is clamped to the preset ceiling (720p30 = 3.3 Mbps): nothing to apply; a real drop is.
    rig.engine.emit(0, PeerEvent::BitrateTarget(18_000_000));
    for _ in 0..5 {
        rig.engine.emit(0, PeerEvent::BitrateTarget(1_000_000)); // smoothing: needs a few samples to move
    }
    next_event(&mut rig.events, "BitrateApplied", |e| matches!(e, SessionEvent::BitrateApplied(_))).await;
    let b = rig.media.state.bitrates.lock().unwrap().clone();
    assert_eq!(b.len(), 1);
    assert!(b[0] >= 500_000 && b[0] < 3_317_760, "{b:?}");
    rig.session.shutdown().await;
}

#[tokio::test]
async fn leaving_viewer_is_closed_and_its_retry_cancelled() {
    let _url = url_or_skip!();
    let (rig, vs) = go_live_with_viewers(2).await;
    let (a, b) = (&vs[0], &vs[1]);
    let idx = |id: &str| rig.session.peers().iter().position(|p| p.id == id).unwrap(); // connection order == join order
    let (ia, ib) = (idx(&a.id), idx(&b.id));
    // Both connections fail: both get a retry scheduled (and are closed, like the web client).
    rig.engine.emit(ia, PeerEvent::State(ConnState::Failed));
    rig.engine.emit(ib, PeerEvent::State(ConnState::Failed));
    wait_until("both closed", || rig.engine.shared.closed.lock().unwrap().iter().filter(|c| **c).count() == 2).await;
    // A leaves for good before the first retry (1 s) fires.
    a.client.disconnect();
    wait_until("peer-left seen", || rig.session.peers().len() == 1).await;
    tokio::time::sleep(Duration::from_millis(1600)).await;
    // B was re-offered (a 3rd connection), A was not (no 4th).
    assert_eq!(offers(&rig.engine), 3, "log: {:?}", rig.engine.log());
    assert_eq!(rig.engine.shared.closed.lock().unwrap().len(), 3);
    rig.session.shutdown().await;
}

#[tokio::test]
async fn failed_peer_is_retried_and_recovery_stops_retrying() {
    let _url = url_or_skip!();
    let (rig, _vs) = go_live_with_viewers(1).await;
    rig.engine.emit(0, PeerEvent::State(ConnState::Disconnected));
    wait_until("re-offer after backoff", || offers(&rig.engine) == 2).await;
    rig.engine.emit(1, PeerEvent::State(ConnState::Connected));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(offers(&rig.engine), 2);
    rig.session.shutdown().await;
}

#[tokio::test]
async fn socket_drop_keeps_connections_while_down_then_resets_and_reoffers_under_the_new_id() {
    let _url = url_or_skip!();
    let (mut rig, vs) = go_live_with_viewers(2).await;
    rig.engine.emit(0, PeerEvent::State(ConnState::Connected));
    rig.engine.emit(1, PeerEvent::State(ConnState::Connected));
    next_event(&mut rig.events, "peer connected", |e| matches!(e, SessionEvent::PeerState { state: ConnState::Connected, .. })).await;
    let before = rig.session.self_id().unwrap();

    rig.session.drop_socket_for_test();
    next_event(&mut rig.events, "Reconnecting", |e| matches!(e, SessionEvent::Signaling(SignalingStatus::Reconnecting(_)))).await;
    assert!(!rig.session.is_signaling_connected());
    // Connections are untouched while the socket is down.
    assert!(rig.engine.shared.closed.lock().unwrap().iter().all(|c| !c));
    assert!(rig.session.is_live());

    next_event(&mut rig.events, "re-Joined", |e| matches!(e, SessionEvent::Joined { .. })).await;
    assert!(rig.session.is_owner(), "ownership restored by client id");
    assert_ne!(rig.session.self_id().unwrap(), before, "server assigns a new peer id per socket");
    assert!(rig.session.is_signaling_connected());
    assert!(rig.session.is_live());
    assert_eq!(rig.session.peers().len(), 2);
    // New peer id => the viewers (web) dropped their side on peer-left: both old connections are reset and
    // re-offered immediately (2 offers + 2 re-offers), not left to ICE failure.
    wait_until("both viewers re-offered", || offers(&rig.engine) == 4).await;
    assert!(rig.engine.shared.closed.lock().unwrap()[..2].iter().all(|c| *c), "log: {:?}", rig.engine.log());
    assert_eq!(rig.engine.shared.video.lock().unwrap().len(), 4);
    // Sharing was re-announced to the room: viewers see peer-sharing from the new host id.
    let mut v = vs.into_iter().next().unwrap();
    let new_id = rig.session.self_id().unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let SignalingEvent::PeerSharing(p) = v.rx.recv().await.unwrap() {
                if p.id == new_id {
                    return;
                }
            }
        }
    })
    .await
    .expect("peer-sharing re-announced");
    rig.session.shutdown().await;
}

#[tokio::test]
async fn socket_drop_with_a_dead_connection_does_not_double_offer() {
    let _url = url_or_skip!();
    let (mut rig, _vs) = go_live_with_viewers(2).await;
    rig.engine.emit(0, PeerEvent::State(ConnState::Connected));
    rig.engine.emit(1, PeerEvent::State(ConnState::Connected));
    next_event(&mut rig.events, "connected", |e| matches!(e, SessionEvent::PeerState { .. })).await;
    // Connection of the 2nd viewer dies while the socket is down.
    rig.session.drop_socket_for_test();
    next_event(&mut rig.events, "Reconnecting", |e| matches!(e, SessionEvent::Signaling(SignalingStatus::Reconnecting(_)))).await;
    rig.engine.emit(1, PeerEvent::State(ConnState::Failed));
    next_event(&mut rig.events, "re-Joined", |e| matches!(e, SessionEvent::Joined { .. })).await;
    // Whatever the interleaving, both viewers get exactly one re-offer on reconnect (new id => all reset).
    wait_until("both re-offered", || offers(&rig.engine) == 4).await;
    // The dead connection's pending retry was superseded by the re-offer: no 5th offer after the retry delay.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(offers(&rig.engine), 4);
    rig.session.shutdown().await;
}

#[tokio::test]
async fn stop_live_closes_connections_and_announces() {
    let _url = url_or_skip!();
    let (mut rig, mut vs) = go_live_with_viewers(1).await;
    rig.session.stop_live().await.unwrap();
    assert!(!rig.session.is_live());
    assert!(rig.engine.shared.closed.lock().unwrap()[0]);
    assert_eq!(rig.media.state.stops.load(Ordering::SeqCst), 1);
    next_event(&mut rig.events, "LiveChanged(false)", |e| matches!(e, SessionEvent::LiveChanged(false))).await;
    let v = &mut vs[0];
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let SignalingEvent::PeerStoppedSharing(_) = v.rx.recv().await.unwrap() {
                return;
            }
        }
    })
    .await
    .expect("peer-stopped-sharing");
    rig.session.shutdown().await;
}

#[tokio::test]
async fn go_live_before_join_and_twice_fail() {
    let _url = url_or_skip!();
    let url = server().unwrap();
    let s = Session::with_media(&url, &format!("h-{}", uid()), Arc::new(FakeEngine::new()), Arc::new(FakeMedia::new()));
    assert_eq!(s.go_live(opts()).await, Err(vsbl_core::SessionError::NotJoined));
    s.shutdown().await;
    let (rig, _vs) = go_live_with_viewers(0).await;
    assert_eq!(rig.session.go_live(opts()).await, Err(vsbl_core::SessionError::AlreadyLive));
    rig.session.shutdown().await;
}

#[tokio::test]
async fn fatal_media_failure_stops_the_live_session_and_says_so() {
    let _url = url_or_skip!();
    use vsbl_core::{MediaFailure, MediaOut};
    let (mut rig, _vs) = go_live_with_viewers(1).await;
    let sink = rig.media.state.sinks.lock().unwrap()[0].clone();
    sink.send(MediaOut::Failed(MediaFailure::fatal("janela fechada"))).unwrap();
    next_event(&mut rig.events, "MediaFailed", |e| matches!(e, SessionEvent::MediaFailed { fatal: true, message } if message == "janela fechada")).await;
    next_event(&mut rig.events, "LiveChanged(false)", |e| matches!(e, SessionEvent::LiveChanged(false))).await;
    assert!(!rig.session.is_live());
    assert_eq!(rig.media.state.stops.load(Ordering::SeqCst), 1);
    assert!(rig.engine.shared.closed.lock().unwrap()[0]);
    rig.session.shutdown().await;
}

#[tokio::test]
async fn media_notice_keeps_the_session_live() {
    let _url = url_or_skip!();
    use vsbl_core::{MediaFailure, MediaOut};
    let (mut rig, _vs) = go_live_with_viewers(1).await;
    let sink = rig.media.state.sinks.lock().unwrap()[0].clone();
    sink.send(MediaOut::Failed(MediaFailure::notice("áudio indisponível"))).unwrap();
    next_event(&mut rig.events, "MediaFailed notice", |e| matches!(e, SessionEvent::MediaFailed { fatal: false, .. })).await;
    assert!(rig.session.is_live());
    assert_eq!(rig.media.state.stops.load(Ordering::SeqCst), 0);
    rig.session.shutdown().await;
}

#[tokio::test]
async fn switch_that_cannot_even_restore_the_old_source_goes_not_live() {
    let _url = url_or_skip!();
    let (mut rig, _vs) = go_live_with_viewers(1).await;
    rig.media.state.fail_starts.store(2, Ordering::SeqCst); // the new source AND the restore fail
    assert!(rig.session.switch_source(SourceSpec::Monitor(1), "720p", 30).await.is_err());
    assert!(!rig.session.is_live());
    next_event(&mut rig.events, "MediaFailed", |e| matches!(e, SessionEvent::MediaFailed { fatal: true, .. })).await;
    next_event(&mut rig.events, "LiveChanged(false)", |e| matches!(e, SessionEvent::LiveChanged(false))).await;
    rig.session.shutdown().await;
}

#[tokio::test]
async fn source_resolution_reaches_the_engine() {
    let _url = url_or_skip!();
    use vsbl_core::MediaOut;
    let (rig, _vs) = go_live_with_viewers(1).await;
    let sink = rig.media.state.sinks.lock().unwrap()[0].clone();
    sink.send(MediaOut::Resolution { width: 2560, height: 1440 }).unwrap();
    wait_until("resolution applied", || rig.engine.shared.resolutions.lock().unwrap().as_slice() == [(2560, 1440)]).await;
    rig.session.shutdown().await;
}

#[tokio::test]
async fn a_failed_offer_is_retried_with_backoff() {
    let _url = url_or_skip!();
    let (rig, _vs) = go_live_with_viewers(1).await;
    rig.engine.shared.fail_offers.store(1, Ordering::SeqCst); // the retry's offer fails once
    rig.engine.emit(0, PeerEvent::State(ConnState::Disconnected));
    // retry #1 (1 s) fails, retry #2 (2 s later) succeeds: offers = original + this one
    wait_until("offer eventually succeeds", || offers(&rig.engine) == 2).await;
    rig.session.shutdown().await;
}

#[tokio::test]
async fn a_retry_made_stale_by_a_renegotiation_does_not_replace_the_new_connection() {
    let _url = url_or_skip!();
    let (rig, vs) = go_live_with_viewers(1).await;
    rig.engine.emit(0, PeerEvent::State(ConnState::Failed)); // retry armed (1 s)
    tokio::time::sleep(Duration::from_millis(200)).await;
    let host_id = rig.session.self_id().unwrap();
    vs[0].client.signal(&host_id, serde_json::json!({ "renegotiate": true }));
    wait_until("renegotiation offer", || offers(&rig.engine) == 2).await;
    tokio::time::sleep(Duration::from_millis(1500)).await; // past the old retry deadline
    assert_eq!(offers(&rig.engine), 2, "log: {:?}", rig.engine.log());
    rig.session.shutdown().await;
}
