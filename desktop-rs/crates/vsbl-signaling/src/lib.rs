//! Socket.IO (v4 / engine.io v4) signaling client for the vsbl signaling server.
//! Minimal hand-rolled client over WebSocket; see `client.rs`.

pub mod client;
pub mod device;
pub mod types;

pub use client::{ConnectOptions, SignalingClient, SignalingError, SignalingEvent};
pub use device::load_or_create_client_id;
pub use types::*;
