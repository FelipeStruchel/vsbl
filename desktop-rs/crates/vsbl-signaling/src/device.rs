//! Persistent device identity (the signaling `clientId`). Stored as
//! `{"token": "<hex>"}` in `session.json` -- the same file/format the Electron
//! app uses in its userData dir, so an existing token can be migrated.

use std::io;
use std::path::{Path, PathBuf};

const FILE: &str = "session.json";

fn read_token(path: &Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    match v.get("token") {
        Some(serde_json::Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    }
}

fn write_token(dir: &Path, token: &str) -> io::Result<()> {
    std::fs::create_dir_all(dir)?;
    // Temp file + rename: a crash mid-write must never leave a truncated session.json (that would read as
    // "no token", silently minting a new identity and losing room ownership).
    let tmp = dir.join(format!("{FILE}.tmp"));
    std::fs::write(&tmp, serde_json::json!({ "token": token }).to_string())?;
    std::fs::rename(&tmp, dir.join(FILE)).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

/// Electron's userData dir for the legacy desktop app (productName "vsbl"):
/// `%APPDATA%\vsbl` on Windows, `~/.config/vsbl` elsewhere (dev only).
pub fn legacy_electron_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let base = std::env::var_os("APPDATA").map(PathBuf::from);
    #[cfg(not(windows))]
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")));
    base.map(|b| b.join("vsbl"))
}

/// Stable client id from `dir/session.json`; on first run migrates the legacy
/// Electron token if present, else generates a new 32-byte hex token (same
/// shape as the Electron one).
pub fn load_or_create_client_id(dir: &Path) -> io::Result<String> {
    load_or_create_client_id_with_legacy(dir, legacy_electron_dir().as_deref())
}

pub fn load_or_create_client_id_with_legacy(dir: &Path, legacy_dir: Option<&Path>) -> io::Result<String> {
    if let Some(t) = read_token(&dir.join(FILE)) {
        return Ok(t);
    }
    let token = legacy_dir
        .and_then(|d| read_token(&d.join(FILE)))
        .unwrap_or_else(|| {
            let mut b = [0u8; 32];
            b[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
            b[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
            hex::encode(b)
        });
    write_token(dir, &token)?;
    Ok(token)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stable_across_calls() {
        let d = tempfile::tempdir().unwrap();
        let a = load_or_create_client_id_with_legacy(d.path(), None).unwrap();
        let b = load_or_create_client_id_with_legacy(d.path(), None).unwrap();
        assert_eq!(a, b);
        assert_eq!(a.len(), 64);
    }

    #[test]
    fn migrates_legacy_electron_session_json() {
        let new = tempfile::tempdir().unwrap();
        let old = tempfile::tempdir().unwrap();
        std::fs::write(old.path().join("session.json"), r#"{"token":"legacy-token-123"}"#).unwrap();
        let id = load_or_create_client_id_with_legacy(new.path(), Some(old.path())).unwrap();
        assert_eq!(id, "legacy-token-123");
        // Persisted: later calls no longer need the legacy dir.
        assert_eq!(load_or_create_client_id_with_legacy(new.path(), None).unwrap(), "legacy-token-123");
    }

    #[test]
    fn own_file_wins_over_legacy_and_corrupt_file_is_replaced() {
        let new = tempfile::tempdir().unwrap();
        let old = tempfile::tempdir().unwrap();
        std::fs::write(old.path().join("session.json"), r#"{"token":"legacy"}"#).unwrap();
        std::fs::write(new.path().join("session.json"), r#"{"token":"mine"}"#).unwrap();
        assert_eq!(load_or_create_client_id_with_legacy(new.path(), Some(old.path())).unwrap(), "mine");
        std::fs::write(new.path().join("session.json"), "not json").unwrap();
        assert_eq!(load_or_create_client_id_with_legacy(new.path(), Some(old.path())).unwrap(), "legacy");
    }

    #[test]
    fn write_leaves_no_temp_file_and_overwrites_atomically() {
        let d = tempfile::tempdir().unwrap();
        write_token(d.path(), "one").unwrap();
        write_token(d.path(), "two").unwrap();
        assert_eq!(read_token(&d.path().join(FILE)).as_deref(), Some("two"));
        let names: Vec<_> = std::fs::read_dir(d.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names, vec![std::ffi::OsString::from(FILE)]);
    }
}
