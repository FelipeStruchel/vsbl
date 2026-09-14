// Same as capture-spike.js but exercises INCLUDE mode (captures only the
// target PID's process tree) instead of EXCLUDE mode -- used as a control to
// confirm the mode flag actually discriminates, not just PID choice.
const native = require('../index.js');

async function main() {
  const [pidArg, durationArg, outPath] = process.argv.slice(2);
  const pid = Number(pidArg);
  const durationMs = Number(durationArg);

  console.log(`capturing ${durationMs}ms of system audio, INCLUDING ONLY pid ${pid}, into ${outPath}`);
  const result = await native.captureToWav(pid, durationMs, outPath, false);
  console.log(`done: wrote ${result.framesWritten} frames`);
}

main().catch((err) => {
  console.error('capture failed:', err);
  process.exit(1);
});
