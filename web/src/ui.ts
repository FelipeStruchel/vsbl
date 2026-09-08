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
