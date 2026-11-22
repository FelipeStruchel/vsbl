//! Video capture via Windows.Graphics.Capture (WGC).
//!
//! Pacing model: WGC delivers frames only when the screen changes. A dedicated pacing thread
//! ticks at a fixed `1/fps` (absolute deadlines on a high-resolution waitable timer, so no
//! drift) and emits the most recent texture on every tick — a fresh one if the screen changed,
//! otherwise the previous texture re-submitted. Predictability beats minimal work here.
//!
//! `VideoFrame::qpc_us` is the true capture time (WGC `SystemRelativeTime`, QPC based), in
//! microseconds on the `qpc_now_us()` timebase. A re-submitted frame keeps its original
//! capture timestamp (it is not re-stamped), so latency math stays honest.

/// Tracks the size the frame pool was created for and decides when it must be recreated
/// (WGC `ContentSize` change, e.g. monitor resolution change). Platform independent so the
/// resize logic is unit-testable with injected sizes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SizeTracker {
    current: (u32, u32),
}

impl SizeTracker {
    pub fn new(width: u32, height: u32) -> Self {
        Self { current: (width, height) }
    }

    pub fn current(&self) -> (u32, u32) {
        self.current
    }

    /// Reports the content size of an incoming frame. If it differs from the pool size,
    /// calls `recreate(w, h)`; the new size is only committed if `recreate` succeeds (so a
    /// failed recreate is retried on the next frame). Zero-sized content (minimized window)
    /// is ignored. Returns `Ok(true)` when the pool was recreated.
    pub fn on_content_size<E>(
        &mut self,
        width: u32,
        height: u32,
        recreate: impl FnOnce(u32, u32) -> Result<(), E>,
    ) -> Result<bool, E> {
        if width == 0 || height == 0 || (width, height) == self.current {
            return Ok(false);
        }
        recreate(width, height)?;
        self.current = (width, height);
        Ok(true)
    }
}

#[cfg(windows)]
pub use win::*;

