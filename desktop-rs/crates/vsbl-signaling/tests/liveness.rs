//! Client liveness / timeouts against a scripted fake engine.io server (no real signaling server needed).

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpListener;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::Message;
use vsbl_signaling::{ConnectOptions, SignalingClient, SignalingError, SignalingEvent};

const OPEN: &str = r#"0{"sid":"x","upgrades":[],"pingInterval":100,"pingTimeout":100,"maxPayload":1000000}"#;

/// Accepts one websocket, does the engine.io + socket.io handshake, then runs `script`.
async fn fake_server<F, Fut>(script: F) -> String
where
    F: FnOnce(tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    tokio::spawn(async move {
        let (tcp, _) = l.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
        ws.send(Message::text(OPEN)).await.unwrap();
        let _ = ws.next().await; // "40"
        ws.send(Message::text(r#"40{"sid":"y"}"#)).await.unwrap();
        script(ws).await;
    });
    url
}

async fn next_event(rx: &mut tokio::sync::mpsc::Receiver<SignalingEvent>, ms: u64) -> Option<SignalingEvent> {
    timeout(Duration::from_millis(ms), rx.recv()).await.ok().flatten()
}

#[tokio::test]
async fn silent_server_is_detected_as_ping_timeout() {
    // The server completes the handshake and then goes silent (black hole), keeping the socket open.
    let url = fake_server(|ws| async move {
        tokio::time::sleep(Duration::from_secs(30)).await;
        drop(ws);
    })
    .await;
    let (_c, mut rx) = SignalingClient::connect(&url, "id").await.unwrap();
    assert_eq!(next_event(&mut rx, 1000).await, Some(SignalingEvent::Connected));
    let t0 = std::time::Instant::now();
    // pingInterval 100 + pingTimeout 100 from the OPEN packet.
    assert_eq!(next_event(&mut rx, 2000).await, Some(SignalingEvent::Disconnected("ping timeout".into())));
    let dt = t0.elapsed();
    assert!(dt >= Duration::from_millis(150) && dt < Duration::from_millis(1000), "{dt:?}");
}

#[tokio::test]
async fn pings_keep_the_connection_alive() {
    let url = fake_server(|mut ws| async move {
        for _ in 0..12 {
            tokio::time::sleep(Duration::from_millis(60)).await;
            if ws.send(Message::text("2")).await.is_err() {
                return;
            }
            let _ = ws.next().await; // pong
        }
        tokio::time::sleep(Duration::from_secs(30)).await;
    })
    .await;
    let (_c, mut rx) = SignalingClient::connect(&url, "id").await.unwrap();
    assert_eq!(next_event(&mut rx, 1000).await, Some(SignalingEvent::Connected));
    // 12 * 60 ms = 720 ms > interval+timeout (200 ms): alive only because of the pings.
    assert_eq!(next_event(&mut rx, 600).await, None);
}

#[tokio::test]
async fn handshake_that_never_completes_times_out() {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    tokio::spawn(async move {
        let (_tcp, _) = l.accept().await.unwrap(); // accepted, never answers the HTTP upgrade
        tokio::time::sleep(Duration::from_secs(30)).await;
    });
    let opts = ConnectOptions { handshake_timeout: Duration::from_millis(300), ..Default::default() };
    let t0 = std::time::Instant::now();
    let r = SignalingClient::connect_with(&url, "id", opts).await;
    assert!(matches!(r, Err(SignalingError::Timeout(_))), "{:?}", r.err());
    assert!(t0.elapsed() < Duration::from_secs(2));
}

#[tokio::test]
async fn join_room_carries_the_resume_token() {
    let (tx, mut got) = tokio::sync::mpsc::unbounded_channel::<String>();
    let url = fake_server(|mut ws| async move {
        while let Some(Ok(Message::Text(t))) = ws.next().await {
            let _ = tx.send(t.to_string());
        }
    })
    .await;
    let (c, mut rx) = SignalingClient::connect(&url, "dev").await.unwrap();
    let _ = next_event(&mut rx, 1000).await;
    c.join_room("room-abc", None, None);
    let first: serde_json::Value = serde_json::from_str(got.recv().await.unwrap().strip_prefix("42").unwrap()).unwrap();
    assert!(first[1].get("resumeToken").is_none());
    c.set_resume_token(Some("tok".into()));
    c.join_room("room-abc", None, None);
    let second: serde_json::Value = serde_json::from_str(got.recv().await.unwrap().strip_prefix("42").unwrap()).unwrap();
    assert_eq!(second[1]["resumeToken"], "tok");
    assert_eq!(second[1]["resume"], true);
}
