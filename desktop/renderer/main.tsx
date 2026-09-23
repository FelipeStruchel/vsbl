import { createRoot } from "react-dom/client";
import "./app.css";
import { createStore, DEFAULT_STATE } from "./state/store.js";
import { createSession } from "./services/session.js";
import { createCapture } from "./services/capture.js";
import { App } from "./app/App.js";
import { setupHarness } from "./harness/index.js";

// Wrapped in an async function rather than a top-level await: esbuild's
// --format=iife build (desktop/package.json's build:renderer script) does
// not support top-level await.
async function main(): Promise<void> {
  const [clientId, prefs] = await Promise.all([
    window.vsblDesktop.getSessionToken(),
    window.vsblDesktop.getPrefs(),
  ]);
  const store = createStore({
    ...DEFAULT_STATE,
    qualityId: prefs.qualityId ?? DEFAULT_STATE.qualityId,
    fps: prefs.fps ?? DEFAULT_STATE.fps,
    excludePid: prefs.excludePid ?? DEFAULT_STATE.excludePid,
    alwaysOnTop: prefs.alwaysOnTop ?? DEFAULT_STATE.alwaysOnTop,
    username: prefs.username ?? DEFAULT_STATE.username,
  });
  const session = createSession(store, clientId);
  const capture = createCapture(store);

  setupHarness(store, session, capture);

  const root = document.getElementById("root");
  if (!root) throw new Error("#root not found");
  createRoot(root).render(<App store={store} session={session} capture={capture} />);
}

void main();
