//! Contract tests against the REAL signaling server (no mocks).
//! Start it with `tools/signaling-test/start.sh`, then
//! `VSBL_SIGNALING_URL=http://127.0.0.1:18081 cargo test -p vsbl-signaling`.
//! Without the env var every test here is skipped (prints a notice and passes).

use std::time::Duration;
use tokio::sync::mpsc::Receiver;
use vsbl_signaling::*;

fn server() -> Option<String> {
    match std::env::var("VSBL_SIGNALING_URL") {
        Ok(u) if !u.is_empty() => Some(u),
        _ => {
            eprintln!("SKIPPED: VSBL_SIGNALING_URL not set (run tools/signaling-test/start.sh)");
            None
        }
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
    uuid_like()
}
fn uuid_like() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    let t = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    format!("{t:x}{:x}", N.fetch_add(1, Ordering::Relaxed))
}
fn slug() -> String {
    format!("rust-{}", uid())
}

async fn next(rx: &mut Receiver<SignalingEvent>) -> SignalingEvent {
    tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .expect("timed out waiting for event")
        .expect("event channel closed")
}

/// Skips events until `f` matches.
async fn expect<T>(rx: &mut Receiver<SignalingEvent>, f: impl Fn(SignalingEvent) -> Option<T>) -> T {
    loop {
        if let Some(v) = f(next(rx).await) {
            return v;
        }
    }
}

async fn connect(url: &str, id: &str) -> (SignalingClient, Receiver<SignalingEvent>) {
    let (c, mut rx) = SignalingClient::connect(url, id).await.unwrap();
    assert_eq!(next(&mut rx).await, SignalingEvent::Connected);
    (c, rx)
}

async fn joined(rx: &mut Receiver<SignalingEvent>) -> RoomJoined {
    expect(rx, |e| if let SignalingEvent::RoomJoined(r) = e { Some(r) } else { None }).await
}

#[tokio::test]
async fn join_creates_room_and_owner() {
    let url = url_or_skip!();
    let (c, mut rx) = connect(&url, &uid()).await;
    c.join_room(&slug(), None, Some("alice"));
    let r = joined(&mut rx).await;
    assert!(r.room_created);
    assert!(r.is_owner);
    assert_eq!(r.username, "alice");
    assert!(r.peers.is_empty());
    assert!(!r.self_id.is_empty());
    assert!(!r.ice_servers.is_empty());
    c.disconnect();
}

#[tokio::test]
async fn second_client_sees_first_and_first_sees_join() {
    let url = url_or_skip!();
    let s = slug();
    let (a, mut arx) = connect(&url, &uid()).await;
    a.join_room(&s, None, Some("alice"));
    let ra = joined(&mut arx).await;
    let (b, mut brx) = connect(&url, &uid()).await;
    b.join_room(&s, None, Some("bob"));
    let rb = joined(&mut brx).await;
    assert!(!rb.room_created);
    assert!(!rb.is_owner);
    assert_eq!(rb.peers.len(), 1);
    assert_eq!(rb.peers[0].id, ra.self_id);
    assert!(rb.peers[0].is_owner);
    assert_eq!(rb.peers[0].username, "alice");
    let pj = expect(&mut arx, |e| if let SignalingEvent::PeerJoined(p) = e { Some(p) } else { None }).await;
    assert_eq!(pj.id, rb.self_id);
    assert_eq!(pj.username, "bob");
    a.disconnect();
    b.disconnect();
}

#[tokio::test]
async fn sharing_and_peer_left_are_broadcast() {
    let url = url_or_skip!();
    let s = slug();
    let (a, mut arx) = connect(&url, &uid()).await;
    a.join_room(&s, None, None);
    let _ = joined(&mut arx).await;
    let (b, mut brx) = connect(&url, &uid()).await;
    b.join_room(&s, None, None);
    let rb = joined(&mut brx).await;
    b.start_sharing();
    let id = expect(&mut arx, |e| if let SignalingEvent::PeerSharing(p) = e { Some(p.id) } else { None }).await;
    assert_eq!(id, rb.self_id);
    b.stop_sharing();
    let id = expect(&mut arx, |e| if let SignalingEvent::PeerStoppedSharing(p) = e { Some(p.id) } else { None }).await;
    assert_eq!(id, rb.self_id);
    b.disconnect();
    let id = expect(&mut arx, |e| if let SignalingEvent::PeerLeft(p) = e { Some(p.id) } else { None }).await;
    assert_eq!(id, rb.self_id);
    a.disconnect();
}

#[tokio::test]
async fn signal_is_relayed_with_correct_from() {
    let url = url_or_skip!();
    let s = slug();
    let (a, mut arx) = connect(&url, &uid()).await;
    a.join_room(&s, None, None);
    let ra = joined(&mut arx).await;
    let (b, mut brx) = connect(&url, &uid()).await;
    b.join_room(&s, None, None);
    let rb = joined(&mut brx).await;
    let payload = serde_json::json!({"type":"offer","sdp":"v=0\r\n","n":[1,2,3]});
    a.signal(&rb.self_id, payload.clone());
    let m = expect(&mut brx, |e| if let SignalingEvent::Signal(m) = e { Some(m) } else { None }).await;
    assert_eq!(m.from, ra.self_id);
    assert_eq!(m.data, payload);
    a.disconnect();
    b.disconnect();
}

