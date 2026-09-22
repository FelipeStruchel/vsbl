// desktop/renderer/views/RoomChip.tsx
import { useState } from "react";

export function RoomChip({
  roomName,
  url,
  onCopy,
}: {
  roomName: string | null;
  url: string | null;
  onCopy: () => void;
}): JSX.Element {
  const [copied, setCopied] = useState(false);

  function handleCopy(): void {
    onCopy();
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div className="room-chip">
      <span className="room-chip__name">{roomName ? `sala ${roomName}` : "gerando sala..."}</span>
      <button type="button" onClick={handleCopy} disabled={!url}>
        {copied ? "Copiado!" : "Copiar link"}
      </button>
    </div>
  );
}
