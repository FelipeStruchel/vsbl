// desktop/renderer/views/LivePanel.tsx
import { useCallback } from "react";
import { useAppState } from "../state/useAppState.js";
import { StatusChip } from "./StatusChip.js";
import { RoomChip } from "./RoomChip.js";
import { AudioMeter } from "./AudioMeter.js";
import { ViewerList } from "./ViewerList.js";
import { Grid } from "./Grid.js";
import { worstPeerHealth } from "../state/store.js";
import type { Store, ViewerHealth } from "../state/store.js";
import type { CaptureApi } from "../services/capture.js";

const HEALTH_LABEL: Record<ViewerHealth, string> = {
  connecting: "conectando",
  good: "boa",
  weak: "fraca",
  bad: "ruim",
};

export function LivePanel({
  store,
  capture,
  onShareOrSwitch,
  onParar,
  onSair,
  onToggleExpand,
}: {
  store: Store;
  capture: CaptureApi;
  onShareOrSwitch: () => void;
  onParar: () => void;
  onSair: () => void;
  onToggleExpand: () => void;
}): JSX.Element {
  const state = useAppState(store);
  const expanded = state.mode === "expanded";
  const sharing = state.sharingPhase === "sharing";

  const handleToggleAlwaysOnTop = useCallback(async () => {
    const next = !store.getSnapshot().alwaysOnTop;
    await window.vsblDesktop.setAlwaysOnTop(next);
    store.patch({ alwaysOnTop: next });
  }, [store]);

  const peerCount = state.peers.size;
  const worst = worstPeerHealth(state.peers);
  const muted = state.audio.status === "muted";

  return (
    <div className={`live-panel${expanded ? " live-panel--expanded" : ""}`}>
      {expanded && <Grid peers={state.peers} selfStream={sharing ? capture.getActiveStream() : null} selfUsername={state.username} />}
      <div className="live-panel__side">
        <div className="live-panel__top">
          <StatusChip connection={state.connection} />
          <span className="live-panel__viewer-count">
            {peerCount === 1 ? "1 pessoa" : `${peerCount} pessoas`}
            {worst && worst !== "good" ? ` · sinal ${HEALTH_LABEL[worst]}` : ""}
          </span>
        </div>
        <RoomChip roomName={state.roomName} url={state.url} onCopy={() => window.vsblDesktop.copyToClipboard(state.url ?? "")} />
        {sharing && (
          <AudioMeter audio={state.audio} levelRef={capture.getAudioLevelRef()} onToggleMute={() => capture.setMuted(!muted)} />
        )}
        {expanded && <ViewerList peers={state.peers} />}
        <div className="live-panel__actions">
          <button type="button" onClick={onShareOrSwitch}>
            {sharing ? "Trocar tela" : "Compartilhar tela"}
          </button>
          {sharing && (
            <button type="button" onClick={onParar}>
              Parar
            </button>
          )}
          <button type="button" onClick={onSair}>
            Sair
          </button>
          <button
            type="button"
            onClick={() => void handleToggleAlwaysOnTop()}
            aria-pressed={state.alwaysOnTop}
            aria-label={state.alwaysOnTop ? "desativar sempre no topo" : "sempre no topo"}
          >
            📌
          </button>
          <button
            type="button"
            onClick={onToggleExpand}
            aria-label={expanded ? "modo compacto" : "expandir"}
          >
            {expanded ? "⤡" : "⤢"}
          </button>
        </div>
      </div>
    </div>
  );
}
