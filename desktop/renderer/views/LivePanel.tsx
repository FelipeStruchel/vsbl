// desktop/renderer/views/LivePanel.tsx
import { useCallback, useEffect, useRef } from "react";
import { useAppState } from "../state/useAppState.js";
import { StatusChip } from "./StatusChip.js";
import { RoomChip } from "./RoomChip.js";
import { AudioMeter } from "./AudioMeter.js";
import { ViewerList } from "./ViewerList.js";
import { worstViewerHealth } from "../state/store.js";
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
  onTrocarTela,
  onParar,
  onToggleExpand,
}: {
  store: Store;
  capture: CaptureApi;
  onTrocarTela: () => void;
  onParar: () => void;
  onToggleExpand: () => void;
}): JSX.Element {
  const state = useAppState(store);
  const videoRef = useRef<HTMLVideoElement>(null);
  const expanded = state.mode === "expanded";

  useEffect(() => {
    if (!expanded || !videoRef.current) return;
    videoRef.current.srcObject = capture.getActiveStream();
  }, [expanded, capture]);

  const handleToggleAlwaysOnTop = useCallback(async () => {
    const next = !store.getSnapshot().alwaysOnTop;
    await window.vsblDesktop.setAlwaysOnTop(next);
    store.patch({ alwaysOnTop: next });
  }, [store]);

  const viewerCount = state.viewers.size;
  const worst = worstViewerHealth(state.viewers);
  const muted = state.audio.status === "muted";

  return (
    <div className={`live-panel${expanded ? " live-panel--expanded" : ""}`}>
      {expanded && <video ref={videoRef} className="live-panel__preview" autoPlay muted playsInline />}
      <div className="live-panel__side">
        <div className="live-panel__top">
          <StatusChip connection={state.connection} />
          <span className="live-panel__viewer-count">
            {viewerCount === 1 ? "1 pessoa" : `${viewerCount} pessoas`}
            {worst && worst !== "good" ? ` · sinal ${HEALTH_LABEL[worst]}` : ""}
          </span>
        </div>
        <RoomChip
          roomName={state.roomName}
          url={state.url}
          onCopy={() => window.vsblDesktop.copyToClipboard(state.url ?? "")}
        />
        <AudioMeter audio={state.audio} levelRef={capture.getAudioLevelRef()} onToggleMute={() => capture.setMuted(!muted)} />
        {expanded && <ViewerList viewers={state.viewers} />}
        <div className="live-panel__actions">
          <button type="button" id="switch-source-btn" onClick={onTrocarTela}>
            Trocar tela
          </button>
          <button type="button" id="stop-share-btn" onClick={onParar}>
            Parar
          </button>
          <button
            type="button"
            id="always-on-top-btn"
            onClick={() => void handleToggleAlwaysOnTop()}
            aria-pressed={state.alwaysOnTop}
            aria-label={state.alwaysOnTop ? "desativar sempre no topo" : "sempre no topo"}
          >
            📌
          </button>
          <button
            type="button"
            id="toggle-expand-btn"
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
