// desktop/renderer/views/ViewerList.tsx
import { peerColor } from "../../../web/src/brand/room-identity.js";
import type { RemotePeer, ViewerHealth } from "../state/store.js";

const HEALTH_LABEL: Record<ViewerHealth, string> = {
  connecting: "conectando",
  good: "boa",
  weak: "fraca",
  bad: "ruim",
};

export function ViewerList({ peers }: { peers: ReadonlyMap<string, RemotePeer> }): JSX.Element {
  if (peers.size === 0) {
    return <p className="viewer-list viewer-list--empty">Ninguém mais na sala ainda.</p>;
  }
  return (
    <ul className="viewer-list">
      {[...peers.entries()].map(([peerId, peer]) => (
        <li key={peerId} className={`viewer-list__row viewer-list__row--${peer.health}`}>
          <span className="viewer-list__dot" style={{ background: `var(--room-${peerColor(peerId)})` }} aria-hidden="true" />
          <span className="viewer-list__username">
            {peer.username}
            {peer.isOwner ? " · dono" : ""}
          </span>
          {peer.sharing && (
            <span className="viewer-list__sharing" title="compartilhando agora" aria-label="compartilhando agora">
              🔴
            </span>
          )}
          <span className="viewer-list__rtt">{peer.metrics.rttMs === null ? "--" : `${peer.metrics.rttMs}ms`}</span>
          <span className="viewer-list__fps">{peer.metrics.fps === null ? "--" : `${peer.metrics.fps}fps`}</span>
          <span className="viewer-list__health">{HEALTH_LABEL[peer.health]}</span>
        </li>
      ))}
    </ul>
  );
}