#[cfg(windows)]
mod win {
    use super::SizeTracker;
    use crate::CaptureError;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread::JoinHandle;
    use std::time::{Duration, Instant};
    use windows::core::{Interface, PCWSTR};
    use windows::Foundation::TypedEventHandler;
    use windows::Graphics::Capture::{
        Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
    };
    use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
    use windows::Graphics::DirectX::DirectXPixelFormat;
    use windows::Graphics::SizeInt32;
    use windows::Win32::Foundation::{BOOL, CloseHandle, HANDLE, HWND, LPARAM, RECT, TRUE};
    use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
    use windows::Win32::Graphics::Direct3D11::{
        D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Multithread,
        ID3D11Texture2D, D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
        D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
        D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT,
    };
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use windows::Win32::Graphics::Dxgi::IDXGIDevice;
    use windows::Win32::Graphics::Gdi::{
        EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO, MONITORINFOEXW,
    };
    use windows::Win32::System::Com::CoIncrementMTAUsage;
    use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
    use windows::Win32::System::Threading::{
        CreateEventW, CreateWaitableTimerExW, SetEvent, SetWaitableTimer, WaitForMultipleObjects,
        CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, INFINITE, TIMER_ALL_ACCESS,
    };
    use windows::Win32::System::WinRT::Direct3D11::{
        CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
    };
    use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
    use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowLongW, GetWindowRect, GetWindowTextW, IsIconic, IsWindowVisible,
        GWL_EXSTYLE, WS_EX_TOOLWINDOW,
    };

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum CaptureSource {
        /// Index into `list_sources()` monitors (primary monitor is index 0).
        Monitor(u32),
        /// HWND value.
        Window(isize),
    }

    #[derive(Debug, Clone)]
    pub struct SourceInfo {
        pub source: CaptureSource,
        pub title: String,
        pub width: u32,
        pub height: u32,
    }

    pub struct VideoFrame {
        pub texture: ID3D11Texture2D,
        pub width: u32,
        pub height: u32,
        /// Capture instant, microseconds on the `qpc_now_us()` timebase.
        pub qpc_us: u64,
    }

    /// Current QueryPerformanceCounter in microseconds.
    pub fn qpc_now_us() -> u64 {
        let (mut c, mut f) = (0i64, 0i64);
        unsafe {
            let _ = QueryPerformanceCounter(&mut c);
            let _ = QueryPerformanceFrequency(&mut f);
        }
        ticks_to_us(c as u128, f.max(1) as u128)
    }

    fn ticks_to_us(ticks: u128, freq: u128) -> u64 {
        (ticks * 1_000_000 / freq) as u64
    }

    /// WinRT factories are cached process-wide by the `windows` crate. If the only thread that
    /// initialised the MTA exits (e.g. a test thread), the implicit MTA is torn down and the
    /// cached factories dangle (access violation). Pin the MTA for the process lifetime.
    fn ensure_mta() {
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| unsafe {
            let _ = CoIncrementMTAUsage();
        });
        unsafe {
            // Tolerate a thread already initialised in another apartment mode.
            let _ = RoInitialize(RO_INIT_MULTITHREADED);
        }
    }

    fn err(ctx: &str, e: windows::core::Error) -> CaptureError {
        CaptureError::Video(format!("{ctx}: {e}"))
    }

    // ---------- source enumeration ----------

    struct MonitorEntry {
        hmon: HMONITOR,
        name: String,
        w: u32,
        h: u32,
        primary: bool,
    }

    fn monitors() -> Vec<MonitorEntry> {
        unsafe extern "system" fn cb(h: HMONITOR, _: HDC, _: *mut RECT, lp: LPARAM) -> BOOL {
            let v = &mut *(lp.0 as *mut Vec<MonitorEntry>);
            let mut mi = MONITORINFOEXW::default();
            mi.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
            if GetMonitorInfoW(h, &mut mi as *mut _ as *mut MONITORINFO).as_bool() {
                let r = mi.monitorInfo.rcMonitor;
                let len = mi.szDevice.iter().position(|&c| c == 0).unwrap_or(mi.szDevice.len());
                v.push(MonitorEntry {
                    hmon: h,
                    name: String::from_utf16_lossy(&mi.szDevice[..len]),
                    w: (r.right - r.left).max(0) as u32,
                    h: (r.bottom - r.top).max(0) as u32,
                    primary: mi.monitorInfo.dwFlags & 1 != 0, // MONITORINFOF_PRIMARY
                });
            }
            TRUE
        }
        let mut v: Vec<MonitorEntry> = Vec::new();
        unsafe {
            let _ = EnumDisplayMonitors(None, None, Some(cb), LPARAM(&mut v as *mut _ as isize));
        }
        v.sort_by_key(|m| !m.primary); // stable: primary first
        v
    }

    fn windows_list() -> Vec<SourceInfo> {
        unsafe extern "system" fn cb(h: HWND, lp: LPARAM) -> BOOL {
            let v = &mut *(lp.0 as *mut Vec<SourceInfo>);
            if !IsWindowVisible(h).as_bool() || IsIconic(h).as_bool() {
                return TRUE;
            }
            if GetWindowLongW(h, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW.0 != 0 {
                return TRUE;
            }
            let mut cloaked = 0u32;
            let _ = DwmGetWindowAttribute(
                h,
                DWMWA_CLOAKED,
                &mut cloaked as *mut _ as *mut _,
                std::mem::size_of::<u32>() as u32,
            );
            if cloaked != 0 {
                return TRUE;
            }
            let mut buf = [0u16; 256];
            let n = GetWindowTextW(h, &mut buf) as usize;
            if n == 0 {
                return TRUE;
            }
            let mut r = RECT::default();
            if GetWindowRect(h, &mut r).is_err() {
                return TRUE;
            }
            let (w, hh) = ((r.right - r.left).max(0) as u32, (r.bottom - r.top).max(0) as u32);
            if w == 0 || hh == 0 {
                return TRUE;
            }
            v.push(SourceInfo {
                source: CaptureSource::Window(h.0 as isize),
                title: String::from_utf16_lossy(&buf[..n]),
                width: w,
                height: hh,
            });
            TRUE
        }
        let mut v: Vec<SourceInfo> = Vec::new();
        unsafe {
            let _ = EnumWindows(Some(cb), LPARAM(&mut v as *mut _ as isize));
        }
        v
    }

    /// Monitors first (primary = `Monitor(0)`), then capturable top-level windows.
    pub fn list_sources() -> Vec<SourceInfo> {
        let mut out: Vec<SourceInfo> = monitors()
            .into_iter()
            .enumerate()
            .map(|(i, m)| SourceInfo {
                source: CaptureSource::Monitor(i as u32),
                title: format!("{}{}", m.name, if m.primary { " (principal)" } else { "" }),
                width: m.w,
                height: m.h,
            })
            .collect();
        out.extend(windows_list());
        out
    }

    fn create_item(source: CaptureSource) -> Result<GraphicsCaptureItem, CaptureError> {
        let interop = windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
            .map_err(|e| err("fábrica GraphicsCaptureItem", e))?;
        match source {
            CaptureSource::Monitor(i) => {
                let m = monitors()
                    .into_iter()
                    .nth(i as usize)
                    .ok_or_else(|| CaptureError::Video(format!("monitor {i} não existe")))?;
                unsafe { interop.CreateForMonitor::<HMONITOR, GraphicsCaptureItem>(m.hmon) }
                    .map_err(|e| err("CreateForMonitor", e))
            }
            CaptureSource::Window(h) => {
                let hwnd = HWND(h as *mut _);
                if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
                    return Err(CaptureError::Video(format!("janela {h:#x} não existe")));
                }
                unsafe { interop.CreateForWindow::<HWND, GraphicsCaptureItem>(hwnd) }
                    .map_err(|e| err("CreateForWindow", e))
            }
        }
    }

    // ---------- capture ----------

    struct Handle(HANDLE);
    // SAFETY: kernel object handles may be used from any thread.
    unsafe impl Send for Handle {}
    unsafe impl Sync for Handle {}
    impl Handle {
        fn raw(&self) -> HANDLE {
            self.0
        }
    }
    impl Drop for Handle {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    /// Asserts thread-safety for WinRT/D3D interfaces: the capture classes are free-threaded
    /// (agile) and the D3D11 device is created with multithread protection enabled.
    struct Ag<T>(T);
    unsafe impl<T> Send for Ag<T> {}
    unsafe impl<T> Sync for Ag<T> {}
    impl<T> Ag<T> {
        fn get(&self) -> &T {
            &self.0
        }
    }

    unsafe impl Send for VideoFrame {}
    unsafe impl Send for Latest {}

    struct Latest {
        texture: ID3D11Texture2D,
        width: u32,
        height: u32,
        qpc_us: u64,
    }

    struct Shared {
        latest: Mutex<Option<Latest>>,
        closed: Arc<AtomicBool>,
    }

    pub struct VideoCapture {
        stop_event: Arc<Handle>,
        thread: Option<JoinHandle<()>>,
        session: Ag<GraphicsCaptureSession>,
        pool: Arc<Ag<Direct3D11CaptureFramePool>>,
        token: windows::Foundation::EventRegistrationToken,
        shared: Arc<Shared>,
    }

    fn create_device() -> Result<(ID3D11Device, ID3D11DeviceContext, IDirect3DDevice), CaptureError> {
        let (mut dev, mut ctx) = (None, None);
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                None,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut dev),
                None,
                Some(&mut ctx),
            )
        }
        .map_err(|e| err("D3D11CreateDevice", e))?;
        let (dev, ctx) = (dev.unwrap(), ctx.unwrap());
        if let Ok(mt) = dev.cast::<ID3D11Multithread>() {
            unsafe {
                let _ = mt.SetMultithreadProtected(true);
            }
        }
        let dxgi: IDXGIDevice = dev.cast().map_err(|e| err("IDXGIDevice", e))?;
        let winrt = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }
            .map_err(|e| err("CreateDirect3D11DeviceFromDXGIDevice", e))?
            .cast::<IDirect3DDevice>()
            .map_err(|e| err("IDirect3DDevice", e))?;
        Ok((dev, ctx, winrt))
    }

    impl VideoCapture {
        pub fn start(
            source: CaptureSource,
            fps: u32,
            mut on_frame: Box<dyn FnMut(VideoFrame) + Send>,
        ) -> Result<VideoCapture, CaptureError> {
            if fps == 0 || fps > 240 {
                return Err(CaptureError::Video(format!("fps inválido: {fps}")));
            }
            ensure_mta();
            if !GraphicsCaptureSession::IsSupported().unwrap_or(false) {
                return Err(CaptureError::Unsupported("Windows Graphics Capture".into()));
            }
            let item = create_item(source)?;
            let size = item.Size().map_err(|e| err("item.Size", e))?;
            let (dev, ctx, winrt_dev) = create_device()?;
            let fmt = DirectXPixelFormat::B8G8R8A8UIntNormalized;
            let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(&winrt_dev, fmt, 2, size)
                .map_err(|e| err("CreateFreeThreaded", e))?;
            let pool = Arc::new(Ag(pool));
            let shared = Arc::new(Shared { latest: Mutex::new(None), closed: Arc::new(AtomicBool::new(false)) });
            let tracker = Arc::new(Mutex::new(SizeTracker::new(
                size.Width.max(1) as u32,
                size.Height.max(1) as u32,
            )));

            // Frame arrival: copy into a private texture (the pool surface is recycled as soon
            // as the frame is dropped) and remember the true capture time.
            let h_shared = shared.clone();
            let h_pool = pool.clone();
            let gpu = Arc::new(Ag((dev, ctx, winrt_dev.clone())));
            let handler = TypedEventHandler::<Direct3D11CaptureFramePool, windows::core::IInspectable>::new(
                move |sender, _| {
                    let Some(sender) = sender else { return Ok(()) };
                    // Drain; keep only the newest frame.
                    let mut newest = None;
                    while let Ok(f) = sender.TryGetNextFrame() {
                        newest = Some(f);
                    }
                    let Some(frame) = newest else { return Ok(()) };
                    let content = frame.ContentSize()?;
                    let access: IDirect3DDxgiInterfaceAccess = frame.Surface()?.cast()?;
                    let src: ID3D11Texture2D = unsafe { access.GetInterface()? };
                    let mut desc = D3D11_TEXTURE2D_DESC::default();
                    unsafe { src.GetDesc(&mut desc) };
                    desc.Usage = D3D11_USAGE_DEFAULT;
                    // RENDER_TARGET: the GPU encoder's video processor refuses SHADER_RESOURCE-only input.
                    desc.BindFlags = (D3D11_BIND_SHADER_RESOURCE.0 | D3D11_BIND_RENDER_TARGET.0) as u32;
                    desc.CPUAccessFlags = 0;
                    desc.MiscFlags = 0;
                    let mut dst = None;
                    unsafe { gpu.get().0.CreateTexture2D(&desc, None, Some(&mut dst))? };
                    let dst = dst.ok_or_else(|| windows::core::Error::from(windows::Win32::Foundation::E_FAIL))?;
                    unsafe { gpu.get().1.CopyResource(&dst, &src) };
                    let qpc_us = ticks_to_us(frame.SystemRelativeTime()?.Duration.max(0) as u128, 10_000_000);
                    drop(frame);
                    *h_shared.latest.lock().unwrap() =
                        Some(Latest { texture: dst, width: desc.Width, height: desc.Height, qpc_us });
                    // Content size changed (e.g. resolution change): recreate the pool.
                    let _ = tracker.lock().unwrap().on_content_size(
                        content.Width.max(0) as u32,
                        content.Height.max(0) as u32,
                        |w, h| {
                            h_pool.get().Recreate(
                                &gpu.get().2,
                                fmt,
                                2,
                                SizeInt32 { Width: w as i32, Height: h as i32 },
                            )
                        },
                    );
                    Ok(())
                },
            );
            let token = pool.get().FrameArrived(&handler).map_err(|e| err("FrameArrived", e))?;

            let c_shared = shared.clone();
            let _ = item.Closed(&TypedEventHandler::<GraphicsCaptureItem, windows::core::IInspectable>::new(
                move |_, _| {
                    c_shared.closed.store(true, Ordering::SeqCst);
                    Ok(())
                },
            ));

            let session = pool
                .get()
                .CreateCaptureSession(&item)
                .map_err(|e| err("CreateCaptureSession", e))?;
            let _ = session.SetIsCursorCaptureEnabled(true);
            let _ = session.SetIsBorderRequired(false); // Windows 11+ only; ignore elsewhere
            let stop_event = Arc::new(Handle(
                unsafe { CreateEventW(None, true, false, PCWSTR::null()) }
                    .map_err(|e| err("CreateEvent", e))?,
            ));
            let timer = Handle(
                unsafe {
                    CreateWaitableTimerExW(
                        None,
                        PCWSTR::null(),
                        CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                        TIMER_ALL_ACCESS.0,
                    )
                }
                .map_err(|e| err("CreateWaitableTimerEx", e))?,
            );
            session.StartCapture().map_err(|e| err("StartCapture", e))?;

            let t_stop = stop_event.clone();
            let t_shared = shared.clone();
            let period = Duration::from_nanos(1_000_000_000 / fps as u64);
            let thread = std::thread::Builder::new()
                .name("vsbl-video-pacer".into())
                .spawn(move || {
                    let mut deadline = Instant::now() + period;
                    loop {
                        let now = Instant::now();
                        let wait = deadline.saturating_duration_since(now);
                        // Relative due time, 100 ns units, negative.
                        let due = -((wait.as_nanos() / 100).max(1) as i64);
                        unsafe {
                            let _ = SetWaitableTimer(timer.raw(), &due, 0, None, None, false);
                            let r = WaitForMultipleObjects(&[t_stop.raw(), timer.raw()], false, INFINITE);
                            if r.0 == 0 {
                                break; // stop event
                            }
                        }
                        if t_shared.closed.load(Ordering::SeqCst) {
                            break;
                        }
                        // Re-check stop right before the callback: no callback after stop().
                        if unsafe { WaitForMultipleObjects(&[t_stop.raw()], false, 0) }.0 == 0 {
                            break;
                        }
                        let frame = t_shared.latest.lock().unwrap().as_ref().map(|l| VideoFrame {
                            texture: l.texture.clone(),
                            width: l.width,
                            height: l.height,
                            qpc_us: l.qpc_us,
                        });
                        if let Some(f) = frame {
                            on_frame(f);
                        }
                        deadline += period;
                        let now = Instant::now();
                        if deadline + period < now {
                            deadline = now + period; // fell far behind: resync, don't burst
                        }
                    }
                })
                .map_err(|e| CaptureError::Io(format!("thread: {e}")))?;

            Ok(VideoCapture { stop_event, thread: Some(thread), session: Ag(session), pool, token, shared })
        }

        /// True once the captured item went away (window closed / monitor removed).
        pub fn is_closed(&self) -> bool {
            self.shared.closed.load(Ordering::SeqCst)
        }

        /// The flag behind `is_closed`, for a watcher that must not own the capture.
        pub fn closed_flag(&self) -> Arc<AtomicBool> {
            self.shared.closed.clone()
        }

        pub fn stop(mut self) {
            self.shutdown();
        }

        fn shutdown(&mut self) {
            unsafe {
                let _ = SetEvent(self.stop_event.0);
            }
            if let Some(t) = self.thread.take() {
                let _ = t.join();
            }
            let _ = self.session.get().Close();
            let pool = self.pool.get();
            let _ = pool.RemoveFrameArrived(self.token);
            let _ = pool.Close();
        }
    }

    impl Drop for VideoCapture {
        fn drop(&mut self) {
            if self.thread.is_some() {
                self.shutdown();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::SizeTracker;

    #[test]
    fn same_size_does_not_recreate() {
        let mut t = SizeTracker::new(1920, 1080);
        let r: Result<bool, ()> = t.on_content_size(1920, 1080, |_, _| panic!("no recreate"));
        assert_eq!(r, Ok(false));
    }

    #[test]
    fn resolution_change_recreates_pool_once() {
        let mut t = SizeTracker::new(1920, 1080);
        let mut calls = vec![];
        let r: Result<bool, ()> = t.on_content_size(2560, 1440, |w, h| {
            calls.push((w, h));
            Ok(())
        });
        assert_eq!(r, Ok(true));
        assert_eq!(t.current(), (2560, 1440));
        let r: Result<bool, ()> = t.on_content_size(2560, 1440, |_, _| panic!("again"));
        assert_eq!(r, Ok(false));
        assert_eq!(calls, vec![(2560, 1440)]);
    }

    #[test]
    fn failed_recreate_keeps_old_size_and_retries() {
        let mut t = SizeTracker::new(1280, 720);
        assert_eq!(t.on_content_size(800, 600, |_, _| Err("boom")), Err("boom"));
        assert_eq!(t.current(), (1280, 720));
        assert_eq!(t.on_content_size(800, 600, |_, _| Ok::<(), &str>(())), Ok(true));
        assert_eq!(t.current(), (800, 600));
    }

    #[test]
    fn zero_size_is_ignored() {
        let mut t = SizeTracker::new(1280, 720);
        let r: Result<bool, ()> = t.on_content_size(0, 0, |_, _| panic!("minimized"));
        assert_eq!(r, Ok(false));
        assert_eq!(t.current(), (1280, 720));
    }
}
