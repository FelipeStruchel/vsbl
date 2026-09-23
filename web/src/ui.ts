import {
  QUALITY_PRESETS, DEFAULT_QUALITY_ID, FPS_OPTIONS, DEFAULT_FPS, findQualityPreset,
  type QualityPreset,
} from "./quality.js";
import { getSavedUsername } from "./username.js";

export interface LandingCallbacks {
  onCreate: (password?: string) => void;
  onJoin: (slug: string) => void;
}

export function renderLanding(root: HTMLElement, cb: LandingCallbacks): void {
  root.innerHTML = `
    <section class="landing">
      <h1>vsbl</h1>
      <p>Compartilhamento de tela P2P de baixa latência.</p>
      <div class="create-row">
        <input id="create-password" type="password" placeholder="senha (opcional)" autocomplete="off" />
        <button id="create">Criar sala</button>
      </div>
      <form id="join-form">
        <input id="join-slug" placeholder="código da sala" autocomplete="off" />
        <button type="submit">Entrar</button>
      </form>
      <p class="download-row">
        <a href="/download/vsbl-setup.exe">Baixar app para Windows</a>
      </p>
    </section>`;
  root.querySelector<HTMLButtonElement>("#create")!.onclick = () => {
    const password = root.querySelector<HTMLInputElement>("#create-password")!.value;
    cb.onCreate(password || undefined);
  };
  root.querySelector<HTMLFormElement>("#join-form")!.onsubmit = (e) => {
    e.preventDefault();
    const slug = root.querySelector<HTMLInputElement>("#join-slug")!.value.trim().toLowerCase();
    if (slug) cb.onJoin(slug);
  };
}

export interface RoomCallbacks {
  onEnter: (username: string) => void;
}

export function renderRoomShell(root: HTMLElement, slug: string, cb: RoomCallbacks): void {
  root.innerHTML = `
    <section class="room">
      <header>
        <span>sala <code>${slug}</code></span>
        <span id="viewer-count" hidden></span>
        <button id="switch-source-btn" hidden>Trocar fonte</button>
        <span id="status">desconectado</span>
      </header>
      <div id="gate">
        <label>seu nome (opcional) <input id="username-input" placeholder="Anônimo" value="${getSavedUsername()}" autocomplete="off" /></label>
        <button id="enter">Entrar na sala</button>
        <p>O áudio começa após esse clique (política de autoplay do navegador).</p>
      </div>
      <div id="tiles" class="tiles" hidden></div>
      <div id="empty-state" hidden>
        <p class="empty-message"></p>
        <button class="empty-retry" hidden>Tentar novamente</button>
      </div>
    </section>`;
  root.querySelector<HTMLButtonElement>("#enter")!.onclick = () => {
    cb.onEnter(root.querySelector<HTMLInputElement>("#username-input")!.value);
  };

  // Best-effort: if vsbl is installed and registered as the vsbl:// handler,
  // this either silently opens it or prompts the OS/browser to confirm --
  // never a hard failure either way, so it's safe to always attempt.
  // A visible button is the reliable fallback (automatic redirects behave
  // inconsistently across browsers), not a last resort.
  const deepLink = `vsbl://room/${slug}`;
  window.location.href = deepLink;
  const openInAppBtn = document.createElement("button");
  openInAppBtn.id = "open-in-app-btn";
  openInAppBtn.textContent = "Abrir no app";
  openInAppBtn.onclick = () => { window.location.href = deepLink; };
  root.querySelector("header")!.appendChild(openInAppBtn);
}

/** Shown to host and viewers alike -- "how many people are watching right
 * now", counting every peer with isHost:false in the room (including the
 * caller themself, if they're a viewer). */
export function setViewerCount(root: HTMLElement, count: number): void {
  const el = root.querySelector<HTMLElement>("#viewer-count");
  if (!el) return;
  el.hidden = false;
  el.textContent = count === 1 ? "1 espectador" : `${count} espectadores`;
}

/** Viewer-only idle state, shown whenever there's no live incoming stream --
 * covers "never started", "host stopped sharing", and "host left the room".
 * Pass null to hide it once a track attaches. `onRetry`, when given, shows a
 * manual "tentar novamente" button (there's a host to renegotiate with). */
