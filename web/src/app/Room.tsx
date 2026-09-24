// web/src/app/Room.tsx
import { useEffect, useState, type JSX } from "react";
import { useAppState } from "../state/useAppState.js";
import { useIsMobile } from "./useIsMobile.js";
import { roomIdentity } from "../brand/room-identity.js";
import { getSavedUsername, saveUsername } from "../username.js";
import { RoomGate } from "../views/RoomGate.js";
import { ShareSetupGate } from "../views/ShareSetupGate.js";
import { LiveRoom } from "../views/LiveRoom.js";
import type { Store } from "../state/store.js";
import type { SessionApi } from "../services/session.js";

function applyAccentColor(color: ReturnType<typeof roomIdentity>["color"]): void {
  document.documentElement.style.setProperty("--accent", `var(--room-${color})`);
}

export interface RoomProps {
  store: Store;
  session: SessionApi;
  slug: string;
}

export function Room({ store, session, slug }: RoomProps): JSX.Element {
  const state = useAppState(store);
  const isMobile = useIsMobile();
  const identity = roomIdentity(slug);
  const [password] = useState(() => new URLSearchParams(location.hash.replace(/^#/, "")).get("pwd") ?? undefined);

  useEffect(() => { applyAccentColor(identity.color); }, [identity.color]);

  useEffect(() => {
    store.patch({ username: getSavedUsername() });
    // Runs once per mount, deliberately -- reading a saved default is not
    // the same as resetting it on every store change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onBeforeUnload = () => session.disconnect();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [session]);

  if (!state.entered) {
    return (
      <RoomGate
        roomName={identity.name}
        slug={slug}
        username={state.username}
        gateStep={state.gateStep}
        joining={state.joining}
        passwordError={state.passwordError}
        onSubmitUsername={(username) => {
          const trimmed = username.trim();
          saveUsername(trimmed);
          store.patch({ username: trimmed, joining: true });
          session.joinRoom(slug, password, trimmed || undefined);
        }}
        onSubmitPassword={(pw) => session.retryWithPassword(pw)}
      />
    );
  }

  // Mobile never reaches this gate, even for a fresh room owner (Global
  // Constraints: mobile is viewer-only, permanently). This matters because
  // typing an unused slug into Landing's "Entrar" field on mobile still
  // creates that room server-side and makes the typer its owner --
  // session.ts's room-joined handler doesn't know the viewport, so it sets
  // shareSetupOpen: true regardless. Checking isMobile here, not in
  // session.ts, keeps that service framework/viewport-agnostic and puts
  // the one-and-only mobile carve-out where the rest of them already live
  // (Landing, ControlsBar).
  if (state.shareSetupOpen && !isMobile) {
    return (
      <ShareSetupGate
        onStart={(quality, fps) => void session.startSharing(quality, fps)}
        onCancel={state.shareSetupCancelable ? () => store.patch({ shareSetupOpen: false }) : undefined}
      />
    );
  }

  return (
    <LiveRoom
      store={store}
      session={session}
      roomName={identity.name}
      onOpenShareSetup={() => store.patch({ shareSetupOpen: true, shareSetupCancelable: true })}
    />
  );
}
