// desktop/renderer/app/App.tsx
import { useCallback, useEffect, useRef } from "react";
import { useAppState } from "../state/useAppState.js";
import { SetupView } from "../views/SetupView.js";
import { LivePanel } from "../views/LivePanel.js";
import type { Store } from "../state/store.js";
import type { SessionApi } from "../services/session.js";
import type { CaptureApi } from "../services/capture.js";

export function App({
  store,
  session,
  capture,
}: {
  store: Store;
  session: SessionApi;
  capture: CaptureApi;
}): JSX.Element {
  const state = useAppState(store);
  const switchInFlightRef = useRef(false);

  // Spec §4.3: the room name/color show in the setup view before "Ir ao
  // vivo" is ever clicked -- generated once, locally, with no connection.
  useEffect(() => {
    session.ensureLocalRoom();
  }, [session]);

  const handleSetupSubmit = useCallback(
    async (password?: string, joinSlug?: string) => {
      const snapshot = store.getSnapshot();
      if (!snapshot.selectedSourceId) return;

      if (snapshot.phase === "switching") {
        if (switchInFlightRef.current) return;
        switchInFlightRef.current = true;
        try {
          await capture.switchSource(
            { sourceId: snapshot.selectedSourceId, qualityId: snapshot.qualityId, fps: snapshot.fps },
            session.replaceVideoTrack,
          );
        } catch (err) {
          store.patch({ error: `Falha ao trocar de fonte: ${(err as Error).message}` });
        } finally {
          switchInFlightRef.current = false;
        }
        await window.vsblDesktop.setWindowMode(store.getSnapshot().mode);
        store.patch({ phase: "live" });
        return;
      }

      // Spec §4.4: "Ir ao vivo" is one transaction -- a room-open failure
      // never starts capture, and a capture failure never leaves a room
      // open that this action itself created.
      const hadRoomBefore = snapshot.url !== null;
      store.patch({ phase: "starting", error: null });
      if (!hadRoomBefore) {
        try {
          if (joinSlug) {
            await session.joinRoom(joinSlug, password, true, true);
          } else {
            await session.connect(password);
          }
        } catch (err) {
          store.patch({
            phase: "setup",
            error: joinSlug ? (err as Error).message : "Não foi possível abrir a sala.",
          });
          return;
        }
      }
      try {
        const s = store.getSnapshot();
        const stream = await capture.startShare({
          sourceId: s.selectedSourceId!,
          excludePid: s.excludePid,
          qualityId: s.qualityId,
          fps: s.fps,
        });
        session.offerStreamToAllPeers(stream);
        window.vsblDesktop.reportShareStarted({ hasAudio: stream.getAudioTracks().length > 0 });
        await window.vsblDesktop.setWindowMode("compact");
        store.patch({ phase: "live", mode: "compact" });
      } catch (err) {
        if (!hadRoomBefore) session.leaveRoom();
        const message = `Falha ao iniciar o compartilhamento: ${(err as Error).message}`;
        window.vsblDesktop.reportShareFailed(message);
        store.patch({ phase: "setup", error: message });
      }
    },
    [store, session, capture],
  );

  const handleTrocarTela = useCallback(async () => {
    // Window resizes to the setup preset to fit the source grid, but
    // store.mode (compact/expanded) is deliberately left untouched here --
    // it's what handleSetupSubmit/handleCancelSwitch restore to below.
    // The phase flips to "switching" before the (async) window resize is
    // awaited -- same "patch first, then await the side-effecting IPC call"
    // ordering handleParar below uses -- so the source picker appears the
    // instant the button is clicked, instead of waiting on an IPC round-trip.
    store.patch({ phase: "switching", selectedSourceId: null });
    await window.vsblDesktop.setWindowMode("setup");
  }, [store]);

  const handleCancelSwitch = useCallback(async () => {
    if (switchInFlightRef.current) return; // a confirm is already committed -- can't meaningfully cancel mid-flight
    await window.vsblDesktop.setWindowMode(store.getSnapshot().mode);
    store.patch({ phase: "live" });
  }, [store]);

  const handleParar = useCallback(async () => {
    store.patch({ phase: "stopping" });
    capture.stopShare();
    session.stopSharing();
    await window.vsblDesktop.setWindowMode("setup");
    store.patch({ phase: "setup", mode: "setup" });
  }, [store, session, capture]);

  const handleToggleExpand = useCallback(async () => {
    const next = store.getSnapshot().mode === "expanded" ? "compact" : "expanded";
    await window.vsblDesktop.setWindowMode(next);
    store.patch({ mode: next });
  }, [store]);

  // Spec 2 §6.1/§6.2/§6.3: keep the main process's close-confirm/hotkey
  // guard and the persisted prefs file in sync with the live store.
  useEffect(() => {
    window.vsblDesktop.notifyPhaseChanged(state.phase);
  }, [state.phase]);

  useEffect(() => window.vsblDesktop.onStopHotkey(() => void handleParar()), [handleParar]);

  useEffect(() => {
    void window.vsblDesktop.setPrefs({
      qualityId: state.qualityId,
      fps: state.fps,
      excludePid: state.excludePid,
      alwaysOnTop: state.alwaysOnTop,
    });
  }, [state.qualityId, state.fps, state.excludePid, state.alwaysOnTop]);

  if (state.phase === "switching") {
    return (
      <SetupView
        store={store}
        onGoLive={(p, joinSlug) => void handleSetupSubmit(p, joinSlug)}
        onCancel={() => void handleCancelSwitch()}
        submitLabel="Confirmar"
      />
    );
  }
  if (state.phase === "live" || state.phase === "stopping") {
    return (
      <LivePanel
        store={store}
        capture={capture}
        onTrocarTela={() => void handleTrocarTela()}
        onParar={() => void handleParar()}
        onToggleExpand={() => void handleToggleExpand()}
      />
    );
  }
  return <SetupView store={store} onGoLive={(p, joinSlug) => void handleSetupSubmit(p, joinSlug)} />;
}
