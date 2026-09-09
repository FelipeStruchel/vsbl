export interface LandingCallbacks {
  onCreate: () => void;
  onJoin: (slug: string) => void;
}

export function renderLanding(root: HTMLElement, cb: LandingCallbacks): void {
  root.innerHTML = `
    <section class="landing">
      <h1>vsbl</h1>
      <p>Compartilhamento de tela P2P de baixa latência.</p>
      <button id="create">Criar sala</button>
      <form id="join-form">
        <input id="join-slug" placeholder="código da sala" autocomplete="off" />
        <button type="submit">Entrar</button>
      </form>
    </section>`;
  root.querySelector<HTMLButtonElement>("#create")!.onclick = () => cb.onCreate();
  root.querySelector<HTMLFormElement>("#join-form")!.onsubmit = (e) => {
    e.preventDefault();
    const slug = root.querySelector<HTMLInputElement>("#join-slug")!.value.trim().toLowerCase();
    if (slug) cb.onJoin(slug);
  };
}

export interface RoomCallbacks {
  onEnter: () => void;
}

export function renderRoomShell(root: HTMLElement, slug: string, cb: RoomCallbacks): void {
  root.innerHTML = `
    <section class="room">
      <header>
        <span>sala <code>${slug}</code></span>
        <span id="status">desconectado</span>
      </header>
      <div id="gate">
        <button id="enter">Entrar na sala</button>
        <p>O áudio começa após esse clique (política de autoplay do navegador).</p>
      </div>
      <div id="tiles" class="tiles" hidden></div>
    </section>`;
  root.querySelector<HTMLButtonElement>("#enter")!.onclick = () => cb.onEnter();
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
  showReconnect: (onClick: () => void) => void;
  clearReconnect: () => void;
  /** Design §7.4 — show/hide the "clique para ativar o áudio" overlay. */
  setNeedsGesture: (needed: boolean) => void;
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
      <button class="gesture" hidden>clique para ativar o áudio</button>
      <div class="controls">
        <input type="range" min="0" max="1" step="0.05" value="1" class="vol" />
        <button class="fs" title="tela cheia">⛶</button>
        <button class="rc" hidden>reconectar</button>
      </div>`;
    container.appendChild(el);
    const v = el.querySelector("video")!;
    el.querySelector<HTMLInputElement>(".vol")!.oninput = (e) => {
      v.volume = Number((e.target as HTMLInputElement).value);
    };
    el.querySelector<HTMLButtonElement>(".fs")!.onclick = () => {
      void v.requestFullscreen?.();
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
  const rc = el.querySelector<HTMLButtonElement>(".rc")!;
  const gesture = el.querySelector<HTMLButtonElement>(".gesture")!;
  return {
    root: el,
    video,
    showReconnect: (onClick) => {
      rc.hidden = false;
      rc.onclick = () => { rc.hidden = true; onClick(); };
    },
    clearReconnect: () => { rc.hidden = true; },
    setNeedsGesture: (needed) => { gesture.hidden = !needed; },
    remove: () => el!.remove(),
  };
}
