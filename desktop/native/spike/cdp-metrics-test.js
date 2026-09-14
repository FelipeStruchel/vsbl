// Verifies the web app's new ping/fps metrics readout (replacing the old
// volume slider) with a real two-tab host+viewer test over CDP.
const fs = require('fs');

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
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

    ws.addEventListener('open', () => {
      const send = (method, params = {}) => {
        const id = nextId++;
        return new Promise((res) => {
          pending.set(id, res);
          ws.send(JSON.stringify({ id, method, params }));
        });
      };
      const evaluate = async (expression) => {
        const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (result.result?.exceptionDetails) {
          throw new Error(JSON.stringify(result.result.exceptionDetails));
        }
        return result.result?.result?.value;
      };
      resolve({ send, evaluate, close: () => ws.close() });
    });
    ws.addEventListener('error', reject);
  });
}

async function main() {
  const hostWs = fs.readFileSync('ws-host.txt', 'utf8').trim();
  const viewerWs = fs.readFileSync('ws-viewer.txt', 'utf8').trim();

  const host = await connect(hostWs);
  const viewer = await connect(viewerWs);
  await host.send('Runtime.enable');
  await viewer.send('Runtime.enable');

  await new Promise((r) => setTimeout(r, 1500));

  const hostGateBefore = await host.evaluate(
    `getComputedStyle(document.getElementById('gate')).display`
  );
  const hostEntered = await host.evaluate(`
    (() => { const b = document.getElementById('enter'); if (!b) return false; b.click(); return true; })()
  `);
  console.log('hostEntered', hostEntered, 'gateBefore', hostGateBefore);

  await new Promise((r) => setTimeout(r, 500));
  const hostGateAfter = await host.evaluate(
    `getComputedStyle(document.getElementById('gate')).display`
  );
  console.log('hostGateAfter', hostGateAfter);

  await new Promise((r) => setTimeout(r, 1500));

  const viewerEntered = await viewer.evaluate(`
    (() => { const b = document.getElementById('enter'); if (!b) return false; b.click(); return true; })()
  `);
  console.log('viewerEntered', viewerEntered);

  // Let the connection establish and metrics poll at least twice (1s interval).
  await new Promise((r) => setTimeout(r, 5000));

  const viewerReport = await viewer.evaluate(`
    (() => {
      const tile = document.querySelector('#tiles .tile');
      if (!tile) return { tileFound: false };
      const video = tile.querySelector('video');
      const metricsEl = tile.querySelector('.metrics');
      const controlsButtons = Array.from(tile.querySelectorAll('.controls button')).map(b => b.className);
      const muteBtn = tile.querySelector('.mute');
      const volSlider = tile.querySelector('.vol');
      const before = muteBtn ? muteBtn.textContent : null;
      let after = null;
      if (muteBtn) {
        muteBtn.click();
        after = muteBtn.textContent;
      }
      return {
        tileFound: true,
        videoWidth: video.videoWidth,
        videoHeight: video.videoHeight,
        metricsText: metricsEl ? metricsEl.textContent : null,
        controlsButtons,
        hasMuteButton: !!muteBtn,
        hasVolumeSlider: !!volSlider,
        videoMutedAfterToggle: video.muted,
        muteIconBefore: before,
        muteIconAfter: after,
      };
    })()
  `);
  console.log('VIEWER_REPORT', JSON.stringify(viewerReport, null, 2));

  const hostStatus = await host.evaluate(`document.getElementById('status')?.textContent`);
  console.log('hostStatus', hostStatus);

  host.close();
  viewer.close();
}

main().catch((err) => {
  console.error('FAILED', err);
  process.exit(1);
});
