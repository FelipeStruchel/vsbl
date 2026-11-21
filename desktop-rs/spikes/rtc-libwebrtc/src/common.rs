//! Shared helpers: ICE-server conversion and the JSON shapes the web client exchanges through signaling.
use libwebrtc::ice_candidate::IceCandidate;
use libwebrtc::peer_connection_factory::IceServer;
use serde_json::{json, Value};

/// room-joined.iceServers -> libwebrtc IceServer list (urls may be a string or an array).
pub fn ice_servers(v: &Value, drop_turn: bool) -> Vec<IceServer> {
    let mut out = vec![];
    for s in v.as_array().cloned().unwrap_or_default() {
        let urls: Vec<String> = match &s["urls"] {
            Value::String(u) => vec![u.clone()],
            Value::Array(a) => a.iter().filter_map(|x| x.as_str().map(String::from)).collect(),
            _ => vec![],
        };
        let urls: Vec<String> = urls.into_iter().filter(|u| !(drop_turn && u.starts_with("turn"))).collect();
        if urls.is_empty() {
            continue;
        }
        out.push(IceServer {
            urls,
            username: s["username"].as_str().unwrap_or("").to_owned(),
            password: s["credential"].as_str().unwrap_or("").to_owned(),
        });
    }
    out
}

/// `{ candidate: RTCIceCandidateInit }` as the web client sends/expects it.
pub fn candidate_json(c: &IceCandidate) -> Value {
    json!({ "candidate": { "candidate": c.candidate(), "sdpMid": c.sdp_mid(), "sdpMLineIndex": c.sdp_mline_index() } })
}

/// Parses the `candidate` blob of an incoming signal; None for the empty end-of-candidates marker.
pub fn parse_candidate(v: &Value) -> Option<IceCandidate> {
    let cand = v["candidate"].as_str()?;
    if cand.is_empty() {
        return None;
    }
    let mid = v["sdpMid"].as_str().unwrap_or("0");
    let idx = v["sdpMLineIndex"].as_i64().unwrap_or(0) as i32;
    IceCandidate::parse(mid, idx, cand).ok()
}

/// Process CPU time (kernel+user), 100 ns units (Windows); 0 elsewhere.
#[cfg(windows)]
pub fn cpu_time() -> u64 {
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};
    fn ft(f: FILETIME) -> u64 {
        ((f.dwHighDateTime as u64) << 32) | f.dwLowDateTime as u64
    }
    let (mut c, mut e, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
    unsafe {
        let _ = GetProcessTimes(GetCurrentProcess(), &mut c, &mut e, &mut k, &mut u);
    }
    ft(k) + ft(u)
}
#[cfg(not(windows))]
pub fn cpu_time() -> u64 {
    0
}
