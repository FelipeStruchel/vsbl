// desktop/renderer/views/UpdateBadge.tsx

/** Small fixed-corner icon shown once an update finished downloading
 * silently in the background -- clicking installs it now (quits and
 * relaunches on the new version); ignoring it still installs on the next
 * normal quit, unchanged from the existing electron-updater default. */
export function UpdateBadge({ onInstall }: { onInstall: () => void }): JSX.Element {
  return (
    <button
      type="button"
      className="update-badge"
      onClick={onInstall}
      title="Atualização pronta — clique para instalar agora"
      aria-label="Atualização pronta — clique para instalar agora"
    >
      🔄
    </button>
  );
}
