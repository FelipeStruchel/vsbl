// desktop/renderer/views/SetupView.tsx
import { useEffect, useState } from "react";
import { useAppState } from "../state/useAppState.js";
import { RoomChip } from "./RoomChip.js";
import { SourcePicker } from "./SourcePicker.js";
import { QUALITY_PRESETS, FPS_OPTIONS } from "../../../web/src/quality.js";
import { parseRoom } from "../../../web/src/ice.js";
import type { Store } from "../state/store.js";

/** Accepts either a full room URL (any origin -- pasted links may point at
 * a different deployment during testing) or a bare slug. Falls back to the
 * trimmed input verbatim when it's neither a parseable room URL nor empty,
 * letting the server's own slug validation be the single source of truth
 * for what's actually a valid slug. */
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
  mode,
  onSubmitEntry,
  onSubmitSource,
  onCancel,
  submitLabel,
  initialJoinSlug,
}: {
  store: Store;
  mode: "entry" | "pick-source";
  /** Only used in "entry" mode: username (possibly empty), the slug if
   * entering by link, and the room password if one was typed. */
  onSubmitEntry?: (username: string, joinSlug: string | undefined, password: string | undefined) => void;
  /** Only used in "pick-source" mode -- the caller already knows which
   * source was picked via store.selectedSourceId; whether this is the
   * first share or a mid-share switch is the caller's concern
   * (App.tsx checks capture.getActiveStream()), not this component's. */
  onSubmitSource?: () => void;
  onCancel?: () => void;
  submitLabel?: string;
  /** Pre-fills the "join by link" tab, e.g. from a vsbl:// deep link that
   * opened the app -- only meaningful in "entry" mode. */
  initialJoinSlug?: string;
}): JSX.Element {
  const state = useAppState(store);
  const [entryTab, setEntryTab] = useState<"create" | "join">(initialJoinSlug ? "join" : "create");
  const [joinInput, setJoinInput] = useState(initialJoinSlug ?? "");
  const [username, setUsername] = useState(state.username);
  const [password, setPassword] = useState("");
  const [commsApps, setCommsApps] = useState<CommsApp[]>([]);

  useEffect(() => {
    if (initialJoinSlug) {
      setEntryTab("join");
      setJoinInput(initialJoinSlug);
    }
  }, [initialJoinSlug]);

  useEffect(() => {
    if (mode === "pick-source") {
      void window.vsblDesktop.listCommsApps().then(setCommsApps);
    }
  }, [mode]);

  if (mode === "entry") {
    const isJoin = entryTab === "join";
    const canSubmit = !isJoin || joinInput.trim().length > 0;
    const handleSubmit = (): void => {
      if (!canSubmit) return;
      onSubmitEntry?.(username, isJoin ? parseRoomInput(joinInput) : undefined, password || undefined);
    };
    return (
      <div className="setup-view setup-view--entry">
        <aside className="setup-view__panel">
          <div className="setup-view__mode-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={!isJoin} onClick={() => setEntryTab("create")}>
              Criar sala
            </button>
            <button type="button" role="tab" aria-selected={isJoin} onClick={() => setEntryTab("join")}>
              Entrar com um link
            </button>
          </div>

          {isJoin ? (
            <label className="setup-view__field">
              Link ou código da sala
              <input
                type="text"
                value={joinInput}
                onChange={(e) => setJoinInput(e.target.value)}
                placeholder="https://.../room/abcdefghijkl"
              />
            </label>
          ) : (
            <RoomChip roomName={state.roomName} url={null} onCopy={() => {}} />
          )}

          <label className="setup-view__field">
            seu nome (opcional)
            <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="Anônimo" />
          </label>

          <label className="setup-view__field">
            senha {isJoin ? "(se a sala pedir)" : "(opcional)"}
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>

          {state.error && <p className="setup-view__error">{state.error}</p>}

          <div className="setup-view__submit-row">
            <button
              type="button"
              className="setup-view__go-live"
              disabled={!canSubmit}
              onClick={handleSubmit}
            >
              Entrar na sala
            </button>
          </div>
        </aside>
      </div>
    );
  }

  // mode === "pick-source"
  return (
    <div className="setup-view setup-view--pick-source">
      <section className="setup-view__sources">
        <SourcePicker store={store} />
      </section>
      <aside className="setup-view__panel">
        <label className="setup-view__field">
          Excluir o áudio deste app do compartilhamento
          <select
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
            <select value={state.qualityId} onChange={(e) => store.patch({ qualityId: e.target.value })}>
              {QUALITY_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
            </select>
          </label>
          <label className="setup-view__field">
            Taxa de quadros
            <select value={state.fps} onChange={(e) => store.patch({ fps: Number(e.target.value) })}>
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
            <button type="button" className="setup-view__cancel" onClick={onCancel}>
              Cancelar
            </button>
          )}
          <button
            type="button"
            className="setup-view__go-live"
            disabled={!state.selectedSourceId || state.sharingPhase === "starting"}
            onClick={() => onSubmitSource?.()}
          >
            {submitLabel}
          </button>
        </div>
      </aside>
    </div>
  );
}
