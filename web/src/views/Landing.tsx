// web/src/views/Landing.tsx
import { useState, type JSX } from "react";
import { useIsMobile } from "../app/useIsMobile.js";

export interface LandingProps {
  onCreate: (password?: string) => void;
  onJoin: (slug: string) => void;
}

export function Landing({ onCreate, onJoin }: LandingProps): JSX.Element {
  const isMobile = useIsMobile();
  const [createPassword, setCreatePassword] = useState("");
  const [joinSlug, setJoinSlug] = useState("");

  return (
    <section className="landing">
      <div className="landing__stripe" aria-hidden="true">
        <span style={{ background: "var(--room-manga)" }} />
        <span style={{ background: "var(--room-framboesa)" }} />
        <span style={{ background: "var(--room-menta)" }} />
        <span style={{ background: "var(--room-ceu)" }} />
        <span style={{ background: "var(--room-uva)" }} />
      </div>
      <h1>vsbl</h1>
      <p className="landing__tag">Compartilhamento de tela P2P de baixa latência.</p>

      {!isMobile && (
        <>
          <label htmlFor="create-password">
            senha (opcional)
            <input
              id="create-password"
              type="password"
              autoComplete="off"
              value={createPassword}
              onChange={(e) => setCreatePassword(e.target.value)}
            />
          </label>
          <button type="button" className="landing__primary" onClick={() => onCreate(createPassword || undefined)}>
            Criar sala
          </button>
          <div className="landing__divider">ou</div>
        </>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          const slug = joinSlug.trim().toLowerCase();
          if (slug) onJoin(slug);
        }}
      >
        <label htmlFor="join-slug">
          código da sala
          <input
            id="join-slug"
            autoComplete="off"
            value={joinSlug}
            onChange={(e) => setJoinSlug(e.target.value)}
          />
        </label>
        <button type="submit" className="landing__secondary">Entrar</button>
      </form>

      <p className="landing__download">
        Prefere um app? <a href="/download/vsbl-setup.exe">Baixar pra Windows</a>
      </p>
    </section>
  );
}
