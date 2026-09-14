#include "wav_writer.h"

namespace {

// Byte layout (little-endian, IEEE-float WAV with a fact chunk):
//  0  "RIFF"
//  4  riffSize (patched on Close)
//  8  "WAVE"
// 12  "fmt "
// 16  fmtSize = 16
// 20  formatTag = 3 (WAVE_FORMAT_IEEE_FLOAT)
// 22  channels
// 24  sampleRate
// 28  byteRate
// 32  blockAlign
// 34  bitsPerSample = 32
// 36  "fact"
// 40  factSize = 4
// 44  sampleLength (patched on Close)
// 48  "data"
// 52  dataSize (patched on Close)
// 56  ...float32 samples...
constexpr long kRiffSizeOffset = 4;
constexpr long kSampleLengthOffset = 44;
constexpr long kDataSizeOffset = 52;
constexpr uint32_t kHeaderBytes = 56;

void WriteU32LE(FILE* f, uint32_t v) {
  fwrite(&v, sizeof(v), 1, f);
}

void WriteU16LE(FILE* f, uint16_t v) {
  fwrite(&v, sizeof(v), 1, f);
}

}  // namespace

bool WavWriter::Open(const std::string& path, uint32_t channels, uint32_t sampleRate) {
  file_ = fopen(path.c_str(), "wb");
  if (file_ == nullptr) {
    return false;
  }
  channels_ = channels;
  frameCount_ = 0;

  const uint16_t bitsPerSample = 32;
  const uint32_t blockAlign = channels_ * bitsPerSample / 8;
  const uint32_t byteRate = sampleRate * blockAlign;

  fwrite("RIFF", 1, 4, file_);
  WriteU32LE(file_, 0);  // riffSize placeholder
  fwrite("WAVE", 1, 4, file_);

  fwrite("fmt ", 1, 4, file_);
  WriteU32LE(file_, 16);
  WriteU16LE(file_, 3);  // WAVE_FORMAT_IEEE_FLOAT
  WriteU16LE(file_, static_cast<uint16_t>(channels_));
  WriteU32LE(file_, sampleRate);
  WriteU32LE(file_, byteRate);
  WriteU16LE(file_, static_cast<uint16_t>(blockAlign));
  WriteU16LE(file_, bitsPerSample);

  fwrite("fact", 1, 4, file_);
  WriteU32LE(file_, 4);
  WriteU32LE(file_, 0);  // sampleLength placeholder

  fwrite("data", 1, 4, file_);
  WriteU32LE(file_, 0);  // dataSize placeholder

  return true;
}

void WavWriter::WriteFrames(const float* interleaved, uint32_t frameCount) {
  if (file_ == nullptr || frameCount == 0) {
    return;
  }
  fwrite(interleaved, sizeof(float), static_cast<size_t>(frameCount) * channels_, file_);
  frameCount_ += frameCount;
}

void WavWriter::Close() {
  if (file_ == nullptr) {
    return;
  }

  const uint32_t dataBytes = static_cast<uint32_t>(frameCount_ * channels_ * sizeof(float));
  const uint32_t riffSize = kHeaderBytes - 8 + dataBytes;

  fflush(file_);

  fseek(file_, kRiffSizeOffset, SEEK_SET);
  WriteU32LE(file_, riffSize);

  fseek(file_, kSampleLengthOffset, SEEK_SET);
  WriteU32LE(file_, static_cast<uint32_t>(frameCount_));

  fseek(file_, kDataSizeOffset, SEEK_SET);
  WriteU32LE(file_, dataBytes);

  fclose(file_);
  file_ = nullptr;
}
