import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";

export interface PeerInfo {
  id: string;
  isHost: boolean;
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
}

interface LivePeer {
  id: string;
  sessionId: string;
  isHost: boolean;
  roomCreated: boolean;
}

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export class RoomRegistry {
  private pool: Pool;
  // Live connection state is NOT persisted (spec §4.2: "isso continua em
  // memória, igual hoje, só a parte de identidade/papel migra pro banco")
  // -- who's online *right now* has no meaning across a server restart.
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
    asPresenter?: boolean,
  ): Promise<JoinResult | JoinRejected> {
    const roomLive = this.live.get(slug);
    const existingPeer = roomLive?.get(peerId);
    if (existingPeer) return { id: peerId, isHost: existingPeer.isHost, roomCreated: existingPeer.roomCreated };

    // No clientId (raw socket.io test clients): a one-shot anonymous
    // session, identical in spirit to today's peerId fallback -- never
    // reused, since socket.id changes on every reconnect.
    const tokenHash = sha256(clientId ?? `anon:${peerId}:${randomUUID()}`);
    const sessionId = await this.upsertSession(tokenHash);

    let room = await this.getRoom(slug);
    let justCreated = false;
    if (!room) {
      room = await this.createRoom(slug, password ? sha256(password) : null);
      justCreated = true;
    } else if (room.password_hash !== null) {
      if (password === undefined) return { error: "password-required" };
      if (sha256(password) !== room.password_hash) return { error: "password-incorrect" };
    }

    // A brand-new room always presents its creator (spec §4.2, "sala nova
    // insere a primeira sessão como apresentador"), regardless of
    // asPresenter. An existing room only grants an extra presenter when the
    // caller explicitly asks (spec §6.5).
    let isHost = await this.isPresenter(room.id, sessionId);
    if (!isHost && (justCreated || asPresenter)) {
      await this.grantPresenter(room.id, sessionId);
      isHost = true;
    }

    const live = this.live.get(slug) ?? new Map<string, LivePeer>();
    this.live.set(slug, live);
    live.set(peerId, { id: peerId, sessionId, isHost, roomCreated: justCreated });
    this.index.set(peerId, slug);
    // A join means the room isn't empty anymore -- clear any pending TTL.
    await this.pool.query("UPDATE rooms SET empty_since = NULL WHERE id = $1", [room.id]);

    return { id: peerId, isHost, roomCreated: justCreated };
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
      // of deleting immediately (spec §4.2); src/reaper.ts (Task 2) does
      // the actual deletion once the TTL has elapsed.
      await this.pool.query("UPDATE rooms SET empty_since = now() WHERE slug = $1", [slug]);
    }
    return { slug, peer: { id: peer.id, isHost: peer.isHost } };
  }

  async peers(slug: string): Promise<PeerInfo[]> {
    const roomLive = this.live.get(slug);
    return roomLive ? [...roomLive.values()].map((p) => ({ id: p.id, isHost: p.isHost })) : [];
  }

  async roomOf(peerId: string): Promise<string | undefined> {
    return this.index.get(peerId);
  }

  async sameRoom(a: string, b: string): Promise<boolean> {
    const ra = this.index.get(a);
    return ra !== undefined && ra === this.index.get(b);
  }

  private async upsertSession(tokenHash: string): Promise<string> {
    const { rows } = await this.pool.query<{ id: string }>(
      `INSERT INTO sessions (token_hash) VALUES ($1)
       ON CONFLICT (token_hash) DO UPDATE SET last_seen_at = now()
       RETURNING id`,
      [tokenHash],
    );
    return rows[0].id;
  }

  private async getRoom(slug: string): Promise<RoomRow | null> {
    const { rows } = await this.pool.query<RoomRow>("SELECT id, password_hash FROM rooms WHERE slug = $1", [slug]);
    return rows[0] ?? null;
  }

  // ON CONFLICT DO UPDATE (a no-op update, not DO NOTHING) instead of a
  // plain INSERT: two sockets could race to create the same brand-new slug,
  // and DO NOTHING alone would return zero rows from RETURNING. The no-op
  // update guarantees RETURNING always yields a row, and keeps whichever
  // password_hash won the race -- correct, since a room's password is fixed
  // for its lifetime (spec §4.1 comment on `password`).
  private async createRoom(slug: string, passwordHash: string | null): Promise<RoomRow> {
    const { rows } = await this.pool.query<RoomRow>(
      `INSERT INTO rooms (slug, password_hash) VALUES ($1, $2)
       ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug
       RETURNING id, password_hash`,
      [slug, passwordHash],
    );
    return rows[0];
  }

  private async isPresenter(roomId: string, sessionId: string): Promise<boolean> {
    const { rows } = await this.pool.query("SELECT 1 FROM room_presenters WHERE room_id = $1 AND session_id = $2", [
      roomId,
      sessionId,
    ]);
    return rows.length > 0;
  }

  private async grantPresenter(roomId: string, sessionId: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO room_presenters (room_id, session_id) VALUES ($1, $2)
       ON CONFLICT (room_id, session_id) DO NOTHING`,
      [roomId, sessionId],
    );
  }
}
