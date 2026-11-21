//! `--trace`: per-frame timestamps for the latency budget (Task 9c). Lines are buffered and printed
//! once a second by the sender tick, prefixed `TR*,` so the harness can split them from the CSV:
//!   TRCLOCK,<epoch_us>,<qpc_us>                      wall clock <-> QPC pairing (min-delta of 7 samples)
//!   TRC,seq,qpc_cap,t_cb,t_enc0,t_enc1,band_ms,key   capture side (QPC us); band_ms = host-page paint time
//!                                                    decoded from the captured pixels (u32 Date.now() mod 2^32)
//!   TRW,seq,t_w0,t_w1,bytes,key                      write_sample start/end (QPC us)
//! Only the 32 band values are ever read back from the frame (8 rows of the strip); no pixels are stored.
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

pub static ENABLED: AtomicBool = AtomicBool::new(false);
static LINES: Mutex<Vec<String>> = Mutex::new(Vec::new());

pub fn on() -> bool {
    ENABLED.load(Ordering::Relaxed)
}
pub fn push(l: String) {
    LINES.lock().unwrap().push(l);
}
pub fn flush() {
    let v = std::mem::take(&mut *LINES.lock().unwrap());
    if !v.is_empty() {
        println!("{}", v.join("\n"));
    }
}

/// 8 rows x `w` px of BGRA -> u32, same algorithm as tools/baseline/bands.mjs `decodeBands`.
pub fn decode_bands(px: &[u8], w: usize, rows: usize, pitch: usize) -> u32 {
    let mut ts = 0u32;
    for b in 0..32usize {
        let x0 = b * w / 32;
        let x1 = (b + 1) * w / 32;
        let q = (x1 - x0) / 4;
        let from = x0 + q;
        let to = (from + 1).max(x1 - q);
        let (mut sum, mut n) = (0f64, 0f64);
        for r in 0..rows {
            for x in from..to {
                let i = r * pitch + x * 4;
                sum += 0.299 * px[i + 2] as f64 + 0.587 * px[i + 1] as f64 + 0.114 * px[i] as f64;
                n += 1.0;
            }
        }
        ts = (ts << 1) | u32::from(sum / n >= 128.0);
    }
    ts
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn decodes_bands() {
        let (w, rows) = (320usize, 2usize);
        let ts: u32 = 0xA5C3_0F81;
        let mut px = vec![0u8; w * rows * 4];
        for r in 0..rows {
            for x in 0..w {
                let bit = (ts >> (31 - (x * 32 / w))) & 1;
                let v = if bit == 1 { 255 } else { 0 };
                let i = (r * w + x) * 4;
                px[i] = v; px[i + 1] = v; px[i + 2] = v; px[i + 3] = 255;
            }
        }
        assert_eq!(decode_bands(&px, w, rows, w * 4), ts);
    }
}

#[cfg(windows)]
pub use win::*;
#[cfg(windows)]
mod win {
    use windows::Win32::Graphics::Direct3D11::*;

    const CAL_ROWS: u32 = 328;
    const CAL_FRAMES: u32 = 40;

    /// Reads the 8-row band strip of a captured texture through a STAGING texture. The strip's row
    /// depends on window decorations/DPI, so unless `--trace-strip-y` is given it calibrates like the
    /// viewer does: for the first frames it reads 328 rows, decodes every 4th row offset and keeps the
    /// offsets whose value is a plausible recent Date.now() (< 3 s old) in >= 70% of the frames.
    pub struct StripReader {
        staging: Option<(ID3D11Texture2D, u32, u32, ID3D11DeviceContext)>, // tex, width, rows, ctx
        y: Option<u32>,
        cal_frames: u32,
        hits: Vec<u32>,
    }
    // SAFETY: the D3D11 device is multithread-protected and the reader is only used from the capture thread.
    unsafe impl Send for StripReader {}
    impl StripReader {
        pub fn new(y: Option<u32>) -> Self {
            Self { staging: None, y, cal_frames: 0, hits: vec![0; (CAL_ROWS as usize - 8) / 4 + 1] }
        }
        /// `now_ms`: Date.now() mod 2^32 at the time of the call (calibration only).
        pub fn read(&mut self, tex: &ID3D11Texture2D, now_ms: u32) -> Option<u32> {
            unsafe {
                let mut d = D3D11_TEXTURE2D_DESC::default();
                tex.GetDesc(&mut d);
                let rows = if self.y.is_some() { 8 } else { CAL_ROWS };
                if self.staging.as_ref().map(|s| (s.1, s.2)) != Some((d.Width, rows)) {
                    let dev = tex.GetDevice().ok()?;
                    let ctx = dev.GetImmediateContext().ok()?;
                    let sd = D3D11_TEXTURE2D_DESC {
                        Width: d.Width, Height: rows, MipLevels: 1, ArraySize: 1, Format: d.Format,
                        SampleDesc: d.SampleDesc, Usage: D3D11_USAGE_STAGING, BindFlags: 0,
                        CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32, MiscFlags: 0,
                    };
                    let mut t = None;
                    dev.CreateTexture2D(&sd, None, Some(&mut t)).ok()?;
                    self.staging = Some((t?, d.Width, rows, ctx));
                }
                let (st, w, rows, ctx) = self.staging.as_ref()?;
                let y0 = self.y.unwrap_or(0);
                let bx = D3D11_BOX { left: 0, top: y0, front: 0, right: *w, bottom: y0 + rows, back: 1 };
                ctx.CopySubresourceRegion(st, 0, 0, 0, 0, tex, 0, Some(&bx));
                let mut m = D3D11_MAPPED_SUBRESOURCE::default();
                ctx.Map(st, 0, D3D11_MAP_READ, 0, Some(&mut m)).ok()?;
                let pitch = m.RowPitch as usize;
                let px = std::slice::from_raw_parts(m.pData as *const u8, pitch * *rows as usize);
                let w = *w as usize;
                let out = if self.y.is_some() {
                    Some(super::decode_bands(px, w, 8, pitch))
                } else {
                    for (k, h) in self.hits.iter_mut().enumerate() {
                        let off = k * 4 * pitch;
                        let ts = super::decode_bands(&px[off..], w, 8, pitch);
                        if now_ms.wrapping_sub(ts) < 3000 {
                            *h += 1;
                        }
                    }
                    self.cal_frames += 1;
                    if self.cal_frames >= CAL_FRAMES {
                        let good: Vec<u32> = self.hits.iter().enumerate().filter(|(_, h)| **h * 10 >= CAL_FRAMES * 7).map(|(k, _)| k as u32 * 4).collect();
                        self.y = Some(good.get(good.len() / 2).copied().unwrap_or(44));
                        println!("TRSTRIP,{},{}", self.y.unwrap(), good.len());
                    }
                    None
                };
                ctx.Unmap(st, 0);
                out
            }
        }
    }
}
