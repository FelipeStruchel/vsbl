// desktop/renderer/views/SetupView.tsx
import { useEffect, useState } from "react";
import { useAppState } from "../state/useAppState.js";
import { RoomChip } from "./RoomChip.js";
import { SourcePicker } from "./SourcePicker.js";
import { QUALITY_PRESETS, DEFAULT_QUALITY_ID, FPS_OPTIONS, DEFAULT_FPS } from "../../../web/src/quality.js";
import type { Store } from "../state/store.js";

export function SetupView({
  store,
  onGoLive,
  onCancel,
  submitLabel = "Ir ao vivo",
}: {
  store: Store;
  onGoLive: (password?: string) => void;
  onCancel?: () => void;
  submitLabel?: string;
}): JSX.Element {
  const state = useAppState(store);
  const [password, setPassword] = useState("");
  const [commsApps, setCommsApps] = useState<CommsApp[]>([]);

  useEffect(() => {
    void window.vsblDesktop.listCommsApps().then(setCommsApps);
  }, []);

  // A room stays open across "Parar compartilhamento" (spec §4.4) -- its
  // password was already fixed at creation, so the field is locked once a
  // slug/URL already exists from a previous "Ir ao vivo" in this run.
  const roomAlreadyOpen = state.url !== null;

  return (
    <div className="setup-view">
      <section className="setup-view__sources">
        <SourcePicker store={store} />
      </section>
      <aside className="setup-view__panel">
        <div className="setup-view__room">
          <RoomChip roomName={state.roomName} url={state.url} onCopy={() => window.vsblDesktop.copyToClipboard(state.url ?? "")} />
          <label className="setup-view__password">
            senha (opcional)
            <input
              id="room-password"
              type="password"
              value={roomAlreadyOpen ? "" : password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={roomAlreadyOpen}
              placeholder={roomAlreadyOpen ? "definida na criação da sala" : ""}
            />
          </label>
        </div>

        <label className="setup-view__field">
          Excluir o áudio deste app do compartilhamento
          <select
            id="exclude-select"
            value={state.excludePid ?? ""}
            onChange={(e) => store.patch({ excludePid: e.target.value ? Number(e.target.value) : null })}
          >
            <option value="">Nenhum</option>
            {commsApps.map((app) => (
              <option key={app.pid} value={app.pid}>
                {app.exeName}
              </option>
            ))}
          </select>
        </label>

        <div className="setup-view__quality-row">
          <label className="setup-view__field">
            Qualidade
            <select id="quality-select" value={state.qualityId} onChange={(e) => store.patch({ qualityId: e.target.value })}>
              {QUALITY_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
            </select>
          </label>
          <label className="setup-view__field">
            Taxa de quadros
            <select id="fps-select" value={state.fps} onChange={(e) => store.patch({ fps: Number(e.target.value) })}>
              {FPS_OPTIONS.map((fps) => (
                <option key={fps} value={fps}>
                  {fps} fps
                </option>
              ))}
            </select>
          </label>
        </div>

        {state.error && <p className="setup-view__error">{state.error}</p>}

        <div className="setup-view__submit-row">
          {onCancel && (
            <button type="button" id="cancel-btn" className="setup-view__cancel" onClick={onCancel}>
              Cancelar
            </button>
          )}
          <button
            type="button"
            id="go-live-btn"
            className="setup-view__go-live"
            disabled={!state.selectedSourceId || state.phase === "starting"}
            onClick={() => onGoLive(roomAlreadyOpen ? undefined : password || undefined)}
          >
            {submitLabel}
          </button>
        </div>
      </aside>
    </div>
  );
}
