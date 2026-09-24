// web/src/views/RoomGate.tsx
import { useEffect, useState, type JSX } from "react";

export interface RoomGateProps {
  roomName: string;
  slug: string;
  username: string;
  gateStep: "username" | "password";
  joining: boolean;
  passwordError: string | null;
  onSubmitUsername: (username: string) => void;
  onSubmitPassword: (password: string) => void;
}

export function RoomGate({
  roomName, slug, username, gateStep, joining, passwordError, onSubmitUsername, onSubmitPassword,
}: RoomGateProps): JSX.Element {
  const [usernameInput, setUsernameInput] = useState(username);
  const [passwordInput, setPasswordInput] = useState("");

  // Best-effort: if vsbl is installed and registered as the vsbl:// handler,
  // this either silently opens it or prompts the OS/browser to confirm --
  // never a hard failure either way (design §6, unchanged from spec 3).
  // The visible button below is the reliable fallback.
  useEffect(() => {
    try {
      window.location.href = `vsbl://room/${slug}`;
    } catch {
      // Some browsers (and jsdom, in tests) reject an unknown scheme
      // outright instead of silently no-op-ing -- the button is the
      // reliable path either way.
    }
  }, [slug]);

  return (
    <section className="room-gate">
      <p className="room-gate__room">sala <code>{roomName}</code></p>

      {gateStep === "username" ? (
        <form onSubmit={(e) => { e.preventDefault(); onSubmitUsername(usernameInput); }}>
          <label htmlFor="username-input">
            seu nome (opcional)
            <input
              id="username-input"
              placeholder="Anônimo"
              autoComplete="off"
              value={usernameInput}
              onChange={(e) => setUsernameInput(e.target.value)}
            />
          </label>
          <button type="submit" disabled={joining}>Entrar na sala</button>
          <p className="room-gate__hint">O áudio começa após esse clique (política de autoplay do navegador).</p>
        </form>
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); if (passwordInput) onSubmitPassword(passwordInput); }}>
          <p>Esta sala requer uma senha.</p>
          {passwordError && <p className="room-gate__error">{passwordError}</p>}
          <input
            type="password"
            placeholder="senha"
            autoComplete="off"
            autoFocus
            value={passwordInput}
            onChange={(e) => setPasswordInput(e.target.value)}
          />
          <button type="submit" disabled={joining}>Entrar</button>
        </form>
      )}

      <button
        type="button"
        className="room-gate__open-app"
        onClick={() => { window.location.href = `vsbl://room/${slug}`; }}
      >
        Abrir no app
      </button>
    </section>
  );
}
