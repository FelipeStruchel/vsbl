#include <napi.h>
#include <windows.h>

#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <memory>
#include <string>
#include <thread>
#include <vector>

#include "loopback_capture.h"
#include "process_enum.h"
#include "wav_writer.h"

namespace {

// A single audio-data or error event handed from the capture thread to the
// JS thread via ThreadSafeFunction. On error, samples is empty and isError
// is set; the JS side treats a null Float32Array as the error signal.
struct AudioEvent {
  bool isError = false;
  std::vector<float> samples;
  uint32_t frameCount = 0;
  std::string errorMessage;
};

void DeliverAudioEvent(Napi::Env env, Napi::Function callback, AudioEvent* evt) {
  std::unique_ptr<AudioEvent> owned(evt);
  if (env == nullptr || callback == nullptr) {
    return;
  }
  Napi::HandleScope scope(env);
  if (owned->isError) {
    callback.Call({env.Null(), Napi::String::New(env, owned->errorMessage)});
    return;
  }
  Napi::ArrayBuffer buf = Napi::ArrayBuffer::New(env, owned->samples.size() * sizeof(float));
  if (!owned->samples.empty()) {
    memcpy(buf.Data(), owned->samples.data(), buf.ByteLength());
  }
  Napi::Float32Array arr = Napi::Float32Array::New(env, owned->samples.size(), buf, 0);
  callback.Call({arr, Napi::Number::New(env, static_cast<double>(owned->frameCount))});
}

// Streaming capture used by the real app (and by the section-1 Electron
// bridge spike): one process-wide capture session at a time, delivering raw
// interleaved float32 PCM chunks to a JS callback as they arrive.
std::unique_ptr<LoopbackCapture> g_capture;
Napi::ThreadSafeFunction g_tsfn;

Napi::Value StartAudioCapture(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (g_capture && g_capture->IsRunning()) {
    Napi::Error::New(env, "capture already running; call stopAudioCapture() first")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }
  if (info.Length() < 3 || !info[0].IsNumber() || !info[1].IsBoolean() || !info[2].IsFunction()) {
    Napi::TypeError::New(env, "usage: startAudioCapture(pid, exclude, onEvent)")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  const DWORD pid = static_cast<DWORD>(info[0].As<Napi::Number>().Uint32Value());
  const bool exclude = info[1].As<Napi::Boolean>().Value();

  g_tsfn = Napi::ThreadSafeFunction::New(env, info[2].As<Napi::Function>(), "vsbl-audio-event", 0, 1);
  g_capture = std::make_unique<LoopbackCapture>();

  const bool started = g_capture->Start(
      pid, exclude,
      [](const float* frames, uint32_t frameCount) {
        auto* evt = new AudioEvent();
        evt->samples.assign(frames, frames + static_cast<size_t>(frameCount) * LoopbackCapture::kChannels);
        evt->frameCount = frameCount;
        g_tsfn.BlockingCall(evt, DeliverAudioEvent);
      },
      [](HRESULT hr, const char* where) {
        auto* evt = new AudioEvent();
        evt->isError = true;
        char buf[160];
        snprintf(buf, sizeof(buf), "%s failed: hr=0x%08lX", where, static_cast<unsigned long>(hr));
        evt->errorMessage = buf;
        g_tsfn.BlockingCall(evt, DeliverAudioEvent);
      });

  if (!started) {
    g_tsfn.Release();
    g_capture.reset();
    Napi::Error::New(env, "failed to start capture thread").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  return env.Undefined();
}

Napi::Value StopAudioCapture(const Napi::CallbackInfo& info) {
  if (g_capture) {
    g_capture->Stop();
    g_capture.reset();
  }
  if (g_tsfn) {
    g_tsfn.Release();
    g_tsfn = Napi::ThreadSafeFunction();
  }
  return info.Env().Undefined();
}

Napi::Value ListProcesses(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  const std::vector<ProcessInfo> processes = EnumerateProcesses();

  Napi::Array result = Napi::Array::New(env, processes.size());
  for (size_t i = 0; i < processes.size(); ++i) {
    Napi::Object obj = Napi::Object::New(env);
    obj.Set("pid", Napi::Number::New(env, processes[i].pid));
    obj.Set("parentPid", Napi::Number::New(env, processes[i].parentPid));
    obj.Set("exeName", Napi::String::New(env, processes[i].exeName));
    result[i] = obj;
  }
  return result;
}

Napi::Value ListCommsApps(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  const std::vector<CommsAppMatch> matches = FindCommsApps();

  Napi::Array result = Napi::Array::New(env, matches.size());
  for (size_t i = 0; i < matches.size(); ++i) {
    Napi::Object obj = Napi::Object::New(env);
    obj.Set("exeName", Napi::String::New(env, matches[i].exeName));
    obj.Set("pid", Napi::Number::New(env, matches[i].pid));
    result[i] = obj;
  }
  return result;
}

// Section 1 spike: capture `durationMs` of process-loopback audio (excluding
// `pid`'s process tree by default) and dump it to a WAV file for manual
// playback verification. Runs off the main thread via AsyncWorker so it
// doesn't block Node while it waits out the capture duration.
class CaptureToWavWorker : public Napi::AsyncWorker {
 public:
  CaptureToWavWorker(Napi::Env env, DWORD pid, bool exclude, uint32_t durationMs,
                      std::string outPath, Napi::Promise::Deferred deferred)
      : Napi::AsyncWorker(env),
        pid_(pid),
        exclude_(exclude),
        durationMs_(durationMs),
        outPath_(std::move(outPath)),
        deferred_(deferred) {}

  void Execute() override {
    WavWriter writer;
    if (!writer.Open(outPath_, LoopbackCapture::kChannels, LoopbackCapture::kSampleRate)) {
      SetError("failed to open output WAV path for writing");
      return;
    }

    LoopbackCapture capture;
    std::atomic<bool> failed{false};
    HRESULT errHr = S_OK;
    std::string errWhere;

    const bool started = capture.Start(
        pid_, exclude_,
        [&writer](const float* frames, uint32_t frameCount) {
          writer.WriteFrames(frames, frameCount);
        },
        [&failed, &errHr, &errWhere](HRESULT hr, const char* where) {
          failed = true;
          errHr = hr;
          errWhere = where;
        });

    if (!started) {
      writer.Close();
      SetError("failed to start capture thread");
      return;
    }

    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(durationMs_);
    while (std::chrono::steady_clock::now() < deadline && !failed.load()) {
      std::this_thread::sleep_for(std::chrono::milliseconds(20));
    }

    capture.Stop();
    framesWritten_ = writer.frameCount();
    writer.Close();

    if (failed.load()) {
      char buf[160];
      snprintf(buf, sizeof(buf), "%s failed: hr=0x%08lX", errWhere.c_str(),
                static_cast<unsigned long>(errHr));
      SetError(buf);
    }
  }

  void OnOK() override {
    Napi::HandleScope scope(Env());
    Napi::Object result = Napi::Object::New(Env());
    result.Set("framesWritten", Napi::Number::New(Env(), static_cast<double>(framesWritten_)));
    deferred_.Resolve(result);
  }

  void OnError(const Napi::Error& e) override {
    Napi::HandleScope scope(Env());
    deferred_.Reject(e.Value());
  }

 private:
  DWORD pid_;
  bool exclude_;
  uint32_t durationMs_;
  std::string outPath_;
  Napi::Promise::Deferred deferred_;
  uint64_t framesWritten_ = 0;
};

Napi::Value CaptureToWav(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (info.Length() < 3 || !info[0].IsNumber() || !info[1].IsNumber() || !info[2].IsString()) {
    Napi::TypeError::New(env, "usage: captureToWav(pid, durationMs, outPath, exclude=true)")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  const DWORD pid = static_cast<DWORD>(info[0].As<Napi::Number>().Uint32Value());
  const uint32_t durationMs = info[1].As<Napi::Number>().Uint32Value();
  const std::string outPath = info[2].As<Napi::String>().Utf8Value();
  const bool exclude = info.Length() > 3 ? info[3].As<Napi::Boolean>().Value() : true;

  auto deferred = Napi::Promise::Deferred::New(env);
  auto* worker = new CaptureToWavWorker(env, pid, exclude, durationMs, outPath, deferred);
  worker->Queue();
  return deferred.Promise();
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("captureToWav", Napi::Function::New(env, CaptureToWav));
  exports.Set("startAudioCapture", Napi::Function::New(env, StartAudioCapture));
  exports.Set("stopAudioCapture", Napi::Function::New(env, StopAudioCapture));
  exports.Set("listProcesses", Napi::Function::New(env, ListProcesses));
  exports.Set("listCommsApps", Napi::Function::New(env, ListCommsApps));
  return exports;
}

}  // namespace

NODE_API_MODULE(vsbl_native, Init)
