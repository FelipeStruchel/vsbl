//! Media Foundation hardware H.264 encoder (NVENC / AMF / QSV MFTs).
//!
//! Data path, all on the GPU: captured BGRA texture -> `ID3D11VideoProcessor` (BGRA -> NV12,
//! BT.709 limited) into a small ring of NV12 textures -> `IMFSample` wrapping the texture
//! (`MFCreateDXGISurfaceBuffer`) -> hardware MFT bound to the same device through an
//! `IMFDXGIDeviceManager`. Nothing is copied to system memory except the compressed output.
//!
//! The MFT must live on the same D3D11 device as the source textures, but `select_encoder`
//! has no device. So `probe` validates a hardware MFT end to end on a private device (this is
//! what decides `kind() == Hardware`), and the encoder re-binds to the capture device lazily
//! on the first frame (and again if the device or frame size ever changes).

use super::*;
use crate::video::VideoFrame;
use crate::CaptureError;
use std::collections::VecDeque;
use std::mem::ManuallyDrop;
use std::time::{Duration, Instant};
use windows::core::{Interface, GUID, PWSTR, VARIANT};
use windows::Win32::Foundation::{HMODULE, RECT};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_FORMAT_NV12, DXGI_RATIONAL, DXGI_SAMPLE_DESC,
};
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::{CoIncrementMTAUsage, CoTaskMemFree};

const RING: usize = 4;
const NEED_INPUT_TIMEOUT: Duration = Duration::from_secs(2);
const OUTPUT_TIMEOUT: Duration = Duration::from_millis(500);
/// Wait for an output right after a frame was skipped (about one frame period at 30 fps).
const SKIP_OUTPUT_TIMEOUT: Duration = Duration::from_millis(40);

fn err(ctx: &str, e: windows::core::Error) -> CaptureError {
    CaptureError::Video(format!("{ctx}: {e}"))
}

fn pack(hi: u32, lo: u32) -> u64 {
    ((hi as u64) << 32) | lo as u64
}

fn mf_startup() -> Result<(), CaptureError> {
    static ONCE: std::sync::OnceLock<Result<(), String>> = std::sync::OnceLock::new();
    ONCE.get_or_init(|| unsafe {
        let _ = CoIncrementMTAUsage();
        MFStartup(MF_VERSION, MFSTARTUP_FULL).map_err(|e| e.to_string())
    })
    .clone()
    .map_err(|e| CaptureError::Video(format!("MFStartup: {e}")))
}

fn even(v: u32) -> u32 {
    v & !1
}

// ---------- BGRA -> NV12 on the GPU ----------

struct Slot {
    out_view: ID3D11VideoProcessorOutputView,
    sample: IMFSample,
}

struct Converter {
    vctx: ID3D11VideoContext,
    vdev: ID3D11VideoDevice,
    enumerator: ID3D11VideoProcessorEnumerator,
    vp: ID3D11VideoProcessor,
    ring: Vec<Slot>,
    next: usize,
}

