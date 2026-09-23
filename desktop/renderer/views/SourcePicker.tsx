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
    // Task 8 note: the old guard here (`if (state.phase !== "setup") return;`,
    // translated to `if (state.sharingPhase !== "switching") return;`) is
    // dead code under the new App.tsx -- SourcePicker is only ever mounted
    // from SetupView's "pick-source" mode, which App.tsx renders only while
    // `sharingPhase === "switching"`; the moment that stops being true, the
    // parent stops rendering this subtree at all, and this effect's own
    // cleanup (below) runs via unmount instead of via a guard re-check. A
    // sharingPhase-based guard inside the effect body only breaks isolated
    // renders (e.g. SetupView.test.tsx mounting `mode="pick-source"`
    // directly against a fresh store, whose sharingPhase defaults to
    // "idle") without ever doing anything in production, so it's dropped
    // rather than translated.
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
  }, [store]);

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
