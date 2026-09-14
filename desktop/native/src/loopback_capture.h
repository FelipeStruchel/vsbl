#pragma once

#include <windows.h>

#include <atomic>
#include <cstdint>
#include <functional>
#include <thread>

// One WASAPI process-loopback capture session, targeting a single PID with
// AUDIOCLIENT_PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE (or include
// mode, for testing). Captured audio is always 2ch/48kHz/float32 -- that is
// the fixed format process-loopback capture requires (there is no device to
// call GetMixFormat() on). Frames are delivered on a dedicated capture
// thread via the onFrames callback; callers must not block for long in it.
class LoopbackCapture {
 public:
  using FrameCallback = std::function<void(const float* frames, uint32_t frameCount)>;
  using ErrorCallback = std::function<void(HRESULT hr, const char* where)>;

  static constexpr uint32_t kChannels = 2;
  static constexpr uint32_t kSampleRate = 48000;

  LoopbackCapture();
  ~LoopbackCapture();

  LoopbackCapture(const LoopbackCapture&) = delete;
  LoopbackCapture& operator=(const LoopbackCapture&) = delete;

  // Starts capture on a dedicated background thread and returns immediately.
  // Only one session per instance; returns false if already running or if
  // the stop event could not be created. Setup failures (activation,
  // Initialize, etc.) are reported asynchronously via onError, not via the
  // return value.
  bool Start(DWORD targetPid, bool exclude, FrameCallback onFrames, ErrorCallback onError);

  // Signals the capture thread to stop and joins it. Safe to call even if
  // Start() failed or was never called.
  void Stop();

  bool IsRunning() const { return running_.load(); }

 private:
  void ThreadMain(DWORD targetPid, bool exclude, FrameCallback onFrames, ErrorCallback onError);

  std::thread thread_;
  std::atomic<bool> running_{false};
  HANDLE stopEvent_ = nullptr;
};