impl Converter {
    fn new(dev: &ID3D11Device, w: u32, h: u32, fps: u32) -> Result<Self, CaptureError> {
        let vdev: ID3D11VideoDevice = dev.cast().map_err(|e| err("ID3D11VideoDevice", e))?;
        let ctx = unsafe { dev.GetImmediateContext() }.map_err(|e| err("GetImmediateContext", e))?;
        let vctx: ID3D11VideoContext = ctx.cast().map_err(|e| err("ID3D11VideoContext", e))?;
        let cd = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
            InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
            InputFrameRate: DXGI_RATIONAL { Numerator: fps, Denominator: 1 },
            InputWidth: w,
            InputHeight: h,
            OutputFrameRate: DXGI_RATIONAL { Numerator: fps, Denominator: 1 },
            OutputWidth: w,
            OutputHeight: h,
            Usage: D3D11_VIDEO_USAGE_OPTIMAL_SPEED,
        };
        let enumerator = unsafe { vdev.CreateVideoProcessorEnumerator(&cd) }
            .map_err(|e| err("CreateVideoProcessorEnumerator", e))?;
        let vp = unsafe { vdev.CreateVideoProcessor(&enumerator, 0) }
            .map_err(|e| err("CreateVideoProcessor", e))?;
        let rect = RECT { left: 0, top: 0, right: w as i32, bottom: h as i32 };
        unsafe {
            vctx.VideoProcessorSetStreamSourceRect(&vp, 0, true, Some(&rect));
            vctx.VideoProcessorSetStreamDestRect(&vp, 0, true, Some(&rect));
            vctx.VideoProcessorSetOutputTargetRect(&vp, true, Some(&rect));
            // Input: full-range RGB. Output: BT.709, limited (16-235) range.
            vctx.VideoProcessorSetStreamColorSpace(&vp, 0, &D3D11_VIDEO_PROCESSOR_COLOR_SPACE { _bitfield: 0 });
            // bit2 = YCbCr_Matrix (1 = BT.709), bits 4-5 = Nominal_Range (1 = 16-235)
            vctx.VideoProcessorSetOutputColorSpace(&vp, &D3D11_VIDEO_PROCESSOR_COLOR_SPACE { _bitfield: 0b100 | (1 << 4) });
        }
        let desc = D3D11_TEXTURE2D_DESC {
            Width: w,
            Height: h,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_NV12,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let mut ring = Vec::with_capacity(RING);
        for _ in 0..RING {
            let mut tex = None;
            unsafe { dev.CreateTexture2D(&desc, None, Some(&mut tex)) }.map_err(|e| err("NV12 CreateTexture2D", e))?;
            let tex: ID3D11Texture2D = tex.ok_or_else(|| CaptureError::Video("NV12 texture vazia".into()))?;
            let od = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                Anonymous: D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0 {
                    Texture2D: D3D11_TEX2D_VPOV { MipSlice: 0 },
                },
            };
            let mut ov = None;
            unsafe { vdev.CreateVideoProcessorOutputView(&tex, &enumerator, &od, Some(&mut ov)) }
                .map_err(|e| err("CreateVideoProcessorOutputView", e))?;
            let out_view = ov.ok_or_else(|| CaptureError::Video("output view vazia".into()))?;
            let buffer = unsafe { MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, &tex, 0, false) }
                .map_err(|e| err("MFCreateDXGISurfaceBuffer", e))?;
            // Some MFTs read the buffer length: report the NV12 frame size.
            unsafe { buffer.SetCurrentLength(w * h * 3 / 2) }.ok();
            let sample = unsafe { MFCreateSample() }.map_err(|e| err("MFCreateSample", e))?;
            unsafe { sample.AddBuffer(&buffer) }.map_err(|e| err("AddBuffer", e))?;
            ring.push(Slot { out_view, sample });
        }
        Ok(Self { vctx, vdev, enumerator, vp, ring, next: 0 })
    }

    /// Converts `src` into the next ring slot and returns its sample (timestamps unset).
    fn convert(&mut self, src: &ID3D11Texture2D) -> Result<IMFSample, CaptureError> {
        let slot = &self.ring[self.next];
        self.next = (self.next + 1) % RING;
        let vd = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
            FourCC: 0,
            ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
            Anonymous: D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0 {
                Texture2D: D3D11_TEX2D_VPIV { MipSlice: 0, ArraySlice: 0 },
            },
        };
        let mut iv = None;
        unsafe { self.vdev.CreateVideoProcessorInputView(src, &self.enumerator, &vd, Some(&mut iv)) }
            .map_err(|e| err("CreateVideoProcessorInputView", e))?;
        let stream = D3D11_VIDEO_PROCESSOR_STREAM {
            Enable: true.into(),
            pInputSurface: ManuallyDrop::new(iv),
            ..Default::default()
        };
        let mut stream = stream;
        let r = unsafe { self.vctx.VideoProcessorBlt(&self.vp, &slot.out_view, 0, std::slice::from_ref(&stream)) };
        // `stream` holds one reference to the input view through ManuallyDrop; release it.
        unsafe { ManuallyDrop::drop(&mut stream.pInputSurface) };
        r.map_err(|e| err("VideoProcessorBlt", e))?;
        Ok(slot.sample.clone())
    }
}

