import type { IceServer } from "./protocol.js";

const SLUG_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";

/** Room slug: 12 chars from an unambiguous alphabet. */
export function genSlug(rand: () => number = Math.random): string {
  let s = "";
  for (let i = 0; i < 12; i++) {
    s += SLUG_ALPHABET[Math.floor(rand() * SLUG_ALPHABET.length)];
  }
  return s;
}

/** Slug from a room URL path, or null when it is not a room path. */
export function parseRoom(pathname: string): string | null {
  const m = pathname.match(/^\/room\/([a-z0-9-]{6,64})\/?$/);
  return m ? m[1] : null;
}

/** Wrap server-provided ICE servers into an RTCConfiguration. */
export function buildRTCConfiguration(iceServers: IceServer[]): RTCConfiguration {
  return { iceServers: iceServers as RTCIceServer[] };
}