export function setEmptyState(root: HTMLElement, message: string | null, onRetry?: () => void): void {
  const el = root.querySelector<HTMLElement>("#empty-state");
  if (!el) return;
  if (!message) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.querySelector<HTMLElement>(".empty-message")!.textContent = message;
  const retryBtn = el.querySelector<HTMLButtonElement>(".empty-retry")!;
  retryBtn.hidden = !onRetry;
  if (onRetry) retryBtn.onclick = onRetry;
}

/** Host-only: lets them re-open the source picker without dropping viewers
 * (PeerHub.replaceVideoTrack does the actual swap without renegotiating). */
export function setSwitchSourceVisible(root: HTMLElement, visible: boolean, onClick?: () => void): void {
  const btn = root.querySelector<HTMLButtonElement>("#switch-source-btn");
  if (!btn) return;
  btn.hidden = !visible;
  if (onClick) btn.onclick = onClick;
}

/** Swaps #gate's content to a password field, e.g. after the server rejects
 * a join with "password-required"/"password-incorrect". The gate stays
 * visible (not entered yet) until the retry succeeds. */
export interface PasswordPromptCallbacks {
  onSubmit: (password: string) => void;
}

export function renderPasswordPrompt(
  root: HTMLElement,
  cb: PasswordPromptCallbacks,
  errorMessage?: string,
): void {
  const gate = root.querySelector<HTMLElement>("#gate")!;
  gate.hidden = false;
  gate.innerHTML = `
    <p>Esta sala requer uma senha.</p>
    <p class="error" hidden></p>
    <form id="password-form">
      <input id="room-password" type="password" placeholder="senha" autocomplete="off" autofocus />
      <button type="submit">Entrar</button>
    </form>`;
  const errorEl = gate.querySelector<HTMLElement>(".error")!;
  if (errorMessage) {
    errorEl.textContent = errorMessage;
    errorEl.hidden = false;
  }
  gate.querySelector<HTMLFormElement>("#password-form")!.onsubmit = (e) => {
    e.preventDefault();
    const password = gate.querySelector<HTMLInputElement>("#room-password")!.value;
    if (password) cb.onSubmit(password);
  };
}

/** Swaps #gate's content to the host-only quality/fps picker, shown once
 * `room-joined` confirms this peer is the host and before the first
 * getDisplayMedia prompt. The gate stays visible until "Iniciar
 * compartilhamento" is clicked. */
export interface HostSetupCallbacks {
  onStart: (quality: QualityPreset, fps: number) => void;
}

export function renderHostSetup(root: HTMLElement, cb: HostSetupCallbacks): void {
  const gate = root.querySelector<HTMLElement>("#gate")!;
  gate.hidden = false;
  const qualityOptions = QUALITY_PRESETS.map(
    (q) => `<option value="${q.id}"${q.id === DEFAULT_QUALITY_ID ? " selected" : ""}>${q.label}</option>`,
  ).join("");
  const fpsOptions = FPS_OPTIONS.map(
    (f) => `<option value="${f}"${f === DEFAULT_FPS ? " selected" : ""}>${f} fps</option>`,
  ).join("");
  gate.innerHTML = `
    <p>Configurar compartilhamento</p>
    <div class="host-setup-row">
      <label>Qualidade <select id="quality-select">${qualityOptions}</select></label>
      <label>Taxa de quadros <select id="fps-select">${fpsOptions}</select></label>
    </div>
    <p class="warning" hidden></p>
    <button id="start-share">Iniciar compartilhamento</button>`;

  const qualitySelect = gate.querySelector<HTMLSelectElement>("#quality-select")!;
  const fpsSelect = gate.querySelector<HTMLSelectElement>("#fps-select")!;
  const warningEl = gate.querySelector<HTMLElement>(".warning")!;
  const updateWarning = () => {
    const preset = findQualityPreset(qualitySelect.value);
    warningEl.hidden = !preset.warning;
    warningEl.textContent = preset.warning ?? "";
  };
  qualitySelect.onchange = updateWarning;
  updateWarning();

  gate.querySelector<HTMLButtonElement>("#start-share")!.onclick = () => {
    cb.onStart(findQualityPreset(qualitySelect.value), Number(fpsSelect.value));
  };
}