// ---------- MFT ----------

struct Inner {
    transform: IMFTransform,
    codec: Option<ICodecAPI>,
    events: Option<IMFMediaEventGenerator>,
    is_async: bool,
    conv: Converter,
    device: ID3D11Device,
    _manager: IMFDXGIDeviceManager,
    out_sample: Option<IMFSample>, // used only when the MFT does not allocate its own output
    seq_header: Vec<u8>,
    need_input: u32,
    tracker: OutputTracker,
    pending: VecDeque<EncodedUnit>,
    name: String,
    frame_dur_100ns: i64,
}

// SAFETY: Media Foundation transforms and D3D11 interfaces here are free-threaded (MTA) and the
// device is multithread-protected; the encoder is only ever driven from one thread at a time.
unsafe impl Send for Inner {}

fn set_codec(codec: &Option<ICodecAPI>, key: &GUID, v: VARIANT, what: &str) {
    if let Some(c) = codec {
        if let Err(e) = unsafe { c.SetValue(key, &v) } {
            eprintln!("vsbl-capture: MFT não aceitou {what}: {e}");
        }
    }
}

fn string_attr(attrs: &IMFAttributes, key: &GUID) -> Option<String> {
    let (mut p, mut n) = (PWSTR::null(), 0u32);
    unsafe { attrs.GetAllocatedString(key, &mut p, &mut n) }.ok()?;
    let s = unsafe { p.to_string() }.ok();
    unsafe { CoTaskMemFree(Some(p.0 as *const _)) };
    s
}

fn hardware_activates() -> Result<Vec<IMFActivate>, CaptureError> {
    mf_startup()?;
    let info = MFT_REGISTER_TYPE_INFO { guidMajorType: MFMediaType_Video, guidSubtype: MFVideoFormat_H264 };
    let mut arr: *mut Option<IMFActivate> = std::ptr::null_mut();
    let mut n = 0u32;
    unsafe {
        MFTEnumEx(
            MFT_CATEGORY_VIDEO_ENCODER,
            MFT_ENUM_FLAG(MFT_ENUM_FLAG_HARDWARE.0 | MFT_ENUM_FLAG_SORTANDFILTER.0),
            None,
            Some(&info),
            &mut arr,
            &mut n,
        )
    }
    .map_err(|e| err("MFTEnumEx", e))?;
    let mut out = Vec::new();
    if !arr.is_null() {
        for i in 0..n as usize {
            // Take ownership of each reference, then free the array itself.
            if let Some(a) = unsafe { std::ptr::read(arr.add(i)) } {
                out.push(a);
            }
        }
        unsafe { CoTaskMemFree(Some(arr as *const _)) };
    }
    Ok(out)
}

fn make_device() -> Result<ID3D11Device, CaptureError> {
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
    }
    .map_err(|e| err("D3D11CreateDevice", e))?;
    dev.ok_or_else(|| CaptureError::Video("D3D11CreateDevice sem device".into()))
}

impl Inner {
    fn build(cfg: &EncoderConfig, device: &ID3D11Device) -> Result<Inner, CaptureError> {
        let activates = hardware_activates()?;
        if activates.is_empty() {
            return Err(CaptureError::NoEncoder);
        }
        let mut last = CaptureError::NoEncoder;
        for act in &activates {
            match Self::build_with(cfg, device, act) {
                Ok(i) => return Ok(i),
                Err(e) => {
                    let n = act.cast::<IMFAttributes>()
                        .ok()
                        .and_then(|a| string_attr(&a, &MFT_FRIENDLY_NAME_Attribute))
                        .unwrap_or_default();
                    eprintln!("vsbl-capture: MFT '{n}' descartado: {e}");
                    last = e;
                }
            }
        }
        Err(last)
    }

