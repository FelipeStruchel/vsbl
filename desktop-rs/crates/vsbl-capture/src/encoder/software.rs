//! CPU fallback: OpenH264. Last resort — the frame is read back from the GPU into a staging
//! texture, converted BGRA -> I420 (BT.709, limited range) and encoded on the CPU.

/// BGRA (row pitch `stride` bytes) -> planar I420, BT.709 limited range, fixed point.
/// `w`/`h` must be even. Chroma is the average of each 2x2 block.
pub fn bgra_to_i420(bgra: &[u8], stride: usize, w: usize, h: usize, out: &mut Vec<u8>) {
    debug_assert!(w.is_multiple_of(2) && h.is_multiple_of(2));
    let (ysz, csz) = (w * h, (w / 2) * (h / 2));
    out.resize(ysz + 2 * csz, 0);
    let (yp, rest) = out.split_at_mut(ysz);
    let (up, vp) = rest.split_at_mut(csz);
    for y in 0..h {
        let row = &bgra[y * stride..y * stride + w * 4];
        let yrow = &mut yp[y * w..(y + 1) * w];
        for (x, px) in row.as_chunks::<4>().0.iter().enumerate() {
            let (b, g, r) = (px[0] as i32, px[1] as i32, px[2] as i32);
            yrow[x] = (((47 * r + 157 * g + 16 * b + 128) >> 8) + 16).clamp(0, 255) as u8;
        }
    }
    for cy in 0..h / 2 {
        let r0 = &bgra[(2 * cy) * stride..];
        let r1 = &bgra[(2 * cy + 1) * stride..];
        for cx in 0..w / 2 {
            let (mut b, mut g, mut r) = (0i32, 0i32, 0i32);
            for row in [r0, r1] {
                for dx in 0..2 {
                    let o = (2 * cx + dx) * 4;
                    b += row[o] as i32;
                    g += row[o + 1] as i32;
                    r += row[o + 2] as i32;
                }
            }
            let (b, g, r) = ((b + 2) >> 2, (g + 2) >> 2, (r + 2) >> 2);
            up[cy * (w / 2) + cx] = (((-26 * r - 87 * g + 112 * b + 128) >> 8) + 128).clamp(0, 255) as u8;
            vp[cy * (w / 2) + cx] = (((112 * r - 102 * g - 10 * b + 128) >> 8) + 128).clamp(0, 255) as u8;
        }
    }
}

#[cfg(windows)]
pub use win::SoftwareEncoder;

#[cfg(windows)]
mod win {
    use super::bgra_to_i420;
    use crate::encoder::*;
    use crate::video::VideoFrame;
    use crate::CaptureError;
    use openh264::encoder::{
        BitRate, Encoder, EncoderConfig as OhConfig, FrameRate, FrameType, IntraFramePeriod,
        RateControlMode, UsageType,
    };
    use openh264::formats::YUVSlices;
    use openh264::{OpenH264API, Timestamp};
    use windows::core::Interface;
    use windows::Win32::Graphics::Direct3D11::{
        ID3D11Device, ID3D11Texture2D, D3D11_CPU_ACCESS_READ, D3D11_MAP_READ,
        D3D11_MAPPED_SUBRESOURCE, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
    };

    fn oh(e: openh264::Error) -> CaptureError {
        CaptureError::Video(format!("OpenH264: {e}"))
    }

    pub struct SoftwareEncoder {
        enc: Encoder,
        cfg: EncoderConfig,
        staging: Option<(ID3D11Texture2D, u32, u32, usize)>, // tex, w, h, device ptr
        yuv: Vec<u8>,
    }

    // SAFETY: OpenH264 handles and D3D11 (multithread-protected) interfaces are usable from
    // whichever single thread currently owns the encoder.
    unsafe impl Send for SoftwareEncoder {}

    fn make_encoder(cfg: &EncoderConfig) -> Result<Encoder, CaptureError> {
        let c = OhConfig::new()
            .bitrate(BitRate::from_bps(cfg.bitrate_bps))
            .max_frame_rate(FrameRate::from_hz(cfg.fps as f32))
            .rate_control_mode(RateControlMode::Bitrate)
            .usage_type(UsageType::ScreenContentRealTime)
            .skip_frames(false)
            .intra_frame_period(IntraFramePeriod::from_num_frames(gop_frames(cfg.fps)));
        Encoder::with_api_config(OpenH264API::from_source(), c).map_err(oh)
    }

    impl SoftwareEncoder {
        pub fn new(cfg: &EncoderConfig) -> Result<Self, CaptureError> {
            Ok(Self { enc: make_encoder(cfg)?, cfg: *cfg, staging: None, yuv: Vec::new() })
        }

        fn staging_for(&mut self, dev: &ID3D11Device, w: u32, h: u32) -> Result<ID3D11Texture2D, CaptureError> {
            let key = dev.as_raw() as usize;
            if let Some((t, sw, sh, sk)) = &self.staging {
                if (*sw, *sh, *sk) == (w, h, key) {
                    return Ok(t.clone());
                }
            }
            let desc = D3D11_TEXTURE2D_DESC {
                Width: w,
                Height: h,
                MipLevels: 1,
                ArraySize: 1,
                Format: windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: windows::Win32::Graphics::Dxgi::Common::DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                Usage: D3D11_USAGE_STAGING,
                BindFlags: 0,
                CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                MiscFlags: 0,
            };
            let mut t = None;
            unsafe { dev.CreateTexture2D(&desc, None, Some(&mut t)) }
                .map_err(|e| CaptureError::Video(format!("staging texture: {e}")))?;
            let t = t.ok_or_else(|| CaptureError::Video("staging texture vazia".into()))?;
            self.staging = Some((t.clone(), w, h, key));
            Ok(t)
        }
    }

