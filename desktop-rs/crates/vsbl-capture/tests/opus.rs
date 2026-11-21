use opusic_sys as sys;
use vsbl_capture::opus::{OpusEncoder, FRAME_SAMPLES, FRAME_VALUES};

fn goertzel(x: &[f32], freq: f64, rate: f64) -> f64 {
    let w = 2.0 * std::f64::consts::PI * freq / rate;
    let c = 2.0 * w.cos();
    let (mut s1, mut s2) = (0.0f64, 0.0f64);
    for &v in x {
        let s = v as f64 + c * s1 - s2;
        s2 = s1;
        s1 = s;
    }
    s1 * s1 + s2 * s2 - c * s1 * s2
}

#[test]
fn sine_440_roundtrips_with_dominant_frequency() {
    let mut enc = OpusEncoder::new().unwrap();
    let mut err = 0;
    let dec = unsafe { sys::opus_decoder_create(48_000, 2, &mut err) };
    assert!(!dec.is_null() && err == 0);
    let mut left = Vec::new();
    for f in 0..50 {
        let mut pcm = Vec::with_capacity(FRAME_VALUES);
        for i in 0..FRAME_SAMPLES {
            let t = (f * FRAME_SAMPLES + i) as f32 / 48_000.0;
            let v = 0.5 * (2.0 * std::f32::consts::PI * 440.0 * t).sin();
            pcm.push(v);
            pcm.push(v);
        }
        let pkt = enc.encode(&pcm).expect("encode");
        assert!(!pkt.is_empty() && pkt.len() < 400, "packet {} bytes", pkt.len());
        let mut out = vec![0f32; FRAME_VALUES];
        let n = unsafe { sys::opus_decode_float(dec, pkt.as_ptr(), pkt.len() as i32, out.as_mut_ptr(), FRAME_SAMPLES as i32, 0) };
        assert_eq!(n as usize, FRAME_SAMPLES);
        left.extend(out.chunks(2).map(|c| c[0]));
    }
    unsafe { sys::opus_decoder_destroy(dec) };
    let tail = &left[9600..]; // skip the codec warm-up (200 ms)
    let (mut best, mut best_p) = (0.0f64, 0.0f64);
    let mut hz = 300.0;
    while hz <= 600.0 {
        let p = goertzel(tail, hz, 48_000.0);
        if p > best_p {
            best_p = p;
            best = hz;
        }
        hz += 1.0;
    }
    assert!((best - 440.0).abs() <= 5.0, "dominant {best} Hz");
}

#[test]
fn wrong_size_frame_is_err() {
    let mut enc = OpusEncoder::new().unwrap();
    assert!(enc.encode(&[0.0; 960]).is_err());
    assert!(enc.encode(&[0.0; 960 * 2 + 2]).is_err());
    assert!(enc.encode(&[]).is_err());
    assert!(enc.encode(&[0.0; 960 * 2]).is_ok());
}