    fn build_with(cfg: &EncoderConfig, device: &ID3D11Device, act: &IMFActivate) -> Result<Inner, CaptureError> {
        let aattrs: IMFAttributes = act.cast().map_err(|e| err("IMFActivate attrs", e))?;
        let friendly = string_attr(&aattrs, &MFT_FRIENDLY_NAME_Attribute).unwrap_or_else(|| "?".into());
        let vendor = string_attr(&aattrs, &MFT_ENUM_HARDWARE_VENDOR_ID_Attribute).unwrap_or_default();
        let name = if vendor.is_empty() { friendly } else { format!("{friendly} [{vendor}]") };

        if let Ok(mt) = device.cast::<ID3D11Multithread>() {
            unsafe {
                let _ = mt.SetMultithreadProtected(true);
            }
        }
        let transform: IMFTransform = unsafe { act.ActivateObject() }.map_err(|e| err("ActivateObject", e))?;
        let tattrs = unsafe { transform.GetAttributes() }.ok();
        let is_async = tattrs
            .as_ref()
            .map(|a| unsafe { a.GetUINT32(&MF_TRANSFORM_ASYNC) }.unwrap_or(0) == 1)
            .unwrap_or(false);
        if let Some(a) = &tattrs {
            if is_async {
                unsafe { a.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1) }.map_err(|e| err("ASYNC_UNLOCK", e))?;
            }
            let _ = unsafe { a.SetUINT32(&MF_LOW_LATENCY, 1) };
        }

