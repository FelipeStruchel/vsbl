import { genSlug, parseRoom } from "./ice.js";
import { renderLanding, renderRoomShell, markEntered, setStatus } from "./ui.js";

const app = document.getElementById("app")!;

function go(path: string): void {
  history.pushState(null, "", path);
  route();
}

function enterRoom(slug: string): void {
  // Task 6 replaces this body with the full signaling + WebRTC flow.
  markEntered(app);
  setStatus(app, `entrou em ${slug} (WebRTC ainda não conectado)`);
}

function route(): void {
  const slug = parseRoom(location.pathname);
  if (!slug) {
    renderLanding(app, {
      onCreate: () => go(`/room/${genSlug()}`),
      onJoin: (s) => go(`/room/${s}`),
    });
    return;
  }
  renderRoomShell(app, slug, { onEnter: () => enterRoom(slug) });
}

window.addEventListener("popstate", route);
route();