#[tokio::test]
async fn invalid_slug_gives_bad_slug_error() {
    let url = url_or_skip!();
    let (c, mut rx) = connect(&url, &uid()).await;
    c.join_room("x", None, None);
    let e = expect(&mut rx, |e| if let SignalingEvent::Error(e) = e { Some(e) } else { None }).await;
    assert_eq!(e.code, "bad-slug");
    c.disconnect();
}

#[tokio::test]
async fn reconnect_with_same_client_id_recovers_ownership() {
    let url = url_or_skip!();
    let s = slug();
    let id = uid();
    let (a, mut arx) = connect(&url, &id).await;
    a.join_room(&s, None, Some("alice"));
    assert!(joined(&mut arx).await.is_owner);
    // Another viewer joins so the room outlives the owner's connection.
    let (b, mut brx) = connect(&url, &uid()).await;
    b.join_room(&s, None, None);
    let _ = joined(&mut brx).await;
    a.disconnect();
    expect(&mut arx, |e| matches!(e, SignalingEvent::Disconnected(_)).then_some(())).await;
    expect(&mut brx, |e| matches!(e, SignalingEvent::PeerLeft(_)).then_some(())).await;
    let (a2, mut a2rx) = connect(&url, &id).await;
    a2.join_room(&s, None, None); // no username: server keeps the saved one
    let r = joined(&mut a2rx).await;
    assert!(r.is_owner, "same client_id must recover is_owner");
    assert!(!r.room_created);
    assert_eq!(r.username, "alice");
    a2.disconnect();
    b.disconnect();
}

#[tokio::test]
async fn a_different_client_id_does_not_get_ownership() {
    let url = url_or_skip!();
    let s = slug();
    let (a, mut arx) = connect(&url, &uid()).await;
    a.join_room(&s, None, None);
    assert!(joined(&mut arx).await.is_owner);
    a.disconnect();
    let (b, mut brx) = connect(&url, &uid()).await;
    b.join_room(&s, None, None);
    assert!(!joined(&mut brx).await.is_owner);
    b.disconnect();
}

#[tokio::test]
async fn password_is_sent_only_when_some() {
    let url = url_or_skip!();
    let s = slug();
    let (a, mut arx) = connect(&url, &uid()).await;
    a.join_room(&s, Some("hunter22"), None);
    assert!(joined(&mut arx).await.is_owner);
    // Omitted password on a protected room -> password-required.
    let (b, mut brx) = connect(&url, &uid()).await;
    b.join_room(&s, None, None);
    let e = expect(&mut brx, |e| if let SignalingEvent::Error(e) = e { Some(e) } else { None }).await;
    assert_eq!(e.code, "password-required");
    b.join_room(&s, Some("wrong"), None);
    let e = expect(&mut brx, |e| if let SignalingEvent::Error(e) = e { Some(e) } else { None }).await;
    assert_eq!(e.code, "password-incorrect");
    b.join_room(&s, Some("hunter22"), None);
    let _ = joined(&mut brx).await;
    a.disconnect();
    b.disconnect();
}

#[tokio::test]
async fn username_none_keeps_saved_and_some_overwrites() {
    let url = url_or_skip!();
    let id = uid();
    let (a, mut arx) = connect(&url, &id).await;
    a.join_room(&slug(), None, Some("first"));
    assert_eq!(joined(&mut arx).await.username, "first");
    a.join_room(&slug(), None, None); // omitted -> saved value survives
    assert_eq!(joined(&mut arx).await.username, "first");
    a.join_room(&slug(), None, Some("second"));
    assert_eq!(joined(&mut arx).await.username, "second");
    a.disconnect();
}

#[tokio::test]
async fn load_or_create_client_id_is_stable() {
    // Not server-dependent, but kept beside the contract tests: the id must
    // survive across calls so reconnect-recovers-owner works across restarts.
    let d = tempfile::tempdir().unwrap();
    let a = load_or_create_client_id(d.path()).unwrap();
    assert_eq!(a, load_or_create_client_id(d.path()).unwrap());
}

#[tokio::test]
async fn resume_requires_the_issued_token() {
    let url = url_or_skip!();
    let (s, id) = (slug(), uid());
    let (a, mut arx) = connect(&url, &id).await;
    a.join_room(&s, None, Some("alice"));
    let ra = joined(&mut arx).await;
    let token = ra.resume_token.clone().expect("server issues a resume token to resume:true joins");

    // Same clientId, no token (stolen device token): a brand-new peer, nobody kicked.
    let (thief, mut trx) = connect(&url, &id).await;
    thief.join_room(&s, None, None);
    let rt = joined(&mut trx).await;
    assert_ne!(rt.self_id, ra.self_id);

    // Same clientId + the token: takes over and keeps the peer id.
    let (b, mut brx) = connect(&url, &id).await;
    b.set_resume_token(Some(token.clone()));
    b.join_room(&s, None, None);
    let rb = joined(&mut brx).await;
    assert_eq!(rb.self_id, ra.self_id);
    assert_eq!(rb.resume_token.as_deref(), Some(token.as_str()));
    a.disconnect();
    b.disconnect();
    thief.disconnect();
}
