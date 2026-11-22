//! Smoothing of the congestion-control (GCC) bitrate target before it reaches the encoder.
//!
//! libwebrtc's pass-through only reports a target; on mostly static screen content it swings between
//! ~1.5 and ~18 Mbps within seconds, and every `set_bitrate` makes the hardware encoder reconfigure. So:
//!  1. clamp the target to `[MIN_BPS, ceiling]` (the ceiling is the preset's configured bitrate: we never
//!     ask the encoder for more than the user's quality choice);
//!  2. exponential moving average, `EMA_ALPHA` weight on the new sample (first sample seeds it);
//!  3. only emit when the smoothed value differs from the last applied one by more than `HYSTERESIS`
//!     (15%) AND at least `MIN_INTERVAL` has passed since the last apply.
//!
//! Simple on purpose; tune with real-network data in Gate A.
use std::time::{Duration, Instant};

pub const MIN_BPS: u32 = 500_000;
pub const EMA_ALPHA: f64 = 0.2;
pub const HYSTERESIS: f64 = 0.15;
pub const MIN_INTERVAL: Duration = Duration::from_millis(1000);

#[derive(Debug, Clone)]
pub struct BitrateSmoother {
    ceiling: u32,
    ema: Option<f64>,
    applied: u32,
    last_apply: Option<Instant>,
}

impl BitrateSmoother {
    /// `initial` is what the encoder was configured with (also the ceiling).
    pub fn new(initial: u32) -> Self {
        let ceiling = initial.max(MIN_BPS);
        Self { ceiling, ema: None, applied: initial, last_apply: None }
    }

    pub fn applied(&self) -> u32 {
        self.applied
    }

    /// Feeds a GCC target; returns `Some(bps)` when the encoder should be reconfigured.
    pub fn update(&mut self, target_bps: u32, now: Instant) -> Option<u32> {
        let t = f64::from(target_bps.clamp(MIN_BPS, self.ceiling));
        let ema = match self.ema {
            Some(prev) => prev + EMA_ALPHA * (t - prev),
            None => t,
        };
        self.ema = Some(ema);
        let smoothed = ema.round() as u32;
        let changed = (f64::from(smoothed) - f64::from(self.applied)).abs() > HYSTERESIS * f64::from(self.applied);
        let due = self.last_apply.is_none_or(|l| now.duration_since(l) >= MIN_INTERVAL);
        if changed && due {
            self.applied = smoothed;
            self.last_apply = Some(now);
            Some(smoothed)
        } else {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(base: Instant, ms: u64) -> Instant {
        base + Duration::from_millis(ms)
    }

    #[test]
    fn never_exceeds_ceiling_nor_goes_below_floor() {
        let t0 = Instant::now();
        let mut s = BitrateSmoother::new(8_000_000);
        assert_eq!(s.update(18_000_000, t0), None); // clamped to 8M == applied
        let mut s = BitrateSmoother::new(8_000_000);
        let v = s.update(100_000, t0).unwrap();
        assert_eq!(v, MIN_BPS);
    }

    #[test]
    fn small_changes_are_ignored() {
        let t0 = Instant::now();
        let mut s = BitrateSmoother::new(8_000_000);
        assert_eq!(s.update(7_500_000, t0), None); // 6% < 15%
    }

    #[test]
    fn rate_limited_to_one_apply_per_interval() {
        let t0 = Instant::now();
        let mut s = BitrateSmoother::new(8_000_000);
        assert!(s.update(2_000_000, t0).is_some());
        assert_eq!(s.update(1_000_000, at(t0, 500)), None);
        assert!(s.update(1_000_000, at(t0, 1000)).is_some());
    }

    #[test]
    fn swings_are_damped() {
        // GCC oscillating 1.5 <-> 18 Mbps (ceiling 8M): the applied value must stay well inside the band
        // and change far less often than the input.
        let t0 = Instant::now();
        let mut s = BitrateSmoother::new(8_000_000);
        let mut applies = 0;
        let (mut lo, mut hi) = (u32::MAX, 0);
        for i in 0..60u64 {
            let target = if i % 2 == 0 { 1_500_000 } else { 18_000_000 };
            if let Some(v) = s.update(target, at(t0, i * 250)) {
                applies += 1;
                lo = lo.min(v);
                hi = hi.max(v);
            }
        }
        assert!(applies <= 8, "applies={applies}");
        assert!(hi <= 8_000_000 && lo >= MIN_BPS);
    }

    #[test]
    fn follows_a_sustained_drop() {
        let t0 = Instant::now();
        let mut s = BitrateSmoother::new(8_000_000);
        for i in 0..40u64 {
            s.update(2_000_000, at(t0, i * 1000));
        }
        let a = s.applied();
        assert!((1_900_000..=2_300_000).contains(&a), "applied={a}");
    }
}