export function markEntered(root: HTMLElement): void {
  root.querySelector<HTMLElement>("#gate")!.hidden = true;
  root.querySelector<HTMLElement>("#tiles")!.hidden = false;
}

export function setStatus(root: HTMLElement, text: string): void {
  const el = root.querySelector<HTMLElement>("#status");
  if (el) el.textContent = text;
}

export interface Tile {
  root: HTMLElement;
  video: HTMLVideoElement;
  /** Design §7.4 — show/hide the "clique para ativar o áudio" overlay. */
  setNeedsGesture: (needed: boolean) => void;
  /** Live connection stats — ping (RTT) and decoded video fps. */
  setMetrics: (rttMs: number | null, fps: number | null) => void;
  setUsername: (name: string) => void;
  remove: () => void;
}

export function ensureTile(container: HTMLElement, peerId: string): Tile {
  let el = container.querySelector<HTMLElement>(`[data-peer="${peerId}"]`);
  if (!el) {
    el = document.createElement("div");
    el.className = "tile";
    el.dataset.peer = peerId;
    el.innerHTML = `
      <video autoplay playsinline></video>
      <span class="tile-username"></span>
      <div class="tile-status">
        <span class="live-dot" aria-hidden="true"></span>
        <span class="live-label">ao vivo</span>
        <span class="metrics">-- ms · -- fps</span>
      </div>
      <button class="gesture" hidden>clique para ativar o áudio</button>
      <div class="controls">
        <button class="mute" title="mudo">🔊</button>
        <input type="range" min="0" max="1" step="0.05" value="1" class="vol" />
        <button class="fs" title="tela cheia">⛶</button>
      </div>`;
    container.appendChild(el);
    const v = el.querySelector("video")!;
    const muteBtn = el.querySelector<HTMLButtonElement>(".mute")!;
    const setMuteIcon = () => { muteBtn.textContent = v.muted ? "🔇" : "🔊"; };
    muteBtn.onclick = () => {
      v.muted = !v.muted;
      setMuteIcon();
    };
    el.querySelector<HTMLInputElement>(".vol")!.oninput = (e) => {
      v.volume = Number((e.target as HTMLInputElement).value);
      // Dragging volume back up from 0 should also un-mute, matching how
      // native player volume sliders behave.
      if (v.volume > 0 && v.muted) {
        v.muted = false;
        setMuteIcon();
      }
    };
    el.querySelector<HTMLButtonElement>(".fs")!.onclick = () => {
      // Fullscreening the tile container, not the <video> itself: a
      // fullscreened <video> element gets the browser's own native media
      // controls overlaid on top (play/pause, a scrubber, an elapsed timer
      // counting from whenever this viewer's element started playing) --
      // none of which make sense for a live feed with nothing to seek. The
      // wrapper stays a plain element in fullscreen, so only this custom
      // control bar shows.
      void el!.requestFullscreen?.();
    };
    const g = el.querySelector<HTMLButtonElement>(".gesture")!;
    g.onclick = () => {
      v.play()
        .then(() => {
          delete v.dataset.needsGesture;
          g.hidden = true;
        })
        .catch(() => {
          // Ainda bloqueado — mantém o overlay para uma nova tentativa.
        });
    };
  }
  const video = el.querySelector("video")!;
  const gesture = el.querySelector<HTMLButtonElement>(".gesture")!;
  const metrics = el.querySelector<HTMLElement>(".metrics")!;
  const usernameEl = el.querySelector<HTMLElement>(".tile-username")!;
  return {
    root: el,
    video,
    setNeedsGesture: (needed) => { gesture.hidden = !needed; },
    setMetrics: (rttMs, fps) => {
      const rttText = rttMs === null ? "--" : `${rttMs}ms`;
      const fpsText = fps === null ? "--" : `${fps}fps`;
      metrics.textContent = `${rttText} · ${fpsText}`;
    },
    setUsername: (name) => { usernameEl.textContent = name; },
    remove: () => el!.remove(),
  };
}
