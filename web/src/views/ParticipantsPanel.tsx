// web/src/views/ParticipantsPanel.tsx
import type { JSX } from "react";
import type { RemotePeer } from "../state/store.js";

const STATE_LABEL: Record<RTCPeerConnectionState, string> = {
  new: "conectando",
  connecting: "conectando",
  connected: "conectado",
  disconnected: "reconectando",
  failed: "reconectando",
  closed: "desconectado",
};

export interface ParticipantsPanelProps {
  peers: ReadonlyMap<string, RemotePeer>;
  selfUsername: string;
  selfSharing: boolean;
  open: boolean;
  onClose: () => void;
}

export function ParticipantsPanel({
  peers, selfUsername, selfSharing, open, onClose,
}: ParticipantsPanelProps): JSX.Element | null {
  if (!open) return null;
  return (
    <div className="participants-panel" role="dialog" aria-label="Participantes">
      <div className="participants-panel__header">
        <span>Participantes</span>
        <button type="button" onClick={onClose} aria-label="Fechar">×</button>
      </div>
      <ul className="participants-panel__list">
        <li>
          <span className="participants-panel__name">{selfUsername || "Anônimo"} (você)</span>
          {selfSharing && <span className="participants-panel__sharing">compartilhando</span>}
        </li>
        {[...peers.entries()].map(([id, p]) => (
          <li key={id}>
            <span className="participants-panel__name">{p.username}</span>
            {p.sharing && <span className="participants-panel__sharing">compartilhando</span>}
            <span className="participants-panel__state">{STATE_LABEL[p.state]}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
