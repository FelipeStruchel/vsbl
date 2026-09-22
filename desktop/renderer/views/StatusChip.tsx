// desktop/renderer/views/StatusChip.tsx
import type { ConnectionState } from "../state/store.js";

const LABEL: Record<ConnectionState, string> = {
  online: "no ar",
  reconnecting: "reconectando",
  offline: "sem rede",
};

export function StatusChip({ connection }: { connection: ConnectionState }): JSX.Element {
  return (
    <span className={`status-chip status-chip--${connection}`}>
      <span className="status-chip__dot" aria-hidden="true" />
      {LABEL[connection]}
    </span>
  );
}