        // D3D11 device manager: the MFT reads/writes our textures directly.
        let (mut token, mut mgr) = (0u32, None);
        unsafe { MFCreateDXGIDeviceManager(&mut token, &mut mgr) }.map_err(|e| err("MFCreateDXGIDeviceManager", e))?;
        let mgr = mgr.ok_or_else(|| CaptureError::Video("device manager vazio".into()))?;
        unsafe { mgr.ResetDevice(device, token) }.map_err(|e| err("ResetDevice", e))?;
        unsafe { transform.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, mgr.as_raw() as usize) }
            .map_err(|e| err("SET_D3D_MANAGER (MFT não aceita este adaptador?)", e))?;

        // Low-latency, CBR, no B-frames, long GOP. These MUST be set before the media types: the NVENC
        // MFT ignores AVEncMPVGOPSize set afterwards and falls back to its default of one IDR per
        // `fps` frames (Task 9c: 5 IDRs in 300 frames at 60 fps; 1 when set first).
        let codec: Option<ICodecAPI> = transform.cast().ok();
        set_codec(&codec, &CODECAPI_AVLowLatencyMode, VARIANT::from(true), "LowLatencyMode");
        set_codec(&codec, &CODECAPI_AVEncCommonRateControlMode, VARIANT::from(eAVEncCommonRateControlMode_CBR.0 as u32), "CBR");
        set_codec(&codec, &CODECAPI_AVEncCommonMeanBitRate, VARIANT::from(cfg.bitrate_bps), "bitrate");
        // Some MFTs (NVENC) reject this knob because they never emit B-frames in low-latency mode.
        if let Some(c) = &codec {
            let _ = unsafe { c.SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &VARIANT::from(0u32)) };
        }
        set_codec(&codec, &CODECAPI_AVEncMPVGOPSize, VARIANT::from(gop_frames(cfg.fps)), "GOP");

        // Output (H.264) type first, then input (NV12).
        let (w, h) = (cfg.width, cfg.height);
        let out_t = unsafe { MFCreateMediaType() }.map_err(|e| err("MFCreateMediaType", e))?;
        unsafe {
            out_t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).map_err(|e| err("out major", e))?;
            out_t.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264).map_err(|e| err("out subtype", e))?;
            out_t.SetUINT32(&MF_MT_AVG_BITRATE, cfg.bitrate_bps).map_err(|e| err("out bitrate", e))?;
            out_t.SetUINT64(&MF_MT_FRAME_SIZE, pack(w, h)).map_err(|e| err("out size", e))?;
            out_t.SetUINT64(&MF_MT_FRAME_RATE, pack(cfg.fps, 1)).map_err(|e| err("out fps", e))?;
            out_t.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1)).map_err(|e| err("out par", e))?;
            out_t.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32).map_err(|e| err("out interlace", e))?;
            out_t.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_High.0 as u32).map_err(|e| err("out profile", e))?;
            transform.SetOutputType(0, &out_t, 0).map_err(|e| err("SetOutputType", e))?;
        }
        let in_t = unsafe { MFCreateMediaType() }.map_err(|e| err("MFCreateMediaType", e))?;
        unsafe {
            in_t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).map_err(|e| err("in major", e))?;
            in_t.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12).map_err(|e| err("in subtype", e))?;
            in_t.SetUINT64(&MF_MT_FRAME_SIZE, pack(w, h)).map_err(|e| err("in size", e))?;
            in_t.SetUINT64(&MF_MT_FRAME_RATE, pack(cfg.fps, 1)).map_err(|e| err("in fps", e))?;
            in_t.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1)).map_err(|e| err("in par", e))?;
            in_t.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32).map_err(|e| err("in interlace", e))?;
            transform.SetInputType(0, &in_t, 0).map_err(|e| err("SetInputType NV12", e))?;
        }

        let seq_header = unsafe { transform.GetOutputCurrentType(0) }
            .ok()
            .map(|t| {
                let mut buf = vec![0u8; 512];
                let mut n = 0u32;
                match unsafe { t.GetBlob(&MF_MT_MPEG_SEQUENCE_HEADER, &mut buf, Some(&mut n)) } {
                    Ok(()) => {
                        buf.truncate(n as usize);
                        buf
                    }
                    Err(_) => Vec::new(),
                }
            })
            .unwrap_or_default();

        let provides = unsafe { transform.GetOutputStreamInfo(0) }
            .map(|i| {
                let f = i.dwFlags;
                let size = i.cbSize;
                (
                    f & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32 | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES.0 as u32) != 0,
                    size,
                )
            })
            .unwrap_or((true, 0));
        let out_sample = if provides.0 {
            None
        } else {
            let s = unsafe { MFCreateSample() }.map_err(|e| err("out sample", e))?;
            let b = unsafe { MFCreateMemoryBuffer(provides.1.max(1 << 20)) }.map_err(|e| err("out buffer", e))?;
            unsafe { s.AddBuffer(&b) }.map_err(|e| err("out AddBuffer", e))?;
            Some(s)
        };

        let conv = Converter::new(device, w, h, cfg.fps)?;
        let events: Option<IMFMediaEventGenerator> = if is_async { transform.cast().ok() } else { None };
        unsafe {
            transform.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0).ok();
            transform
                .ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)
                .map_err(|e| err("BEGIN_STREAMING", e))?;
            transform
                .ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)
                .map_err(|e| err("START_OF_STREAM", e))?;
        }
        Ok(Inner {
            transform,
            codec,
            events,
            is_async,
            conv,
            device: device.clone(),
            _manager: mgr,
            out_sample,
            seq_header,
            need_input: 0,
            tracker: OutputTracker::default(),
            pending: VecDeque::new(),
            name,
            frame_dur_100ns: 10_000_000 / cfg.fps.max(1) as i64,
        })
    }

    fn pull_output(&mut self) -> Result<Option<EncodedUnit>, CaptureError> {
        let mut buf = MFT_OUTPUT_DATA_BUFFER {
            dwStreamID: 0,
            pSample: ManuallyDrop::new(self.out_sample.clone()),
            dwStatus: 0,
            pEvents: ManuallyDrop::new(None),
        };
        let mut status = 0u32;
        let r = unsafe { self.transform.ProcessOutput(0, std::slice::from_mut(&mut buf), &mut status) };
        let sample = unsafe { ManuallyDrop::take(&mut buf.pSample) };
        let _events = unsafe { ManuallyDrop::take(&mut buf.pEvents) };
        match r {
            Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(None),
            Err(e) => return Err(err("ProcessOutput", e)),
            Ok(()) => {}
        }
        let Some(sample) = sample else { return Ok(None) };
        let media = unsafe { sample.ConvertToContiguousBuffer() }.map_err(|e| err("ConvertToContiguousBuffer", e))?;
        let (mut p, mut len) = (std::ptr::null_mut::<u8>(), 0u32);
        unsafe { media.Lock(&mut p, None, Some(&mut len)) }.map_err(|e| err("Lock", e))?;
        let data = unsafe { std::slice::from_raw_parts(p, len as usize) }.to_vec();
        unsafe { media.Unlock() }.ok();
        if self.out_sample.is_some() {
            unsafe { media.SetCurrentLength(0) }.ok();
        }
        if data.is_empty() {
            return Ok(None);
        }
        let t100 = unsafe { sample.GetSampleTime() }.unwrap_or(0);
        let fifo = self.tracker.on_output();
        let pts_us = if t100 > 0 { (t100 / 10) as u64 } else { fifo.unwrap_or(0) };
        let data = ensure_parameter_sets(data, &self.seq_header);
        let keyframe = annexb_is_keyframe(&data);
        Ok(Some(EncodedUnit { data, keyframe, pts_us }))
    }

    /// Drains every event currently queued. Returns whether anything was handled.
    fn poll_events(&mut self) -> Result<bool, CaptureError> {
        let Some(gen) = self.events.clone() else { return Ok(false) };
        let mut any = false;
        loop {
            match unsafe { gen.GetEvent(MF_EVENT_FLAG_NO_WAIT) } {
                Ok(ev) => {
                    any = true;
                    match unsafe { ev.GetType() }.unwrap_or(0) {
                        t if t == METransformNeedInput.0 as u32 => self.need_input += 1,
                        t if t == METransformHaveOutput.0 as u32 => {
                            // pull_output() accounts the output (inflight / timestamp queue) itself.
                            if let Some(u) = self.pull_output()? {
                                self.pending.push_back(u);
                            } else {
                                self.tracker.on_output();
                            }
                        }
                        _ => {}
                    }
                }
                Err(e) if e.code() == MF_E_NO_EVENTS_AVAILABLE => break,
                Err(e) => return Err(err("GetEvent", e)),
            }
        }
        Ok(any)
    }

    /// Spins briefly (latency), then sleeps 1 ms at a time, until `done` or the timeout.
    fn wait_until(&mut self, timeout: Duration, done: impl Fn(&Inner) -> bool) -> Result<bool, CaptureError> {
        let start = Instant::now();
        loop {
            self.poll_events()?;
            if done(self) {
                return Ok(true);
            }
            let el = start.elapsed();
            if el > timeout {
                return Ok(false);
            }
            if el < Duration::from_millis(3) {
                std::thread::yield_now();
            } else {
                std::thread::sleep(Duration::from_millis(1));
            }
        }
    }

    fn encode(&mut self, frame: &VideoFrame, force_key: bool) -> Result<Vec<EncodedUnit>, CaptureError> {
        if self.is_async {
            self.poll_events()?;
            if self.need_input == 0
                && !self.wait_until(NEED_INPUT_TIMEOUT, |s| s.need_input > 0)?
            {
                return Err(CaptureError::Video("MFT não pediu entrada (travado?)".into()));
            }
        }
        let sample = self.conv.convert(&frame.texture)?;
        unsafe {
            sample.SetSampleTime((frame.qpc_us as i64).saturating_mul(10)).map_err(|e| err("SetSampleTime", e))?;
            sample.SetSampleDuration(self.frame_dur_100ns).map_err(|e| err("SetSampleDuration", e))?;
        }
        if force_key {
            set_codec(&self.codec, &CODECAPI_AVEncVideoForceKeyFrame, VARIANT::from(1u32), "keyframe");
        }
        if self.is_async {
            unsafe { self.transform.ProcessInput(0, &sample, 0) }.map_err(|e| err("ProcessInput", e))?;
            self.need_input = self.need_input.saturating_sub(1);
            self.tracker.on_input(frame.qpc_us);
            // Low-latency hardware encoders answer 1:1; wait (bounded) for this frame's output. No output
            // in time = the encoder skipped the frame (rate control / driver quirk): resync instead of
            // leaving `inflight` stuck, which would make every later frame wait the full timeout.
            let budget = self.tracker.wait_budget(OUTPUT_TIMEOUT, SKIP_OUTPUT_TIMEOUT);
            if !self.wait_until(budget, |s| s.tracker.inflight() == 0)? {
                eprintln!("vsbl-capture: MFT sem saída para um frame (descartado pelo encoder?); ressincronizando");
                self.tracker
                    .on_timeout()
                    .map_err(|n| CaptureError::Video(format!("MFT sem saída há {n} frames seguidos (travado)")))?;
            }
        } else {
            self.tracker.push_pts(frame.qpc_us);
            match unsafe { self.transform.ProcessInput(0, &sample, 0) } {
                Ok(()) => {}
                Err(e) if e.code() == MF_E_NOTACCEPTING => {
                    while let Some(u) = self.pull_output()? {
                        self.pending.push_back(u);
                    }
                    unsafe { self.transform.ProcessInput(0, &sample, 0) }.map_err(|e| err("ProcessInput", e))?;
                }
                Err(e) => return Err(err("ProcessInput", e)),
            }
            while let Some(u) = self.pull_output()? {
                self.pending.push_back(u);
            }
        }
        Ok(self.pending.drain(..).collect())
    }

    fn set_bitrate(&self, bps: u32) {
        set_codec(&self.codec, &CODECAPI_AVEncCommonMeanBitRate, VARIANT::from(bps), "bitrate");
    }
}