    impl VideoEncoder for SoftwareEncoder {
        fn encode(&mut self, frame: &VideoFrame) -> Result<Vec<EncodedUnit>, CaptureError> {
            let (w, h) = ((frame.width & !1) as usize, (frame.height & !1) as usize);
            if w == 0 || h == 0 {
                return Err(CaptureError::Video("frame vazio".into()));
            }
            let dev = unsafe { frame.texture.GetDevice() }
                .map_err(|e| CaptureError::Video(format!("GetDevice: {e}")))?;
            let staging = self.staging_for(&dev, frame.width, frame.height)?;
            let ctx = unsafe { dev.GetImmediateContext() }
                .map_err(|e| CaptureError::Video(format!("GetImmediateContext: {e}")))?;
            unsafe { ctx.CopyResource(&staging, &frame.texture) };
            let mut m = D3D11_MAPPED_SUBRESOURCE::default();
            unsafe { ctx.Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut m)) }
                .map_err(|e| CaptureError::Video(format!("Map: {e}")))?;
            let stride = m.RowPitch as usize;
            let src = unsafe { std::slice::from_raw_parts(m.pData as *const u8, stride * frame.height as usize) };
            bgra_to_i420(src, stride, w, h, &mut self.yuv);
            unsafe { ctx.Unmap(&staging, 0) };

            let ysz = w * h;
            let csz = ysz / 4;
            let yuv = YUVSlices::new(
                (&self.yuv[..ysz], &self.yuv[ysz..ysz + csz], &self.yuv[ysz + csz..]),
                (w, h),
                (w, w / 2, w / 2),
            );
            let ts = Timestamp::from_millis(frame.qpc_us / 1000);
            let bs = self.enc.encode_at(&yuv, ts).map_err(oh)?;
            let data = bs.to_vec();
            if data.is_empty() || matches!(bs.frame_type(), FrameType::Skip | FrameType::Invalid) {
                return Ok(vec![]);
            }
            let keyframe = annexb_is_keyframe(&data);
            Ok(vec![EncodedUnit { data, keyframe, pts_us: frame.qpc_us }])
        }

        fn set_bitrate(&mut self, bps: u32) {
            self.cfg.bitrate_bps = bps;
            let mut info = openh264_sys2::SBitrateInfo { iLayer: openh264_sys2::SPATIAL_LAYER_ALL, iBitrate: bps as i32 };
            // SAFETY: documented ENCODER_OPTION_BITRATE option with an SBitrateInfo argument.
            let r = unsafe {
                self.enc.raw_api().set_option(
                    openh264_sys2::ENCODER_OPTION_BITRATE,
                    &mut info as *mut _ as *mut std::os::raw::c_void,
                )
            };
            if r != 0 {
                eprintln!("vsbl-capture: OpenH264 set_bitrate falhou ({r})");
            }
        }

        fn request_keyframe(&mut self) {
            self.enc.force_intra_frame();
        }

        fn kind(&self) -> EncoderKind {
            EncoderKind::Software
        }

        fn name(&self) -> String {
            "OpenH264 (software)".into()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::bgra_to_i420;

    fn solid(w: usize, h: usize, b: u8, g: u8, r: u8) -> Vec<u8> {
        (0..w * h).flat_map(|_| [b, g, r, 255]).collect()
    }

    #[test]
    fn black_and_white_map_to_limited_range() {
        let mut out = vec![];
        bgra_to_i420(&solid(4, 4, 0, 0, 0), 16, 4, 4, &mut out);
        assert_eq!(out.len(), 4 * 4 * 3 / 2);
        assert_eq!((out[0], out[16], out[20]), (16, 128, 128));
        bgra_to_i420(&solid(4, 4, 255, 255, 255), 16, 4, 4, &mut out);
        assert!(out[0] >= 234 && out[0] <= 236, "Y={}", out[0]);
        assert!((out[16] as i32 - 128).abs() <= 1 && (out[20] as i32 - 128).abs() <= 1);
    }

    #[test]
    fn red_has_high_v_low_u() {
        let mut out = vec![];
        bgra_to_i420(&solid(2, 2, 0, 0, 255), 8, 2, 2, &mut out);
        assert!(out[5] > 200, "V={}", out[5]); // v plane starts after 4 Y + 1 U
        assert!(out[4] < 110, "U={}", out[4]);
    }

    #[test]
    fn honours_row_pitch_padding() {
        let (w, h, stride) = (2usize, 2usize, 12usize);
        let mut buf = vec![255u8; stride * h]; // padding bytes are garbage
        for y in 0..h {
            for x in 0..w {
                buf[y * stride + x * 4..y * stride + x * 4 + 4].copy_from_slice(&[0, 0, 0, 255]);
            }
        }
        let mut out = vec![];
        bgra_to_i420(&buf, stride, w, h, &mut out);
        assert_eq!(&out[..4], &[16, 16, 16, 16]);
    }
}
