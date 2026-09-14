// Task 6.2 E2E verification helper: drives a real Edge instance (already
// running headless with --remote-debugging-port=9222) via the raw Chrome
// DevTools Protocol, as a substitute for Playwright (whose MCP tool requires
// a browser distribution unavailable in this sandbox). Connects to an
// already-navigated tab (created separately via PowerShell's
// Invoke-WebRequest -- Node's fetch()/http both mangle a /json/new?<url>
// query that itself embeds a full URL, confirmed empirically; PowerShell's
// client doesn't), clicks "Entrar na sala", and inspects the resulting video
// tile to confirm the desktop host's stream is actually received.
// Read from a file instead of argv -- passing a ws:// URL as a CLI arg
// through bash -> cmd.exe -> node quoting layers was getting mangled.
const fs = require('fs');
const wsUrl = fs.readFileSync(process.argv[2] || 'ws-url.txt', 'utf8').trim();

async function main() {
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map();

  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data.toString());
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });

  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  function send(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.result?.exceptionDetails) {
      throw new Error(JSON.stringify(result.result.exceptionDetails));
    }
    return result.result?.result?.value;
  }

  await send('Runtime.enable');
  await send('Page.enable');

  // Wait for the page to actually finish loading before interacting.
  await new Promise((resolve) => setTimeout(resolve, 2000));

  const enterClicked = await evaluate(`
    (() => {
      const btn = document.getElementById('enter');
      if (!btn) return false;
      btn.click();
      return true;
    })()
  `);

  await new Promise((resolve) => setTimeout(resolve, 4000));

  const report = await evaluate(`
    (() => {
      const video = document.querySelector('#tiles .tile video');
      const statusEl = document.getElementById('status');
      if (!video) {
        return { videoFound: false, statusText: statusEl ? statusEl.textContent : null };
      }
      const stream = video.srcObject;
      return {
        videoFound: true,
        videoWidth: video.videoWidth,
        videoHeight: video.videoHeight,
        hasSrcObject: !!stream,
        videoTrackCount: stream ? stream.getVideoTracks().length : null,
        audioTrackCount: stream ? stream.getAudioTracks().length : null,
        needsGesture: video.dataset.needsGesture === 'true',
        statusText: statusEl ? statusEl.textContent : null,
      };
    })()
  `);

  console.log('ENTER_CLICKED', enterClicked);
  console.log('REPORT', JSON.stringify(report, null, 2));

  ws.close();
}

main().catch((err) => {
  console.error('FAILED', err);
  process.exit(1);
});
