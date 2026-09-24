// web/src/views/LiveRoom.tsx
import { useEffect, useRef, useState, type JSX } from "react";
import { useAppState } from "../state/useAppState.js";
import { useIsMobile } from "../app/useIsMobile.js";
import { Grid } from "./Grid.js";
import { ControlsBar } from "./ControlsBar.js";
import { ParticipantsPanel } from "./ParticipantsPanel.js";
import type { Store } from "../state/store.js";
import type { SessionApi } from "../services/session.js";

export interface LiveRoomProps {
  store: Store;
  session: SessionApi;
  roomName: string;
  onOpenShareSetup: () => void;
}

export function LiveRoom({ store, session, roomName, onOpenShareSetup }: LiveRoomProps): JSX.Element {
  const state = useAppState(store);
  const isMobile = useIsMobile();
  const [panelOpen, setPanelOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onChange = () => setIsFullscreen(document.fullscreenElement !== null);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const toggleFullscreen = (): void => {
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      void rootRef.current?.requestFullscreen();
    }
  };

  const sharingCount = [...state.peers.values()].filter((p) => p.sharing).length + (state.selfSharing ? 1 : 0);
  const nobodySharing = sharingCount === 0;
  const anyoneEverJoined = state.peers.size > 0;
  const participantCount = state.peers.size + 1;

  return (
    <div className="live-room" ref={rootRef}>
      <div className="live-room__topbar">
        <span className={`live-room__dot live-room__dot--${state.status}`} aria-hidden="true" />
        <span className="live-room__room-name">{roomName}</span>
      </div>
      <button type="button" className="live-room__people-chip" onClick={() => setPanelOpen(true)}>
        👤 {participantCount}
      </button>

      {nobodySharing ? (
        <p className="live-room__empty">
          {anyoneEverJoined
            ? "Ninguém está transmitindo no momento."
            : "Ainda ninguém está transmitindo nesta sala."}
        </p>
      ) : (
        <Grid peers={state.peers} selfStream={state.selfStream} selfUsername={state.username} audioMuted={state.audioMuted} />
      )}

      <ControlsBar
        isMobile={isMobile}
        selfSharing={state.selfSharing}
        audioMuted={state.audioMuted}
        isFullscreen={isFullscreen}
        onToggleMute={() => store.patch({ audioMuted: !state.audioMuted })}
        onToggleFullscreen={toggleFullscreen}
        onShare={onOpenShareSetup}
        onSwitchSource={() => void session.switchSource()}
        onStop={() => session.stopSharing()}
      />

      <ParticipantsPanel
        peers={state.peers}
        selfUsername={state.username}
        selfSharing={state.selfSharing}
        open={panelOpen}
        onClose={() => setPanelOpen(false)}
      />
    </div>
  );
}
