//! Presets must be identical to `web/src/quality.ts`: compared with a JSON generated from the TS by
//! `desktop-rs/scripts/gen-quality-json.mjs` (committed fixture, and regenerated live when node is available
//! so a stale fixture fails too).
use serde::Deserialize;
use std::process::Command;
use vsbl_core::quality::*;

#[derive(Deserialize, PartialEq, Debug)]
struct Preset {
    id: String,
    label: String,
    width: u32,
    height: u32,
    warning: Option<String>,
}

#[derive(Deserialize, PartialEq, Debug)]
struct Fixture {
    presets: Vec<Preset>,
    default_quality_id: String,
    fps_options: Vec<u32>,
    default_fps: u32,
}

fn check(f: &Fixture) {
    assert_eq!(f.presets.len(), QUALITY_PRESETS.len());
    for (t, r) in f.presets.iter().zip(QUALITY_PRESETS.iter()) {
        assert_eq!(t.id, r.id);
        assert_eq!(t.label, r.label);
        assert_eq!((t.width, t.height), (r.width, r.height));
        assert_eq!(t.warning.as_deref(), r.warning, "warning of {}", r.id);
    }
    assert_eq!(f.default_quality_id, DEFAULT_QUALITY_ID);
    assert_eq!(f.fps_options, FPS_OPTIONS);
    assert_eq!(f.default_fps, DEFAULT_FPS);
}

#[test]
fn presets_match_the_checked_in_json_from_quality_ts() {
    let f: Fixture = serde_json::from_str(include_str!("fixtures/quality.json")).unwrap();
    check(&f);
}

#[test]
fn fixture_is_fresh_against_quality_ts() {
    let script = concat!(env!("CARGO_MANIFEST_DIR"), "/../../scripts/gen-quality-json.mjs");
    if !std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../web/src/quality.ts")).exists() {
        eprintln!("web/src/quality.ts not in this checkout (e.g. the Windows build copy); freshness check not run");
        return;
    }
    let out = match Command::new("node").arg(script).output() {
        Ok(o) if o.status.success() => o,
        Ok(o) => panic!("gen-quality-json failed: {}", String::from_utf8_lossy(&o.stderr)),
        Err(e) => {
            eprintln!("node not available ({e}); freshness check not run");
            return;
        }
    };
    let live: Fixture = serde_json::from_slice(&out.stdout).unwrap();
    let stored: Fixture = serde_json::from_str(include_str!("fixtures/quality.json")).unwrap();
    assert_eq!(live, stored, "fixtures/quality.json is stale: regenerate with scripts/gen-quality-json.mjs");
    check(&live);
}

#[test]
fn unknown_id_falls_back_to_1080p() {
    assert_eq!(find_quality_preset("xyz").id, "1080p");
    assert_eq!(find_quality_preset("").id, "1080p");
    assert_eq!(find_quality_preset("720p").width, 1280);
}

#[test]
fn default_bitrate_is_sane() {
    assert_eq!(default_bitrate_bps(1920, 1080, 30), 7_464_960);
    assert_eq!(default_bitrate_bps(3840, 2160, 60), 20_000_000);
    assert_eq!(default_bitrate_bps(640, 360, 15), 500_000);
}
