// Task 1.1 manual verification tool: dumps `durationMs` of process-loopback
// audio (excluding the target PID's process tree) to a WAV file.
//
// Usage: node spike/capture-spike.js <pid> <durationMs> <outPath>
const native = require('../index.js');

async function main() {
  const [pidArg, durationArg, outPath] = process.argv.slice(2);
  if (!pidArg || !durationArg || !outPath) {
    console.error('usage: node spike/capture-spike.js <pid> <durationMs> <outPath>');
    process.exit(1);
  }

  const pid = Number(pidArg);
  const durationMs = Number(durationArg);

  console.log(`capturing ${durationMs}ms of system audio, excluding pid ${pid}, into ${outPath}`);
  const result = await native.captureToWav(pid, durationMs, outPath, true);
  console.log(`done: wrote ${result.framesWritten} frames`);
}

main().catch((err) => {
  console.error('capture failed:', err);
  process.exit(1);
});
