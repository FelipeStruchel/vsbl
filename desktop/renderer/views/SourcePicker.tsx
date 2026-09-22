// desktop/renderer/views/SourcePicker.tsx
import { useEffect, useState } from "react";
import { useAppState } from "../state/useAppState.js";
import type { Store } from "../state/store.js";

const REFRESH_MS = 2000;
type Tab = "screen" | "window";

export function SourcePicker({ store }: { store: Store }): JSX.Element {
  const state = useAppState(store);
  const [tab, setTab] = useState<Tab>("screen");

  useEffect(() => {
    // Skips the (moderately expensive, thumbnail-generating) refetch once
    // sharing starts -- spec §4.3, same behavior renderer.js's refresh()
    // already had.
    if (state.phase !== "setup") return;
    let cancelled = false;
    async function refresh(): Promise<void> {
      const sources = await window.vsblDesktop.listSources();
      if (!cancelled) {
        const stillPresent = sources.some((s) => s.id === store.getSnapshot().selectedSourceId);
        store.patch({ sources, selectedSourceId: stillPresent ? store.getSnapshot().selectedSourceId : null });
      }
    }
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [state.phase, store]);

  const filtered = state.sources.filter((s) => s.id.startsWith(`${tab}:`));

  return (
    <div className="source-picker">
      <div className="source-picker__tabs" role="tablist">
        <button type="button" id="tab-screen" role="tab" aria-selected={tab === "screen"} onClick={() => setTab("screen")}>
          Telas
        </button>
        <button type="button" id="tab-window" role="tab" aria-selected={tab === "window"} onClick={() => setTab("window")}>
          Janelas
        </button>
      </div>
      <div className="source-picker__grid">
        {filtered.map((source) => (
          <button
            key={source.id}
            type="button"
            className={`source-card${source.id === state.selectedSourceId ? " source-card--selected" : ""}`}
            data-source-id={source.id}
            onClick={() => store.patch({ selectedSourceId: source.id })}
          >
            {source.thumbnailDataUrl && <img src={source.thumbnailDataUrl} alt="" />}
            <span>{source.name}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
