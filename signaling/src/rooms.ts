import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";

const MAX_USERNAME_LENGTH = 32;
const FALLBACK_USERNAME = "Anônimo";

export interface PeerInfo {
  id: string;
  isOwner: boolean;
  sharing: boolean;
  username: string;
}

export interface JoinResult extends PeerInfo {
  roomCreated: boolean;
}

export interface JoinRejected {
  error: "password-required" | "password-incorrect";
}

interface RoomRow {
  id: string;
  password_hash: string | null;
  owner_session_id: string | null;
}

interface LivePeer {
  id: string;
  sessionId: string;
  isOwner: boolean;
  username: string;
  sharing: boolean;
  roomCreated: boolean;
}

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Trims and caps at 32 chars; empty/whitespace-only becomes null (spec §4:
 * "servidor grava null" when nothing usable was sent). */
function normalizeUsername(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().slice(0, MAX_USERNAME_LENGTH);
  return trimmed || null;
}

export class RoomRegistry {
  private pool: Pool;
  // Live connection state is NOT persisted -- who's online, and who's
  // currently sharing, has no meaning across a server restart (spec §3.1).
  private live = new Map<string, Map<string, LivePeer>>(); // slug -> peerId -> LivePeer
  private index = new Map<string, string>(); // peerId -> slug

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async join(
    slug: string,
    peerId: string,
    password?: string,
    clientId?: string,
    username?: string,
  ): Promise<JoinResult | JoinRejected> {
    const roomLive = this.live.get(slug);
    const existingPeer = roomLive?.get(peerId);
    if (existingPeer) {
      return {
        id: peerId,
        isOwner: existingPeer.isOwner,
        sharing: existingPeer.sharing,
        username: existingPeer.username,
        roomCreated: existingPeer.roomCreated,
      };
    }

    // No clientId (raw socket.io test clients): a one-shot anonymous
    // session, identical in spirit to today's peerId fallback -- never
    // reused, since socket.id changes on every reconnect.
    const tokenHash = sha256(clientId ?? `anon:${peerId}:${randomUUID()}`);
    const normalizedUsername = normalizeUsername(username);
    const { id: sessionId, displayName } = await this.upsertSession(tokenHash, normalizedUsername);
    const resolvedUsername = displayName ?? FALLBACK_USERNAME;

    let room = await this.getRoom(slug);
    let justCreated = false;
    if (!room) {
      room = await this.createRoom(slug, password ? sha256(password) : null, sessionId);
      justCreated = true;
    } else if (room.password_hash !== null) {
      if (password === undefined) return { error: "password-required" };
      if (sha256(password) !== room.password_hash) return { error: "password-incorrect" };
    }

    const isOwner = room.owner_session_id === sessionId;

    const live = this.live.get(slug) ?? new Map<string, LivePeer>();
    this.live.set(slug, live);
    live.set(peerId, { id: peerId, sessionId, isOwner, username: resolvedUsername, sharing: false, roomCreated: justCreated });
    this.index.set(peerId, slug);
    // A join means the room isn't empty anymore -- clear any pending TTL.
    await this.pool.query("UPDATE rooms SET empty_since = NULL WHERE id = $1", [room.id]);

    return { id: peerId, isOwner, sharing: false, username: resolvedUsername, roomCreated: justCreated };
  }

  async leave(peerId: string): Promise<{ slug: string; peer: PeerInfo } | null> {
    const slug = this.index.get(peerId);
    this.index.delete(peerId);
    if (!slug) return null;
    const roomLive = this.live.get(slug);
    const peer = roomLive?.get(peerId);
    if (!roomLive || !peer) return null;
    roomLive.delete(peerId);
    if (roomLive.size === 0) {
      this.live.delete(slug);
      // Empty now -- start (or restart) the 5-minute grace period instead
      // of deleting immediately (spec 2 §4.2); src/reaper.ts does the
      // actual deletion once the TTL has elapsed.
      await this.pool.query("UPDATE rooms SET empty_since = now() WHERE slug = $1", [slug]);
    }
    return { slug, peer: { id: peer.id, isOwner: peer.isOwner, sharing: peer.sharing, username: peer.username } };
  }

  async peers(slug: string): Promise<PeerInfo[]> {
    const roomLive = this.live.get(slug);
    return roomLive
      ? [...roomLive.values()].map((p) => ({ id: p.id, isOwner: p.isOwner, sharing: p.sharing, username: p.username }))
      : [];
  }

  async roomOf(peerId: string): Promise<string | undefined> {
    return this.index.get(peerId);
  }

  async sameRoom(a: string, b: string): Promise<boolean> {
    const ra = this.index.get(a);
    return ra !== undefined && ra === this.index.get(b);
  }

  /** No permission check anywhere -- any connected peer can toggle its own
   * sharing state at any time (spec §2/§3). A no-op on an unknown peer id
   * (e.g. a stale/raced socket) rather than an error. */
  async startSharing(peerId: string): Promise<void> {
    const slug = this.index.get(peerId);
    if (!slug) return;
    const peer = this.live.get(slug)?.get(peerId);
    if (peer) peer.sharing = true;
  }

  async stopSharing(peerId: string): Promise<void> {
    const slug = this.index.get(peerId);
    if (!slug) return;
    const peer = this.live.get(slug)?.get(peerId);
    if (peer) peer.sharing = false;
  }

  /** Upserts the session by token hash, only overwriting display_name when a
   * non-null value is given -- a join that doesn't carry a username (an
   * anonymous test client, or simply a caller with nothing new to say) must
   * never erase a previously saved one (spec §5: "sempre editável... nunca
   * perde o que já tinha se você não mandar nada"). */
  private async upsertSession(
    tokenHash: string,
    username: string | null,
  ): Promise<{ id: string; displayName: string | null }> {
    const { rows } = await this.pool.query<{ id: string; display_name: string | null }>(
      `INSERT INTO sessions (token_hash, display_name) VALUES ($1, $2)
       ON CONFLICT (token_hash) DO UPDATE SET last_seen_at = now(), display_name = COALESCE($2, sessions.display_name)
       RETURNING id, display_name`,
      [tokenHash, username],
    );
    return { id: rows[0].id, displayName: rows[0].display_name };
  }

  private async getRoom(slug: string): Promise<RoomRow | null> {
    const { rows } = await this.pool.query<RoomRow>(
      "SELECT id, password_hash, owner_session_id FROM rooms WHERE slug = $1",
      [slug],
    );
    return rows[0] ?? null;
  }

  // ON CONFLICT DO UPDATE (a no-op update, not DO NOTHING) instead of a
  // plain INSERT: two sockets could race to create the same brand-new slug,
  // and DO NOTHING alone would return zero rows from RETURNING. The no-op
  // update guarantees RETURNING always yields a row -- and since it only
  // touches `slug` (already equal on conflict), it returns whichever row
  // actually won the race, including that winner's owner_session_id and
  // password_hash untouched (a room's owner and password are fixed for its
  // lifetime, exactly like before this spec).
  private async createRoom(slug: string, passwordHash: string | null, ownerSessionId: string): Promise<RoomRow> {
    const { rows } = await this.pool.query<RoomRow>(
      `INSERT INTO rooms (slug, password_hash, owner_session_id) VALUES ($1, $2, $3)
       ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug
       RETURNING id, password_hash, owner_session_id`,
      [slug, passwordHash, ownerSessionId],
    );
    return rows[0];
  }
}
