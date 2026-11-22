//! Wire types mirroring `web/src/protocol.ts` (camelCase on the wire).

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerInfo {
    pub id: String,
    pub is_owner: bool,
    pub sharing: bool,
    pub username: String,
}

/// `urls` is a single string or a list on the wire.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum IceUrls {
    One(String),
    Many(Vec<String>),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IceServer {
    pub urls: IceUrls,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomJoined {
    pub self_id: String,
    /// Secret the server issues to a `resume: true` join; send it back as `resumeToken` when re-joining
    /// after a socket loss to take the peer over. Absent on older servers.
    #[serde(default)]
    pub resume_token: Option<String>,
    pub is_owner: bool,
    pub username: String,
    pub room_created: bool,
    pub peers: Vec<PeerInfo>,
    pub ice_servers: Vec<IceServer>,
}

pub type PeerJoined = PeerInfo;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PeerLeft {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PeerSharing {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PeerStoppedSharing {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SignalMsg {
    pub from: String,
    pub data: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ErrorMsg {
    pub code: String,
    pub message: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ice_urls_accept_string_or_list() {
        let a: IceServer = serde_json::from_str(r#"{"urls":"stun:x:3478"}"#).unwrap();
        assert_eq!(a.urls, IceUrls::One("stun:x:3478".into()));
        let b: IceServer =
            serde_json::from_str(r#"{"urls":["turn:x","turns:x"],"username":"u","credential":"c"}"#).unwrap();
        assert_eq!(b.urls, IceUrls::Many(vec!["turn:x".into(), "turns:x".into()]));
        assert_eq!(b.credential.as_deref(), Some("c"));
    }

    #[test]
    fn room_joined_is_camel_case() {
        let j = r#"{"selfId":"a","isOwner":true,"username":"u","roomCreated":true,
            "peers":[{"id":"b","isOwner":false,"sharing":true,"username":"v"}],"iceServers":[]}"#;
        let r: RoomJoined = serde_json::from_str(j).unwrap();
        assert!(r.is_owner && r.room_created && r.peers[0].sharing);
    }
}
