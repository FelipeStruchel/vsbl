// desktop/renderer/views/SetupView.tsx
import { useEffect, useState } from "react";
import { useAppState } from "../state/useAppState.js";
import { RoomChip } from "./RoomChip.js";
import { SourcePicker } from "./SourcePicker.js";
import { QUALITY_PRESETS, DEFAULT_QUALITY_ID, FPS_OPTIONS, DEFAULT_FPS } from "../../../web/src/quality.js";
import { parseRoom } from "../../../web/src/ice.js";
import type { Store } from "../state/store.js";

/** Accepts either a full room URL (any origin -- pasted links may point at
 * a different deployment during testing) or a bare slug. Falls back to the
 * trimmed input verbatim when it's neither a parseable room URL nor empty,
 * letting the server's own slug validation (signaling/src/app.ts) be the
 * single source of truth for what's actually a valid slug. */
function parseRoomInput(input: string): string {
  const trimmed = input.trim();
  try {
    const url = new URL(trimmed);
    return parseRoom(url.pathname) ?? trimmed;
  } catch {
    return trimmed;
  }
}

export function SetupView({
  store,
  onGoLive,
  onCancel,
  submitLabel = "Ir ao vivo",
}: {
  store: Store;
  onGoLive: (password?: string, joinSlug?: string) => void;
  onCancel?: () => void;
  submitLabel?: string;
}): JSX.Element {
  const state = useAppState(store);
  const [password, setPassword] = useState("");
  const [commsApps, setCommsApps] = useState<CommsApp[]>([]);
  // "Entrar com um link" only makes sense for the very first setup screen --
  // reusing SetupView for "trocar tela" (onCancel set) is about picking a
  // new source in the SAME room already joined, not a chance to join a
  // different one (spec 2 §6.5).
  const [entryMode, setEntryMode] = useState<"create" | "join">("create");
  const [joinInput, setJoinInput] = useState("");

  useEffect(() => {
    void window.vsblDesktop.listCommsApps().then(setCommsApps);
  }, []);

  // A room stays open across "Parar compartilhamento" (spec §4.4) -- its
  // password was already fixed at creation, so the field is locked once a
  // slug/URL already exists from a previous "Ir ao vivo" in this run.
  const roomAlreadyOpen = state.url !== null;
  const isJoinMode = !onCancel && entryMode === "join";

  const handleSubmit = (): void => {
    if (isJoinMode) {
      const slug = parseRoomInput(joinInput);
      if (!slug) return;
      onGoLive(password || undefined, slug);
      return;
    }
    onGoLive(roomAlreadyOpen ? undefined : password || undefined);
  };

  return (
    <div className="setup-view">
      <section className="setup-view__sources">
        <SourcePicker store={store} />
      </section>
      <aside className="setup-view__panel">
        {!onCancel && (
          <div className="setup-view__mode-tabs" role="tablist">
            <button
              type="button"
              id="entry-mode-create"
              role="tab"
              aria-selected={entryMode === "create"}
              onClick={() => setEntryMode("create")}
            >
              Criar sala
            </button>
            <button
              type="button"
              id="entry-mode-join"
              role="tab"
              aria-selected={entryMode === "join"}
              onClick={() => setEntryMode("join")}
            >
              Entrar com um link
            </button>
          </div>
        )}

        {isJoinMode ? (
          <label className="setup-view__field">
            Link ou código da sala
            <input
              id="join-link-input"
              type="text"
              value={joinInput}
              onChange={(e) => setJoinInput(e.target.value)}
              placeholder="https://.../room/abcdefghijkl"
            />
          </label>
        ) : (
          <div className="setup-view__room">
            <RoomChip roomName={state.roomName} url={state.url} onCopy={() => window.vsblDesktop.copyToClipboard(state.url ?? "")} />
          </div>
        )}

        <label className="setup-view__password">
          senha {isJoinMode ? "(se a sala pedir)" : "(opcional)"}
          <input
            id="room-password"
            type="password"
            value={!isJoinMode && roomAlreadyOpen ? "" : password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={!isJoinMode && roomAlreadyOpen}
            placeholder={!isJoinMode && roomAlreadyOpen ? "definida na criação da sala" : ""}
          />
        </label>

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
            disabled={!state.selectedSourceId || state.phase === "starting" || (isJoinMode && !joinInput.trim())}
            onClick={handleSubmit}
          >
            {submitLabel}
          </button>
        </div>
      </aside>
    </div>
  );
}
