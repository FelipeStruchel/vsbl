#![cfg(windows)]

use openh264::decoder::Decoder;
use openh264::formats::YUVSource;
use std::sync::Mutex;
use vsbl_capture::encoder::{select_encoder, EncodedUnit, EncoderConfig, EncoderKind, VideoEncoder};
use vsbl_capture::video::VideoFrame;
use windows::Win32::Foundation::HMODULE;
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};

const W: u32 = 1920;
const H: u32 = 1080;

/// Serialises the tests: they share the GPU encoder and one of them mutates the environment.
static LOCK: Mutex<()> = Mutex::new(());

fn lock() -> std::sync::MutexGuard<'static, ()> {
    LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

struct Synth {
    dev: ID3D11Device,
    noise: Vec<u8>,
    buf: Vec<u8>,
}

impl Synth {
    fn new() -> Self {
        let mut dev = None;
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut dev),
                None,
                None,
            )
            .expect("D3D11CreateDevice");
        }
        let dev = dev.unwrap();
        let mut s = 0x2545F491u32;
        let noise = (0..(W * H) as usize)
            .map(|_| {
                s ^= s << 13;
                s ^= s >> 17;
                s ^= s << 5;
                (s >> 24) as u8
            })
            .collect();
        Self { dev, noise, buf: vec![0; (W * H * 4) as usize] }
    }

    /// Moving gradient + noise: hard enough that the rate controller always has to work.
    fn frame(&mut self, i: u32) -> VideoFrame {
        for y in 0..H as usize {
            for x in 0..W as usize {
                let n = self.noise[(y * W as usize + x + i as usize * 4099) % self.noise.len()] & 0x3f;
                let o = (y * W as usize + x) * 4;
                self.buf[o] = ((x as u32 + i * 3) as u8).wrapping_add(n);
                self.buf[o + 1] = ((y as u32 + i) as u8).wrapping_add(n);
                self.buf[o + 2] = (((x + y) as u32 / 4 + i * 2) as u8) ^ n;
                self.buf[o + 3] = 255;
            }
        }
        let desc = D3D11_TEXTURE2D_DESC {
            Width: W,
            Height: H,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_SHADER_RESOURCE.0 | D3D11_BIND_RENDER_TARGET.0) as u32, // what video.rs allocates
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let init = D3D11_SUBRESOURCE_DATA { pSysMem: self.buf.as_ptr().cast(), SysMemPitch: W * 4, SysMemSlicePitch: 0 };
        let mut tex = None;
        unsafe { self.dev.CreateTexture2D(&desc, Some(&init), Some(&mut tex)) }.expect("CreateTexture2D");
        VideoFrame { texture: tex.unwrap(), width: W, height: H, qpc_us: i as u64 * 33_333 }
    }
}

fn cfg(bitrate_bps: u32) -> EncoderConfig {
    EncoderConfig { width: W, height: H, fps: 30, bitrate_bps }
}

fn encode_n(enc: &mut dyn VideoEncoder, syn: &mut Synth, start: u32, n: u32) -> Vec<EncodedUnit> {
    let mut out = vec![];
    for i in start..start + n {
        let f = syn.frame(i);
        out.extend(enc.encode(&f).expect("encode"));
    }
    out
}

fn assert_all_decode(units: &[EncodedUnit]) {
    let mut dec = Decoder::new().expect("openh264 decoder");
    let mut frames = 0;
    for (i, u) in units.iter().enumerate() {
        let y = dec
            .decode(&u.data)
            .unwrap_or_else(|e| panic!("unit {i} failed to decode: {e}"))
            .unwrap_or_else(|| panic!("unit {i} produced no picture"));
        assert_eq!(y.dimensions(), (W as usize, H as usize));
        frames += 1;
    }
    assert_eq!(frames, units.len());
}

#[test]
fn a_120_frames_start_on_keyframe_and_all_decode() {
    let _g = lock();
    let mut syn = Synth::new();
    let mut enc = select_encoder(&cfg(8_000_000)).expect("select_encoder");
    let units = encode_n(enc.as_mut(), &mut syn, 0, 120);
    println!("encoder = {} ({:?}), units = {}", enc.name(), enc.kind(), units.len());
    assert_eq!(units.len(), 120, "one access unit per frame");
    assert!(units[0].keyframe, "first unit must be a keyframe");
    assert!(units[1..10].iter().all(|u| !u.keyframe), "GOP is long: no periodic keyframes early on");
    assert!(units.windows(2).all(|w| w[1].pts_us > w[0].pts_us), "pts preserved and increasing");
    assert_all_decode(&units);
}

