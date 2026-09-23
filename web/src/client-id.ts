const KEY = "vsbl-client-id";

/** Stable per browser profile, unlike a fresh crypto.randomUUID() per page
 * load -- lets the signaling server recognize a returning host/viewer across
 * reloads and reconnects (see signaling/src/rooms.ts's session table). */
export function resolveClientId(): string {
  let id = localStorage.getItem(KEY);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(KEY, id);
  }
  return id;
}
