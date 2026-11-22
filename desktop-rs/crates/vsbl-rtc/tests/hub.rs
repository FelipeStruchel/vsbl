use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use vsbl_capture::encoder::EncodedUnit;
use vsbl_rtc::fake::FakeEngine;
use vsbl_rtc::{ConnState, ConnectionMetrics, PeerEvent, PeerHub, QualityLimitation};
use vsbl_signaling::{IceServer, IceUrls};

type Sent = Arc<Mutex<Vec<(String, Value)>>>;

fn hub() -> (PeerHub, FakeEngine, Sent) {
    let engine = FakeEngine::new();
    let sent: Sent = Default::default();
    let s2 = sent.clone();
    let ice = vec![IceServer { urls: IceUrls::One("stun:x".into()), username: None, credential: None }];
    let hub = PeerHub::new(Arc::new(engine.clone()), ice, Arc::new(move |to, v| s2.lock().unwrap().push((to.to_owned(), v))));
    (hub, engine, sent)
}

fn unit(id: u8) -> EncodedUnit {
    EncodedUnit { data: vec![id], keyframe: false, pts_us: 0 }
}

async fn settle() {
    for _ in 0..5 {
        tokio::task::yield_now().await;
    }
}

#[tokio::test]
async fn offer_sends_sdp_offer_and_passes_ice() {
    let (mut hub, engine, sent) = hub();
    hub.offer("p1").await.unwrap();
    let sent = sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].0, "p1");
    assert_eq!(sent[0].1, json!({"sdp": {"type": "offer", "sdp": "v=0 fake-offer-0"}}));
    assert_eq!(*engine.shared.ice_seen.lock().unwrap(), vec![1]);
}

#[tokio::test]
async fn accept_offer_sends_answer() {
    let (mut hub, engine, sent) = hub();
    hub.accept("p1", json!({"sdp": {"type": "offer", "sdp": "O"}})).await.unwrap();
    assert_eq!(engine.log(), vec!["0:set_remote(offer,O)", "0:create_answer"]);
    assert_eq!(sent.lock().unwrap()[0].1, json!({"sdp": {"type": "answer", "sdp": "v=0 fake-answer-0"}}));
}

#[tokio::test]
async fn accept_answer_does_not_answer_back() {
    let (mut hub, engine, sent) = hub();
    hub.offer("p1").await.unwrap();
    hub.accept("p1", json!({"sdp": {"type": "answer", "sdp": "A"}})).await.unwrap();
    assert_eq!(engine.log(), vec!["0:create_offer", "0:set_remote(answer,A)"]);
    assert_eq!(sent.lock().unwrap().len(), 1); // only the offer
}

#[tokio::test]
async fn candidates_before_remote_sdp_are_buffered_then_applied_in_order() {
    let (mut hub, engine, _sent) = hub();
    hub.offer("p1").await.unwrap();
    hub.accept("p1", json!({"candidate": "c1"})).await.unwrap();
    hub.accept("p1", json!({"candidate": "c2"})).await.unwrap();
    // nothing applied yet
    assert_eq!(engine.log(), vec!["0:create_offer"]);
    hub.accept("p1", json!({"sdp": {"type": "answer", "sdp": "A"}})).await.unwrap();
    assert_eq!(engine.log(), vec!["0:create_offer", "0:set_remote(answer,A)", "0:add_candidate(c1)", "0:add_candidate(c2)"]);
    // after the remote description candidates go straight through
    hub.accept("p1", json!({"candidate": "c3"})).await.unwrap();
    assert_eq!(engine.log().last().unwrap(), "0:add_candidate(c3)");
}

#[tokio::test]
async fn candidate_before_remote_offer_is_applied_after_set_remote_and_before_answer() {
    let (mut hub, engine, _sent) = hub();
    hub.accept("p1", json!({"candidate": "c1"})).await.unwrap();
    hub.accept("p1", json!({"sdp": {"type": "offer", "sdp": "O"}})).await.unwrap();
    assert_eq!(engine.log(), vec!["0:set_remote(offer,O)", "0:add_candidate(c1)", "0:create_answer"]);
}

#[tokio::test]
async fn close_clears_buffer_and_state() {
    let (mut hub, engine, _sent) = hub();
    hub.accept("p1", json!({"candidate": "stale"})).await.unwrap();
    assert!(hub.has("p1"));
    hub.close("p1");
    assert!(!hub.has("p1"));
    assert!(engine.shared.closed.lock().unwrap()[0]);
    // a fresh connection must not see the stale candidate
    hub.offer("p1").await.unwrap();
    hub.accept("p1", json!({"sdp": {"type": "answer", "sdp": "A"}})).await.unwrap();
    assert!(!engine.log().iter().any(|l| l.contains("stale")));
    assert!(!hub.has("nobody"));
    hub.close("nobody"); // no-op
}

