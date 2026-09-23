// desktop/renderer/app/App.tsx
import { useCallback, useEffect, useRef, useState } from "react";
import { useAppState } from "../state/useAppState.js";
import { SetupView } from "../views/SetupView.js";
import { LivePanel } from "../views/LivePanel.js";
import { UpdateBadge } from "../views/UpdateBadge.js";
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
  const [deepLinkSlug, setDeepLinkSlug] = useState<string | undefined>(undefined);

  useEffect(() => window.vsblDesktop.onDeepLinkRoom((slug) => {
    if (store.getSnapshot().roomPhase === "not-in-room") setDeepLinkSlug(slug);
  }), [store]);

  useEffect(() => window.vsblDesktop.onUpdateReady(() => store.patch({ updateReady: true })), [store]);

  useEffect(() => {
    session.ensureLocalRoom();
  }, [session]);

  const handleEnterRoom = useCallback(
    async (username: string, joinSlug: string | undefined, password: string | undefined) => {
      store.patch({ roomPhase: "joining", username, error: null });
      try {
        if (joinSlug) {
          await session.joinRoom(joinSlug, password, username, true);
        } else {
          await session.connect(password, username);
        }
        store.patch({ roomPhase: "in-room", mode: "expanded" });
      } catch (err) {
        store.patch({
          roomPhase: "not-in-room",
          error: joinSlug ? (err as Error).message : "Não foi possível abrir a sala.",
        });
      }
    },
    [store, session],
  );

  const handleSubmitSource = useCallback(async () => {
    const snapshot = store.getSnapshot();
    if (!snapshot.selectedSourceId) return;
    const wasAlreadySharing = capture.getActiveStream() !== null;

    if (wasAlreadySharing) {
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
      store.patch({ sharingPhase: "sharing" });
      return;
    }

    store.patch({ sharingPhase: "starting", error: null });
    try {
      const s = store.getSnapshot();
      const stream = await capture.startShare({
        sourceId: s.selectedSourceId!,
        excludePid: s.excludePid,
        qualityId: s.qualityId,
        fps: s.fps,
      });
      session.startSharing(stream);
      window.vsblDesktop.reportShareStarted({ hasAudio: stream.getAudioTracks().length > 0 });
      await window.vsblDesktop.setWindowMode("compact");
      store.patch({ sharingPhase: "sharing", mode: "compact" });
    } catch (err) {
      const message = `Falha ao iniciar o compartilhamento: ${(err as Error).message}`;
      window.vsblDesktop.reportShareFailed(message);
      store.patch({ sharingPhase: "idle", error: message });
    }
  }, [store, session, capture]);

  const handleShareOrSwitch = useCallback(async () => {
    store.patch({ sharingPhase: "switching", selectedSourceId: null });
    await window.vsblDesktop.setWindowMode("setup");
  }, [store]);

  const handleCancelSource = useCallback(async () => {
    if (switchInFlightRef.current) return;
    const wasSharing = capture.getActiveStream() !== null;
    await window.vsblDesktop.setWindowMode(store.getSnapshot().mode);
    store.patch({ sharingPhase: wasSharing ? "sharing" : "idle" });
  }, [store, capture]);

  const handleParar = useCallback(async () => {
    store.patch({ sharingPhase: "stopping" });
    capture.stopShare();
    session.stopSharing();
    await window.vsblDesktop.setWindowMode("expanded");
    store.patch({ sharingPhase: "idle", mode: "expanded" });
  }, [store, session, capture]);

  const handleSair = useCallback(async () => {
    const sharing = store.getSnapshot().sharingPhase;
    if (sharing === "sharing" || sharing === "switching") {
      capture.stopShare();
      session.stopSharing();
    }
    session.leaveRoom();
    await window.vsblDesktop.setWindowMode("setup");
    store.patch({ roomPhase: "not-in-room", sharingPhase: "idle", mode: "setup" });
  }, [store, session, capture]);

  const handleToggleExpand = useCallback(async () => {
    const next = store.getSnapshot().mode === "expanded" ? "compact" : "expanded";
    await window.vsblDesktop.setWindowMode(next);
    store.patch({ mode: next });
  }, [store]);

  // Keeps the main process's close-confirm/hotkey guard in sync with
  // whether a share is actually active -- sharingPhase, not roomPhase
  // (being in a room without sharing needs no warning on close).
  useEffect(() => {
    window.vsblDesktop.notifyPhaseChanged(state.sharingPhase);
  }, [state.sharingPhase]);

  useEffect(() => window.vsblDesktop.onStopHotkey(() => void handleParar()), [handleParar]);

  useEffect(() => {
    void window.vsblDesktop.setPrefs({
      qualityId: state.qualityId,
      fps: state.fps,
      excludePid: state.excludePid,
      alwaysOnTop: state.alwaysOnTop,
      username: state.username,
    });
  }, [state.qualityId, state.fps, state.excludePid, state.alwaysOnTop, state.username]);

  let view: JSX.Element;
  if (state.roomPhase === "not-in-room" || state.roomPhase === "joining") {
    view = (
      <SetupView
        store={store}
        mode="entry"
        onSubmitEntry={(u, slug, pw) => void handleEnterRoom(u, slug, pw)}
        initialJoinSlug={deepLinkSlug}
      />
    );
  } else if (state.sharingPhase === "switching") {
    view = (
      <SetupView
        store={store}
        mode="pick-source"
        onSubmitSource={() => void handleSubmitSource()}
        onCancel={() => void handleCancelSource()}
        submitLabel={capture.getActiveStream() ? "Confirmar" : "Compartilhar"}
      />
    );
  } else {
    view = (
      <LivePanel
        store={store}
        capture={capture}
        onShareOrSwitch={() => void handleShareOrSwitch()}
        onParar={() => void handleParar()}
        onSair={() => void handleSair()}
        onToggleExpand={() => void handleToggleExpand()}
      />
    );
  }

  return (
    <>
      {view}
      {state.updateReady && <UpdateBadge onInstall={() => window.vsblDesktop.installUpdate()} />}
    </>
  );
}
