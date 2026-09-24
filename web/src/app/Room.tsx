// web/src/app/Room.tsx
import { useEffect, useState, type JSX } from "react";
import { useAppState } from "../state/useAppState.js";
import { useIsMobile } from "./useIsMobile.js";
import { roomIdentity } from "../brand/room-identity.js";
import { getSavedUsername, saveUsername } from "../username.js";
import { RoomGate } from "../views/RoomGate.js";
import { ShareSetupGate } from "../views/ShareSetupGate.js";
import { LiveRoom } from "../views/LiveRoom.js";
import { DEFAULT_STATE, type Store } from "../state/store.js";
import type { SessionApi } from "../services/session.js";

function applyAccentColor(color: ReturnType<typeof roomIdentity>["color"]): void {
  document.documentElement.style.setProperty("--accent", `var(--room-${color})`);
}

/** Resets the room-scoped slice of the shared store to `DEFAULT_STATE` --
 * i.e. every field describing "the room the user is currently in" *except*
 * `username` (a saved device preference, restored separately from
 * getSavedUsername()) and `audioMuted` (a user preference, not room state).
 * Values are pulled from DEFAULT_STATE (not hand-written) so this stays in
 * sync if AppState's shape ever changes. Called on every Room mount and
 * unmount so the single `Store` instance shared across every Room mount
 * (main.tsx) never leaks one room's state into another -- see final review
 * Critical #1. */
function resetRoomState(store: Store): void {
  const {
    entered, joining, gateStep, passwordError, shareSetupOpen,
    shareSetupCancelable, status, isOwner, selfSharing, selfStream, error,
  } = DEFAULT_STATE;
  store.patch({
    entered, joining, gateStep, passwordError, shareSetupOpen,
    shareSetupCancelable, status, isOwner, selfSharing, selfStream, error,
  });
  store.clearPeers();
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

  // Runs on every mount (a fresh room -- App.tsx unmounts/remounts Room on
  // every reachable slug change, always via Landing in between, so this is
  // equivalent to keying on slug) and again on unmount (leaving this room):
  // clears the room-scoped slice of the shared store so neither a stale
  // `entered: true` skips RoomGate for the next room, nor a lingering
  // re-render before unmount completes reads room A's leftover data.
  useEffect(() => {
    resetRoomState(store);
    return () => {
      session.disconnect();
      resetRoomState(store);
    };
  }, [slug, store, session]);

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

  let body: JSX.Element;
  if (!state.entered) {
    body = (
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
  } else if (
    // Mobile never reaches this gate, even for a fresh room owner (Global
    // Constraints: mobile is viewer-only, permanently). This matters
    // because typing an unused slug into Landing's "Entrar" field on mobile
    // still creates that room server-side and makes the typer its owner --
    // session.ts's room-joined handler doesn't know the viewport, so it
    // sets shareSetupOpen: true regardless. Checking isMobile here, not in
    // session.ts, keeps that service framework/viewport-agnostic and puts
    // the one-and-only mobile carve-out where the rest of them already live
    // (Landing, ControlsBar).
    state.shareSetupOpen && !isMobile
  ) {
    body = (
      <ShareSetupGate
        onStart={(quality, fps) => void session.startSharing(quality, fps)}
        onCancel={state.shareSetupCancelable ? () => store.patch({ shareSetupOpen: false }) : undefined}
      />
    );
  } else {
    body = (
      <LiveRoom
        store={store}
        session={session}
        roomName={identity.name}
        onOpenShareSetup={() => store.patch({ shareSetupOpen: true, shareSetupCancelable: true })}
      />
    );
  }

  return (
    <>
      {/* Reachable regardless of which of RoomGate/ShareSetupGate/LiveRoom
        * is showing (final review Important #2) -- e.g. "sala cheia" fires
        * while RoomGate is up, "captura de tela negada" fires while
        * ShareSetupGate is up. session.ts clears state.error back to null
        * on the retry paths (joinRoom/retryWithPassword/startSharing) so
        * this banner doesn't outlive a successful retry. */}
      {state.error && (
        <p className="room-error" role="alert">{state.error}</p>
      )}
      {body}
    </>
  );
}
