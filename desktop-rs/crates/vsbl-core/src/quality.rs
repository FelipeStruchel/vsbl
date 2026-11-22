//! Port of `web/src/quality.ts`: capture quality presets and fps options. The values are checked against a
//! JSON generated from the TypeScript by `tests/quality.rs` (fixture + `scripts/gen-quality-json.mjs`).

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QualityPreset {
    pub id: &'static str,
    pub label: &'static str,
    pub width: u32,
    pub height: u32,
    /// Shown next to the option as a caveat, not a block (the plan says `Option<String>`; `&'static str`
    /// lets the table be a plain `const`).
    pub warning: Option<&'static str>,
}

pub const QUALITY_PRESETS: [QualityPreset; 6] = [
    QualityPreset { id: "360p", label: "360p", width: 640, height: 360, warning: None },
    QualityPreset { id: "480p", label: "480p", width: 854, height: 480, warning: None },
    QualityPreset { id: "720p", label: "HD (720p)", width: 1280, height: 720, warning: None },
    QualityPreset { id: "1080p", label: "Full HD (1080p)", width: 1920, height: 1080, warning: None },
    QualityPreset { id: "1440p", label: "Quad HD (1440p)", width: 2560, height: 1440, warning: None },
    QualityPreset {
        id: "2160p",
        label: "4K (2160p)",
        width: 3840,
        height: 2160,
        warning: Some("Muito pesado para a maioria das conexões/CPUs -- use com cautela."),
    },
];

pub const DEFAULT_QUALITY_ID: &str = "1080p";
pub const FPS_OPTIONS: [u32; 4] = [15, 30, 45, 60];
pub const DEFAULT_FPS: u32 = 30;

/// Unknown id -> the default preset (1080p), like `findQualityPreset`.
pub fn find_quality_preset(id: &str) -> &'static QualityPreset {
    QUALITY_PRESETS
        .iter()
        .find(|q| q.id == id)
        .unwrap_or_else(|| QUALITY_PRESETS.iter().find(|q| q.id == DEFAULT_QUALITY_ID).expect("default preset exists"))
}

/// Bits per pixel per frame used to derive the encoder's target bitrate (screen content, H.264).
const BITS_PER_PIXEL: f64 = 0.12;

/// Starting / ceiling encoder bitrate for a preset and frame rate: 1080p30 ~ 7.5 Mbps, 1080p60 ~ 15 Mbps,
/// clamped to 0.5..=20 Mbps. Congestion control only ever lowers it from here (see `bitrate.rs`).
pub fn default_bitrate_bps(width: u32, height: u32, fps: u32) -> u32 {
    let bps = f64::from(width) * f64::from(height) * f64::from(fps) * BITS_PER_PIXEL;
    (bps as u32).clamp(500_000, 20_000_000)
}