impl Drop for Inner {
    fn drop(&mut self) {
        unsafe {
            let _ = self.transform.ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
            let _ = self.transform.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            let _ = self.transform.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, 0);
        }
    }
}

pub struct MfEncoder {
    cfg: EncoderConfig,
    inner: Option<Inner>,
    force_key: bool,
    name: String,
}

impl MfEncoder {
    /// Validates that a hardware MFT initialises end to end (on a private D3D11 device).
    pub fn probe(cfg: &EncoderConfig) -> Result<Self, CaptureError> {
        let c = EncoderConfig { width: even(cfg.width), height: even(cfg.height), ..*cfg };
        let dev = make_device()?;
        let inner = Inner::build(&c, &dev)?;
        let name = inner.name.clone();
        Ok(Self { cfg: c, inner: Some(inner), force_key: true, name })
    }
}

impl VideoEncoder for MfEncoder {
    fn encode(&mut self, frame: &VideoFrame) -> Result<Vec<EncodedUnit>, CaptureError> {
        let (w, h) = (even(frame.width), even(frame.height));
        if w == 0 || h == 0 {
            return Err(CaptureError::Video("frame vazio".into()));
        }
        let dev = unsafe { frame.texture.GetDevice() }.map_err(|e| err("GetDevice", e))?;
        let stale = match &self.inner {
            Some(i) => i.device.as_raw() != dev.as_raw() || (self.cfg.width, self.cfg.height) != (w, h),
            None => true,
        };
        if stale {
            self.inner = None; // release the old MFT first (some drivers allow few sessions)
            self.cfg.width = w;
            self.cfg.height = h;
            let inner = Inner::build(&self.cfg, &dev)?;
            self.name = inner.name.clone();
            self.inner = Some(inner);
            self.force_key = true; // a fresh stream starts on a keyframe
        }
        let inner = self.inner.as_mut().expect("inner just built");
        let force = std::mem::take(&mut self.force_key);
        inner.encode(frame, force)
    }

    fn set_bitrate(&mut self, bps: u32) {
        self.cfg.bitrate_bps = bps;
        if let Some(i) = &self.inner {
            i.set_bitrate(bps);
        }
    }

    fn request_keyframe(&mut self) {
        self.force_key = true;
    }

    fn kind(&self) -> EncoderKind {
        EncoderKind::Hardware
    }

    fn name(&self) -> String {
        self.name.clone()
    }
}
