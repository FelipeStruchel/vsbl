// desktop/renderer/views/ViewerList.tsx
import { peerColor } from "../../../web/src/brand/room-identity.js";
import type { ViewerEntry, ViewerHealth } from "../state/store.js";

const HEALTH_LABEL: Record<ViewerHealth, string> = {
  connecting: "conectando",
  good: "boa",
  weak: "fraca",
  bad: "ruim",
};

export function ViewerList({ viewers }: { viewers: ReadonlyMap<string, ViewerEntry> }): JSX.Element {
  if (viewers.size === 0) {
    return <p className="viewer-list viewer-list--empty">Ninguém assistindo ainda.</p>;
  }
  return (
    <ul className="viewer-list">
      {[...viewers.entries()].map(([peerId, entry]) => (
        <li key={peerId} className={`viewer-list__row viewer-list__row--${entry.health}`}>
          <span className="viewer-list__dot" style={{ background: `var(--room-${peerColor(peerId)})` }} aria-hidden="true" />
          <span className="viewer-list__rtt">{entry.metrics.rttMs === null ? "--" : `${entry.metrics.rttMs}ms`}</span>
          <span className="viewer-list__fps">{entry.metrics.fps === null ? "--" : `${entry.metrics.fps}fps`}</span>
          <span className="viewer-list__health">{HEALTH_LABEL[entry.health]}</span>
        </li>
      ))}
    </ul>
  );
}
