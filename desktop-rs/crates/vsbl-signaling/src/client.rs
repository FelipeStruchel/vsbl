//! Minimal Socket.IO 4 client (engine.io v4 over WebSocket, default namespace,
//! JSON events only). Behaves like `web/src/signaling.ts`: connects with no
//! auth payload; the device identity travels as `clientId` inside `join-room`.
//!
//! Wire framing: engine.io packet type is the first char (`0` open, `2` ping,
//! `3` pong, `4` message); a socket.io packet follows a `4` (`0` connect,
//! `1` disconnect, `2` event, `4` connect error). An event is `42["name",arg]`.
//! The server pings (`2`); we answer `3`.

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

use crate::types::*;

#[derive(Debug, thiserror::Error)]
pub enum SignalingError {
    #[error("bad url: {0}")]
    BadUrl(String),
    #[error("websocket: {0}")]
    Ws(Box<tokio_tungstenite::tungstenite::Error>),
    #[error("handshake failed: {0}")]
    Handshake(String),
    #[error("client closed")]
    Closed,
}

impl From<tokio_tungstenite::tungstenite::Error> for SignalingError {
    fn from(e: tokio_tungstenite::tungstenite::Error) -> Self {
        Self::Ws(Box::new(e))
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum SignalingEvent {
    Connected,
    Disconnected(String),
    RoomJoined(RoomJoined),
    PeerJoined(PeerJoined),
    PeerLeft(PeerLeft),
    PeerSharing(PeerSharing),
    PeerStoppedSharing(PeerStoppedSharing),
    Signal(SignalMsg),
    Error(ErrorMsg),
}

enum Cmd {
    Emit(String),
    Disconnect,
}

pub struct SignalingClient {
    client_id: String,
    tx: mpsc::UnboundedSender<Cmd>,
}

/// `http(s)://host[:port][/prefix]` -> `ws(s)://.../socket.io/?EIO=4&transport=websocket`.
fn ws_url(url: &str) -> Result<String, SignalingError> {
    let (scheme, rest) = if let Some(r) = url.strip_prefix("https://") {
        ("wss", r)
    } else if let Some(r) = url.strip_prefix("http://") {
        ("ws", r)
    } else if let Some(r) = url.strip_prefix("wss://") {
        ("wss", r)
    } else if let Some(r) = url.strip_prefix("ws://") {
        ("ws", r)
    } else {
        return Err(SignalingError::BadUrl(url.to_string()));
    };
    let rest = rest.trim_end_matches('/');
    Ok(format!("{scheme}://{rest}/socket.io/?EIO=4&transport=websocket"))
}

fn event_frame(name: &str, payload: Option<Value>) -> String {
    let arr = match payload {
        Some(p) => json!([name, p]),
        None => json!([name]),
    };
    format!("42{arr}")
}

fn parse_event(text: &str) -> Option<SignalingEvent> {
    let body = text.strip_prefix("42")?;
    let v: Value = serde_json::from_str(body).ok()?;
    let arr = v.as_array()?;
    let name = arr.first()?.as_str()?;
    let arg = arr.get(1).cloned().unwrap_or(Value::Null);
    Some(match name {
        "room-joined" => SignalingEvent::RoomJoined(serde_json::from_value(arg).ok()?),
        "peer-joined" => SignalingEvent::PeerJoined(serde_json::from_value(arg).ok()?),
        "peer-left" => SignalingEvent::PeerLeft(serde_json::from_value(arg).ok()?),
        "peer-sharing" => SignalingEvent::PeerSharing(serde_json::from_value(arg).ok()?),
        "peer-stopped-sharing" => SignalingEvent::PeerStoppedSharing(serde_json::from_value(arg).ok()?),
        "signal" => SignalingEvent::Signal(serde_json::from_value(arg).ok()?),
        "error-msg" => SignalingEvent::Error(serde_json::from_value(arg).ok()?),
        _ => return None,
    })
}

impl SignalingClient {
    /// Connects, completes the engine.io + socket.io handshake, then returns
    /// the client and the event stream (first event is `Connected`).
    /// No automatic reconnect: after `Disconnected` the caller calls `connect`
    /// again with the same `client_id` (the server restores ownership by it).
    pub async fn connect(
        url: &str,
        client_id: &str,
    ) -> Result<(Self, mpsc::Receiver<SignalingEvent>), SignalingError> {
        // Like the web client, the id is not part of the handshake: it is sent
        // inside every `join-room`.
        let (ws, _) = tokio_tungstenite::connect_async(ws_url(url)?).await?;
        let (mut sink, mut stream) = ws.split();

        // engine.io OPEN packet, then ask for the default namespace.
        let open = next_text(&mut stream).await?;
        if !open.starts_with('0') {
            return Err(SignalingError::Handshake(format!("expected open packet, got {open}")));
        }
        sink.send(Message::text("40")).await?;
        loop {
            let t = next_text(&mut stream).await?;
            if t == "2" {
                sink.send(Message::text("3")).await?;
            } else if t.starts_with("40") {
                break;
            } else if t.starts_with("44") {
                return Err(SignalingError::Handshake(format!("namespace refused: {t}")));
            }
        }

        let (ev_tx, ev_rx) = mpsc::channel(256);
        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<Cmd>();
        let _ = ev_tx.send(SignalingEvent::Connected).await;

        tokio::spawn(async move {
            let reason = loop {
                tokio::select! {
                    cmd = cmd_rx.recv() => match cmd {
                        Some(Cmd::Emit(frame)) => {
                            if sink.send(Message::text(frame)).await.is_err() {
                                break "transport error".to_string();
                            }
                        }
                        Some(Cmd::Disconnect) | None => {
                            let _ = sink.send(Message::text("41")).await;
                            let _ = sink.close().await;
                            break "io client disconnect".to_string();
                        }
                    },
                    msg = stream.next() => match msg {
                        Some(Ok(Message::Text(t))) => {
                            let t = t.to_string();
                            if t == "2" {
                                if sink.send(Message::text("3")).await.is_err() {
                                    break "transport error".to_string();
                                }
                            } else if t.starts_with("41") {
                                break "io server disconnect".to_string();
                            } else if let Some(ev) = parse_event(&t) {
                                if ev_tx.send(ev).await.is_err() {
                                    break "receiver dropped".to_string();
                                }
                            }
                        }
                        Some(Ok(Message::Close(_))) | None => break "transport close".to_string(),
                        Some(Ok(_)) => {}
                        Some(Err(_)) => break "transport error".to_string(),
                    },
                }
            };
            let _ = ev_tx.send(SignalingEvent::Disconnected(reason)).await;
        });

        Ok((Self { client_id: client_id.to_string(), tx: cmd_tx }, ev_rx))
    }

    fn emit(&self, name: &str, payload: Option<Value>) {
        let _ = self.tx.send(Cmd::Emit(event_frame(name, payload)));
    }

    /// `password`/`username` are omitted entirely when `None` (the server keeps
    /// the saved value on an absent username).
    ///
    /// Always sends `resume: true`: this client keeps its peer connections across a socket loss, so it
    /// asks the server to hold its peer in the room for a grace period and keep its id when it re-joins
    /// with the same `clientId` (older servers ignore the unknown field).
    pub fn join_room(&self, slug: &str, password: Option<&str>, username: Option<&str>) {
        let mut p = json!({ "slug": slug, "clientId": self.client_id, "resume": true });
        if let Some(pw) = password {
            p["password"] = json!(pw);
        }
        if let Some(u) = username {
            p["username"] = json!(u);
        }
        self.emit("join-room", Some(p));
    }

    pub fn start_sharing(&self) {
        self.emit("start-sharing", None);
    }

    pub fn stop_sharing(&self) {
        self.emit("stop-sharing", None);
    }

    pub fn signal(&self, to: &str, data: Value) {
        self.emit("signal", Some(json!({ "to": to, "data": data })));
    }

    pub fn disconnect(&self) {
        let _ = self.tx.send(Cmd::Disconnect);
    }
}

async fn next_text<S>(stream: &mut S) -> Result<String, SignalingError>
where
    S: futures_util::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    loop {
        match stream.next().await {
            Some(Ok(Message::Text(t))) => return Ok(t.to_string()),
            Some(Ok(Message::Close(_))) | None => return Err(SignalingError::Closed),
            Some(Ok(_)) => {}
            Some(Err(e)) => return Err(e.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_mapping() {
        assert_eq!(ws_url("http://h:1").unwrap(), "ws://h:1/socket.io/?EIO=4&transport=websocket");
        assert_eq!(ws_url("https://h/").unwrap(), "wss://h/socket.io/?EIO=4&transport=websocket");
        assert!(ws_url("h:1").is_err());
    }

    #[test]
    fn frames() {
        assert_eq!(event_frame("start-sharing", None), r#"42["start-sharing"]"#);
        assert_eq!(
            parse_event(r#"42["peer-left",{"id":"x"}]"#),
            Some(SignalingEvent::PeerLeft(PeerLeft { id: "x".into() }))
        );
        assert_eq!(parse_event(r#"42["unknown",{}]"#), None);
    }
}