#[test]
fn b_dev_machine_uses_the_hardware_encoder() {
    let _g = lock();
    let enc = select_encoder(&cfg(8_000_000)).expect("select_encoder");
    println!("ENCODER: kind={:?} name={}", enc.kind(), enc.name());
    assert_eq!(enc.kind(), EncoderKind::Hardware, "no hardware H.264 MFT usable on this machine");
    assert!(!enc.name().is_empty());
}

#[test]
fn c_request_keyframe_makes_next_unit_a_keyframe() {
    let _g = lock();
    let mut syn = Synth::new();
    let mut enc = select_encoder(&cfg(8_000_000)).expect("select_encoder");
    let first = encode_n(enc.as_mut(), &mut syn, 0, 10);
    assert!(first[0].keyframe);
    assert!(first[1..].iter().all(|u| !u.keyframe));
    enc.request_keyframe();
    let next = encode_n(enc.as_mut(), &mut syn, 10, 3);
    assert!(next[0].keyframe, "unit right after request_keyframe must be a keyframe");
    assert!(!next[1].keyframe && !next[2].keyframe);
    let mut all = first;
    all.extend(next);
    assert_all_decode(&all);
}

#[test]
fn d_set_bitrate_reduces_output_by_at_least_30_percent() {
    let _g = lock();
    let mut syn = Synth::new();
    let mut enc = select_encoder(&cfg(8_000_000)).expect("select_encoder");
    let _warm = encode_n(enc.as_mut(), &mut syn, 0, 15);
    let high: usize = encode_n(enc.as_mut(), &mut syn, 15, 60).iter().map(|u| u.data.len()).sum();
    enc.set_bitrate(2_000_000);
    let _settle = encode_n(enc.as_mut(), &mut syn, 75, 15);
    let low: usize = encode_n(enc.as_mut(), &mut syn, 90, 60).iter().map(|u| u.data.len()).sum();
    println!("60 frames @8Mbps = {high} B, @2Mbps = {low} B ({:.0}%)", low as f64 * 100.0 / high as f64);
    assert!(low as f64 <= high as f64 * 0.7, "high={high} low={low}");
}

#[test]
fn e_forced_software_path_works_without_panic() {
    let _g = lock();
    std::env::set_var("VSBL_FORCE_SOFTWARE_ENCODER", "1");
    let r = std::panic::catch_unwind(|| {
        let mut syn = Synth::new();
        let mut enc = select_encoder(&cfg(4_000_000)).expect("select_encoder");
        assert_eq!(enc.kind(), EncoderKind::Software);
        let mut units = encode_n(enc.as_mut(), &mut syn, 0, 8);
        assert!(units[0].keyframe);
        enc.request_keyframe();
        units.extend(encode_n(enc.as_mut(), &mut syn, 8, 2));
        assert!(units[8].keyframe, "software keyframe on demand");
        enc.set_bitrate(1_000_000);
        units.extend(encode_n(enc.as_mut(), &mut syn, 10, 2));
        assert_all_decode(&units);
    });
    std::env::remove_var("VSBL_FORCE_SOFTWARE_ENCODER");
    if let Err(p) = r {
        std::panic::resume_unwind(p);
    }
}

/// 9c: the NVENC MFT used to emit an IDR every `fps` frames because the GOP size was set after the
/// media types. With the codec properties set first only the initial keyframe appears.
#[test]
fn f_no_periodic_keyframes_but_on_demand_still_works() {
    let _g = lock();
    let mut syn = Synth::new();
    let frames: Vec<VideoFrame> = (0..4).map(|i| syn.frame(i)).collect();
    let mut enc = select_encoder(&EncoderConfig { width: W, height: H, fps: 60, bitrate_bps: 12_000_000 }).expect("select_encoder");
    let mut keys = vec![];
    for i in 0..200u32 {
        if i == 150 {
            enc.request_keyframe();
        }
        let f = VideoFrame { texture: frames[(i % 4) as usize].texture.clone(), width: W, height: H, qpc_us: 1_000_000 + i as u64 * 16_667 };
        for u in enc.encode(&f).expect("encode") {
            if u.keyframe {
                keys.push(i);
            }
        }
    }
    if enc.kind() == EncoderKind::Hardware {
        assert_eq!(keys, vec![0, 150], "only the first frame and the requested one are keyframes");
    } else {
        assert!(keys.contains(&0) && keys.contains(&150));
    }
}
