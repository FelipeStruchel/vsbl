// Task 2.3 verification: startAudioCapture on an invalid/exited PID must
// report a clear error via the onEvent callback, not hang or crash the
// process. This script itself times out (and fails loudly) if no event
// arrives within a bounded window, which is the actual thing being tested.
const native = require('../index.js');

function testPid(pid, label) {
  return new Promise((resolve, reject) => {
    const watchdog = setTimeout(() => {
      reject(new Error(`${label} (pid ${pid}): no event received within 8s -- looks hung`));
    }, 8000);

    native.startAudioCapture(pid, true, (samples, frameCountOrError) => {
      clearTimeout(watchdog);
      native.stopAudioCapture();
      if (samples === null) {
        resolve(`${label} (pid ${pid}): got clear error -> ${frameCountOrError}`);
      } else {
        reject(new Error(`${label} (pid ${pid}): expected an error event, got audio data instead`));
      }
    });
  });
}

async function main() {
  console.log(await testPid(34744, 'exited pid'));
  console.log(await testPid(999999, 'nonexistent pid'));
  console.log('ALL_OK');
}

main().catch((err) => {
  console.error('FAILED:', err.message);
  process.exit(1);
});
