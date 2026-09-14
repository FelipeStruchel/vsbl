#include "loopback_capture.h"

#include <audioclient.h>
#include <audioclientactivationparams.h>
#include <mmdeviceapi.h>
#include <propidl.h>
#include <wrl/client.h>
#include <wrl/implements.h>

#include <vector>

#include "process_enum.h"

using Microsoft::WRL::ComPtr;
using Microsoft::WRL::Make;
using Microsoft::WRL::RuntimeClass;
using Microsoft::WRL::RuntimeClassFlags;
using Microsoft::WRL::ClassicCom;
using Microsoft::WRL::FtmBase;

namespace {

// ActivateAudioInterfaceAsync is inherently async; this handler just signals
// an event with the result so the capture thread can block on it -- there is
// no useful work to overlap with the activation call itself.
class CompletionHandler
    : public RuntimeClass<RuntimeClassFlags<ClassicCom>, FtmBase,
                           IActivateAudioInterfaceCompletionHandler> {
 public:
  explicit CompletionHandler(HANDLE doneEvent) : doneEvent_(doneEvent) {}

  IFACEMETHODIMP ActivateCompleted(IActivateAudioInterfaceAsyncOperation* operation) override {
    IUnknown* audioIface = nullptr;
    HRESULT hrActivate = E_FAIL;
    HRESULT hr = operation->GetActivateResult(&hrActivate, &audioIface);

    if (SUCCEEDED(hr) && SUCCEEDED(hrActivate) && audioIface != nullptr) {
      audioIface->QueryInterface(IID_PPV_ARGS(&audioClient));
    }
    result = SUCCEEDED(hr) ? hrActivate : hr;

    if (audioIface != nullptr) {
      audioIface->Release();
    }
    SetEvent(doneEvent_);
    return S_OK;
  }

  HRESULT result = E_FAIL;
  IAudioClient* audioClient = nullptr;

 private:
  HANDLE doneEvent_;
};

}  // namespace

LoopbackCapture::LoopbackCapture() = default;

LoopbackCapture::~LoopbackCapture() {
  Stop();
}

bool LoopbackCapture::Start(DWORD targetPid, bool exclude, FrameCallback onFrames,
                             ErrorCallback onError) {
  if (running_.load() || thread_.joinable()) {
    return false;
  }
  stopEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (stopEvent_ == nullptr) {
    return false;
  }
  thread_ = std::thread(&LoopbackCapture::ThreadMain, this, targetPid, exclude,
                         std::move(onFrames), std::move(onError));
  return true;
}

void LoopbackCapture::Stop() {
  if (stopEvent_ != nullptr) {
    SetEvent(stopEvent_);
  }
  if (thread_.joinable()) {
    thread_.join();
  }
  if (stopEvent_ != nullptr) {
    CloseHandle(stopEvent_);
    stopEvent_ = nullptr;
  }
}

