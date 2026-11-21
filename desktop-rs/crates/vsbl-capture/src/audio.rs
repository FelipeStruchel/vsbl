//! WASAPI process-loopback capture (exclude/include a process tree).
//! Output is always 2ch / 48 kHz / f32 interleaved.

use crate::error::CaptureError;

pub const CHANNELS: u32 = 2;
pub const SAMPLE_RATE: u32 = 48_000;

pub type FrameCallback = Box<dyn FnMut(&[f32]) + Send>;
pub type ErrorCallback = Box<dyn FnMut(CaptureError) + Send>;

#[cfg(windows)]
pub use imp::LoopbackCapture;

#[cfg(windows)]
mod imp {
    use super::*;
    use crate::process::process_exists;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::{channel, Receiver, Sender};
    use std::sync::Arc;
    use std::thread::JoinHandle;
    use std::time::Duration;

    use windows::core::{implement, Interface, Result as WinResult, HRESULT};
    use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_TIMEOUT};
    use windows::Win32::Media::Audio::*;
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};
    use windows::Win32::System::Threading::{CreateEventW, SetEvent, WaitForSingleObject};

    /// Layout-compatible stand-in for PROPVARIANT holding a VT_BLOB (windows 0.58 exposes
    /// PROPVARIANT as an opaque type). Never cleared: it owns nothing.
    #[repr(C)]
    struct RawBlobVariant {
        vt: u16,
        reserved: [u16; 3],
        cb_size: u32,
        p_blob_data: *mut u8,
    }
    const VT_BLOB: u16 = 65;

    /// Completion handler: forwards the activation result over a channel. Must be agile
    /// (free-threaded) because ActivateAudioInterfaceAsync invokes it from an MTA worker.
    #[implement(IActivateAudioInterfaceCompletionHandler, windows::Win32::System::Com::IAgileObject)]
    struct Handler {
        tx: Sender<WinResult<IAudioClient>>,
    }

    impl windows::Win32::System::Com::IAgileObject_Impl for Handler_Impl {}

    impl IActivateAudioInterfaceCompletionHandler_Impl for Handler_Impl {
        fn ActivateCompleted(
            &self,
            op: Option<&IActivateAudioInterfaceAsyncOperation>,
        ) -> WinResult<()> {
            let res = (|| {
                let op = op.ok_or_else(|| windows::core::Error::from(HRESULT(0x80004003u32 as i32)))?;
                let mut hr_activate = HRESULT(0);
                let mut iface = None;
                unsafe { op.GetActivateResult(&mut hr_activate, &mut iface)? };
                hr_activate.ok()?;
                iface
                    .ok_or_else(|| windows::core::Error::from(HRESULT(0x80004005u32 as i32)))?
                    .cast::<IAudioClient>()
            })();
            let _ = self.tx.send(res);
            Ok(())
        }
    }

    struct EventHandle(HANDLE);
    unsafe impl Send for EventHandle {}
    unsafe impl Sync for EventHandle {}
    impl Drop for EventHandle {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    pub struct LoopbackCapture {
        thread: Option<JoinHandle<()>>,
        running: Arc<AtomicBool>,
        stop: Option<Arc<EventHandle>>,
    }

    impl Default for LoopbackCapture {
        fn default() -> Self {
            Self::new()
        }
    }

    impl LoopbackCapture {
        pub fn new() -> Self {
            Self { thread: None, running: Arc::new(AtomicBool::new(false)), stop: None }
        }

        pub fn is_running(&self) -> bool {
            self.running.load(Ordering::SeqCst)
        }

        pub fn start(
            &mut self,
            target_pid: u32,
            exclude: bool,
            on_frames: FrameCallback,
            on_error: ErrorCallback,
        ) -> Result<(), CaptureError> {
            if self.thread.is_some() {
                return Err(CaptureError::Io("captura já iniciada nesta instância".into()));
            }
            // A dead PID would silently capture EVERYTHING in exclude mode: check first.
            if !process_exists(target_pid) {
                return Err(CaptureError::DeadPid(target_pid));
            }
            let ev = unsafe { CreateEventW(None, true, false, None) }
                .map_err(|e| CaptureError::Io(format!("CreateEvent: {e}")))?;
            let stop = Arc::new(EventHandle(ev));
            self.stop = Some(stop.clone());
            let running = self.running.clone();
            self.thread = Some(std::thread::spawn(move || {
                thread_main(target_pid, exclude, on_frames, on_error, stop, running);
            }));
            Ok(())
        }

        pub fn stop(&mut self) {
            if let Some(s) = &self.stop {
                unsafe {
                    let _ = SetEvent(s.0);
                }
            }
            if let Some(t) = self.thread.take() {
                let _ = t.join();
            }
            self.stop = None;
            self.running.store(false, Ordering::SeqCst);
        }
    }

    impl Drop for LoopbackCapture {
        fn drop(&mut self) {
            self.stop();
        }
    }

    fn dev(what: &str, e: windows::core::Error) -> CaptureError {
        CaptureError::Device(format!("{what}: {e}"))
    }

    fn thread_main(
        pid: u32,
        exclude: bool,
        mut on_frames: FrameCallback,
        mut on_error: ErrorCallback,
        stop: Arc<EventHandle>,
        running: Arc<AtomicBool>,
    ) {
        let com_owned = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
        if let Err(e) = run(pid, exclude, &mut on_frames, &stop, &running) {
            // No error is reported when the stop was requested by the caller.
            on_error(e);
        }
        running.store(false, Ordering::SeqCst);
        if com_owned {
            unsafe { CoUninitialize() };
        }
    }

    fn run(
        pid: u32,
        exclude: bool,
        on_frames: &mut FrameCallback,
        stop: &EventHandle,
        running: &AtomicBool,
    ) -> Result<(), CaptureError> {
        let mut params = AUDIOCLIENT_ACTIVATION_PARAMS {
            ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
                ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                    TargetProcessId: pid,
                    ProcessLoopbackMode: if exclude {
                        PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE
                    } else {
                        PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
                    },
                },
            },
        };
        // The blob points at a stack local; this variant owns nothing and is never cleared.
        let prop = RawBlobVariant {
            vt: VT_BLOB,
            reserved: [0; 3],
            cb_size: std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
            p_blob_data: &mut params as *mut _ as *mut u8,
        };

        let (tx, rx): (_, Receiver<WinResult<IAudioClient>>) = channel();
        let handler: IActivateAudioInterfaceCompletionHandler = Handler { tx }.into();
        let _op = unsafe {
            ActivateAudioInterfaceAsync(
                VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
                &IAudioClient::IID,
                Some(&prop as *const RawBlobVariant as *const windows::core::PROPVARIANT),
                &handler,
            )
        }
        .map_err(|e| dev("ActivateAudioInterfaceAsync", e))?;

        let client = rx
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| CaptureError::Device("ActivateAudioInterfaceAsync expirou".into()))?
            .map_err(|e| dev("ActivateCompleted", e))?;

        let wfx = WAVEFORMATEX {
            wFormatTag: 3, // WAVE_FORMAT_IEEE_FLOAT
            nChannels: CHANNELS as u16,
            nSamplesPerSec: SAMPLE_RATE,
            nAvgBytesPerSec: SAMPLE_RATE * CHANNELS * 4,
            nBlockAlign: (CHANNELS * 4) as u16,
            wBitsPerSample: 32,
            cbSize: 0,
        };
        unsafe {
            client
                .Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    AUDCLNT_STREAMFLAGS_LOOPBACK,
                    20 * 10_000,
                    0,
                    &wfx,
                    None,
                )
                .map_err(|e| dev("IAudioClient::Initialize", e))?;
            let cap: IAudioCaptureClient =
                client.GetService().map_err(|e| dev("GetService(IAudioCaptureClient)", e))?;
            client.Start().map_err(|e| dev("IAudioClient::Start", e))?;
            running.store(true, Ordering::SeqCst);

            let mut result = Ok(());
            'outer: while WaitForSingleObject(stop.0, 10) == WAIT_TIMEOUT {
                // Detect target death: capture would otherwise just go silent.
                if !process_exists(pid) {
                    result = Err(CaptureError::DeadPid(pid));
                    break;
                }
                loop {
                    let len = match cap.GetNextPacketSize() {
                        Ok(l) => l,
                        Err(e) => {
                            result = Err(dev("GetNextPacketSize", e));
                            break 'outer;
                        }
                    };
                    if len == 0 {
                        break;
                    }
                    let mut data = std::ptr::null_mut();
                    let mut frames = 0u32;
                    let mut flags = 0u32;
                    if let Err(e) = cap.GetBuffer(&mut data, &mut frames, &mut flags, None, None) {
                        result = Err(dev("GetBuffer", e));
                        break 'outer;
                    }
                    if frames > 0 {
                        let n = frames as usize * CHANNELS as usize;
                        if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 {
                            on_frames(&vec![0.0f32; n]);
                        } else {
                            on_frames(std::slice::from_raw_parts(data as *const f32, n));
                        }
                    }
                    if let Err(e) = cap.ReleaseBuffer(frames) {
                        result = Err(dev("ReleaseBuffer", e));
                        break 'outer;
                    }
                }
            }
            let _ = client.Stop();
            result
        }
    }
}
