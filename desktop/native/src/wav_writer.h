#pragma once

#include <cstdint>
#include <cstdio>
#include <string>

// Minimal streaming writer for 32-bit IEEE-float interleaved PCM WAV files.
// Frames are written to disk as they arrive; the header is patched on Close()
// once the final sample count is known, so callers never need to buffer a
// whole capture in memory.
class WavWriter {
 public:
  bool Open(const std::string& path, uint32_t channels, uint32_t sampleRate);
  void WriteFrames(const float* interleaved, uint32_t frameCount);
  void Close();

  uint64_t frameCount() const { return frameCount_; }

 private:
  FILE* file_ = nullptr;
  uint32_t channels_ = 0;
  uint64_t frameCount_ = 0;
};
