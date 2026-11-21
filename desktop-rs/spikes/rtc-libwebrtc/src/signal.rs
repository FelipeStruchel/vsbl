//! Socket.IO client for the real vsbl signaling server. Wire contract: web/src/protocol.ts and
//! web/src/signaling.ts (events join-room / start-sharing / signal out; room-joined / peer-joined /
//! peer-left / signal / error-msg in).
use anyhow::{anyhow, Result};
use futures::FutureExt;
use rust_socketio::asynchronous::{Client, ClientBuilder};
use rust_socketio::{Event, Payload, TransportType};
use serde_json::{json, Value};
use tokio::sync::mpsc;

pub struct Signaling {
    client: Client,
}

pub type SigEvents = mpsc::UnboundedReceiver<(String, Value)>;

impl Signaling {
    pub async fn connect(url: &str) -> Result<(Self, SigEvents)> {
        let (tx, rx) = mpsc::unbounded_channel();
        // rust_socketio's connect() returns before the namespace CONNECT ack; events emitted before it are lost.
        let (ctx, mut crx) = mpsc::unbounded_channel::<()>();
        let client = ClientBuilder::new(url)
            .transport_type(TransportType::Websocket)
            .on(Event::Error, |p, _| async move { eprintln!("sig-error: {p:?}"); }.boxed())
            .on(Event::Connect, move |_, _| { let ctx = ctx.clone(); async move { let _ = ctx.send(()); }.boxed() })
            .on(Event::Close, |p, _| async move { eprintln!("sig-close: {p:?}"); }.boxed())
            .on_any(move |ev, payload, _| {
                let tx = tx.clone();
                async move {
                    if std::env::var_os("VSBL_DEBUG_SIG").is_some() {
                        eprintln!("sig-event: {ev:?} {payload:?}");
                    }
                    if let Event::Custom(name) = ev {
                        let v = match payload {
                            Payload::Text(mut v) if !v.is_empty() => v.remove(0),
                            _ => Value::Null,
                        };
                        let _ = tx.send((name, v));
                    }
                }
                .boxed()
            })
            .connect()
            .await
            .map_err(|e| anyhow!("socket.io connect: {e}"))?;
        tokio::time::timeout(std::time::Duration::from_secs(10), crx.recv())
            .await
            .map_err(|_| anyhow!("socket.io: namespace CONNECT not acknowledged in 10 s"))?;
        Ok((Self { client }, rx))
    }

    pub async fn emit(&self, ev: &str, v: Value) -> Result<()> {
        self.client.emit(ev, v).await.map_err(|e| anyhow!("emit {ev}: {e}"))
    }

    pub async fn join_room(&self, slug: &str, client_id: &str, username: &str) -> Result<()> {
        self.emit("join-room", json!({ "slug": slug, "clientId": client_id, "username": username })).await
    }

    pub async fn start_sharing(&self) -> Result<()> {
        self.emit("start-sharing", json!({})).await
    }

    pub async fn signal(&self, to: &str, data: Value) -> Result<()> {
        self.emit("signal", json!({ "to": to, "data": data })).await
    }

    pub async fn disconnect(&self) {
        let _ = self.client.disconnect().await;
    }
}