void LoopbackCapture::ThreadMain(DWORD targetPid, bool exclude, FrameCallback onFrames,
                                  ErrorCallback onError) {
  HRESULT coInitHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  // RPC_E_CHANGED_MODE means this thread already has COM initialized in a
  // different apartment mode by someone else; in that case we must not call
  // CoUninitialize for an init we didn't perform.
  const bool comOwned = SUCCEEDED(coInitHr);

  HANDLE activateDone = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  ComPtr<IAudioClient> audioClient;
  ComPtr<IAudioCaptureClient> captureClient;

  auto cleanup = [&]() {
    if (activateDone != nullptr) {
      CloseHandle(activateDone);
    }
    if (comOwned) {
      CoUninitialize();
    }
    running_.store(false);
  };

  if (activateDone == nullptr) {
    onError(E_FAIL, "CreateEvent(activateDone)");
    cleanup();
    return;
  }

  // AUDIOCLIENT_PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE does not
  // validate the target PID itself: activating against a dead or
  // never-existed PID still succeeds and silently captures everything,
  // unexcluded, instead of failing. Check liveness ourselves so a stale PID
  // (e.g. the user's comms app exited between listCommsApps() and starting
  // the share) surfaces as a clear error instead of a silent behavior change.
  if (!ProcessExists(targetPid)) {
    onError(E_FAIL, "target process is not running");
    cleanup();
    return;
  }

  AUDIOCLIENT_ACTIVATION_PARAMS activationParams = {};
  activationParams.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
  activationParams.ProcessLoopbackParams.TargetProcessId = targetPid;
  activationParams.ProcessLoopbackParams.ProcessLoopbackMode =
      exclude ? PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE
              : PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;

  // blob.pBlobData points at a stack local below -- this PROPVARIANT does not
  // own allocated memory and must never be passed to PropVariantClear (which
  // would CoTaskMemFree a pointer we never allocated with CoTaskMemAlloc).
  PROPVARIANT activateParamsProp;
  PropVariantInit(&activateParamsProp);
  activateParamsProp.vt = VT_BLOB;
  activateParamsProp.blob.cbSize = sizeof(activationParams);
  activateParamsProp.blob.pBlobData = reinterpret_cast<BYTE*>(&activationParams);

  auto completionHandler = Make<CompletionHandler>(activateDone);
  ComPtr<IActivateAudioInterfaceAsyncOperation> asyncOp;

  HRESULT hr = ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
                                            __uuidof(IAudioClient), &activateParamsProp,
                                            completionHandler.Get(), &asyncOp);
  if (FAILED(hr)) {
    onError(hr, "ActivateAudioInterfaceAsync");
    cleanup();
    return;
  }

  // Bounded, not INFINITE: a bad/exited target PID must fail fast rather
  // than hang the capture thread forever. If ActivateAudioInterfaceAsync's
  // completion handler somehow never fires (activation legitimately has no
  // cancel API), the event handle is deliberately leaked instead of closed
  // here -- a callback landing on a closed/reused HANDLE via SetEvent would
  // be a worse failure mode than a rare one-handle leak on this error path.
  constexpr DWORD kActivateTimeoutMs = 5000;
  if (WaitForSingleObject(activateDone, kActivateTimeoutMs) == WAIT_TIMEOUT) {
    onError(E_ABORT, "ActivateAudioInterfaceAsync timed out (bad/exited target PID?)");
    if (comOwned) {
      CoUninitialize();
    }
    running_.store(false);
    return;
  }

  if (FAILED(completionHandler->result) || completionHandler->audioClient == nullptr) {
    onError(FAILED(completionHandler->result) ? completionHandler->result : E_FAIL,
            "ActivateCompleted");
    cleanup();
    return;
  }
  // Takes ownership of the ref QueryInterface produced in ActivateCompleted.
  audioClient.Attach(completionHandler->audioClient);

  WAVEFORMATEX wfx = {};
  wfx.wFormatTag = WAVE_FORMAT_IEEE_FLOAT;
  wfx.nChannels = static_cast<WORD>(kChannels);
  wfx.nSamplesPerSec = kSampleRate;
  wfx.wBitsPerSample = 32;
  wfx.nBlockAlign = static_cast<WORD>(wfx.nChannels * wfx.wBitsPerSample / 8);
  wfx.nAvgBytesPerSec = wfx.nSamplesPerSec * wfx.nBlockAlign;
  wfx.cbSize = 0;

  constexpr REFERENCE_TIME kBufferDuration100ns = 20 * 10000;  // 20ms

  hr = audioClient->Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK,
                                kBufferDuration100ns, 0, &wfx, nullptr);
  if (FAILED(hr)) {
    onError(hr, "IAudioClient::Initialize");
    cleanup();
    return;
  }

  hr = audioClient->GetService(IID_PPV_ARGS(&captureClient));
  if (FAILED(hr)) {
    onError(hr, "IAudioClient::GetService(IAudioCaptureClient)");
    cleanup();
    return;
  }

  hr = audioClient->Start();
  if (FAILED(hr)) {
    onError(hr, "IAudioClient::Start");
    cleanup();
    return;
  }

  running_.store(true);

  while (WaitForSingleObject(stopEvent_, 10) == WAIT_TIMEOUT) {
    UINT32 packetLength = 0;
    hr = captureClient->GetNextPacketSize(&packetLength);
    if (FAILED(hr)) {
      onError(hr, "GetNextPacketSize");
      break;
    }

    while (packetLength != 0) {
      BYTE* data = nullptr;
      UINT32 numFrames = 0;
      DWORD flags = 0;
      hr = captureClient->GetBuffer(&data, &numFrames, &flags, nullptr, nullptr);
      if (FAILED(hr)) {
        onError(hr, "GetBuffer");
        packetLength = 0;
        break;
      }

      if (numFrames > 0) {
        if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0) {
          std::vector<float> silence(static_cast<size_t>(numFrames) * kChannels, 0.0f);
          onFrames(silence.data(), numFrames);
        } else {
          onFrames(reinterpret_cast<const float*>(data), numFrames);
        }
      }

      hr = captureClient->ReleaseBuffer(numFrames);
      if (FAILED(hr)) {
        onError(hr, "ReleaseBuffer");
        packetLength = 0;
        break;
      }

      hr = captureClient->GetNextPacketSize(&packetLength);
      if (FAILED(hr)) {
        onError(hr, "GetNextPacketSize");
        break;
      }
    }
  }

  audioClient->Stop();
  cleanup();
}