#[tokio::test]
async fn stray_candidates_and_answers_after_close_do_not_recreate_a_connection() {
    let (mut hub, engine, _sent) = hub();
    hub.offer("p1").await.unwrap();
    hub.close("p1");
    hub.accept("p1", json!({"candidate": "late"})).await.unwrap();
    hub.accept("p1", json!({"sdp": {"type": "answer", "sdp": "late-answer"}})).await.unwrap();
    assert!(!hub.has("p1"), "no connection resurrected");
    assert_eq!(engine.shared.video.lock().unwrap().len(), 1, "no second native connection was created");
    // a later offer for the same peer starts fresh and is not polluted by the stray candidate
    hub.offer("p1").await.unwrap();
    hub.accept("p1", json!({"sdp": {"type": "answer", "sdp": "A"}})).await.unwrap();
    assert!(!engine.log().iter().any(|l| l.contains("late")));
    // an answer for a peer we never offered to is ignored too
    hub.accept("ghost", json!({"sdp": {"type": "answer", "sdp": "X"}})).await.unwrap();
    assert!(!hub.has("ghost"));
}

#[tokio::test]
async fn push_video_reaches_open_connections_only() {
    let (mut hub, engine, _sent) = hub();
    hub.offer("a").await.unwrap();
    hub.offer("b").await.unwrap();
    hub.offer("c").await.unwrap();
    hub.close("b");
    hub.push_video(&unit(7));
    hub.push_video(&unit(8));
    let v = engine.shared.video.lock().unwrap().clone();
    assert_eq!(v, vec![vec![7, 8], vec![], vec![7, 8]]);
    hub.close_all();
    assert!(!hub.has("a") && !hub.has("c"));
    hub.push_video(&unit(9)); // nobody: no panic, nothing delivered
    assert_eq!(engine.shared.video.lock().unwrap()[0], vec![7, 8]);
}

#[tokio::test]
async fn local_candidate_event_is_sent_to_signaling_other_events_surface() {
    let (mut hub, engine, sent) = hub();
    let mut events = hub.take_events().unwrap();
    assert!(hub.take_events().is_none());
    hub.offer("p1").await.unwrap();
    let cand = json!({"candidate": {"candidate": "candidate:1", "sdpMid": "0", "sdpMLineIndex": 0}});
    engine.emit(0, PeerEvent::LocalCandidate(cand.clone()));
    engine.emit(0, PeerEvent::State(ConnState::Connected));
    engine.emit(0, PeerEvent::KeyframeRequested);
    engine.emit(0, PeerEvent::BitrateTarget(4_000_000));
    settle().await;
    assert_eq!(sent.lock().unwrap().last().unwrap(), &("p1".to_owned(), cand));
    let mut got = vec![];
    while let Ok(e) = events.try_recv() {
        got.push(e);
    }
    assert_eq!(
        got,
        vec![
            ("p1".to_owned(), PeerEvent::State(ConnState::Connected)),
            ("p1".to_owned(), PeerEvent::KeyframeRequested),
            ("p1".to_owned(), PeerEvent::BitrateTarget(4_000_000)),
        ]
    );
}

#[tokio::test]
async fn metrics_all_collects_per_peer() {
    let (mut hub, engine, _sent) = hub();
    *engine.shared.metrics.lock().unwrap() =
        ConnectionMetrics { rtt_ms: Some(12), fps: Some(60), limitation: Some(QualityLimitation::None) };
    hub.offer("a").await.unwrap();
    hub.offer("b").await.unwrap();
    let m = hub.metrics_all().await;
    assert_eq!(m.len(), 2);
    assert_eq!(m["a"].rtt_ms, Some(12));
    assert_eq!(m["b"].fps, Some(60));
}

#[tokio::test]
async fn shared_source_engine_gets_each_unit_once_not_per_connection() {
    let (mut hub, engine, _sent) = hub();
    engine.shared.shared_source.store(true, std::sync::atomic::Ordering::SeqCst);
    hub.offer("a").await.unwrap();
    hub.offer("b").await.unwrap();
    hub.push_video(&unit(5));
    assert_eq!(*engine.shared.engine_video.lock().unwrap(), vec![5]);
    assert!(engine.shared.video.lock().unwrap().iter().all(|v| v.is_empty()));
}
