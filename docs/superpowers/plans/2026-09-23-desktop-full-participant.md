# App Desktop como Participante Completo (Spec 3) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the fixed "host" role from the room model — any connected peer can toggle sharing on/off live, not just at join time — and rebuild the desktop app's UI around that: a grid to watch everyone currently sharing, a genuinely minimal compact mode for just-sharing, per-session usernames, and `vsbl://` deep links.

**Architecture:** `signaling/`'s `room_presenters` permission table is retired; `rooms` gains a lightweight `owner_session_id` (informational only, no gate) and a new live (non-persisted) `sharing` flag per connected peer, toggled by two new socket events (`start-sharing`/`stop-sharing`) any connected peer can fire at any time. `web/src/*.ts` (shared by both apps) generalizes `isHost` to `isOwner` and adds `sharing`/`username`; `web/`'s own existing host-creation flow is rewired onto the new signal (unchanged UX) and its viewer gains dynamic multi-tile support. The desktop app splits `AppState.phase` into an independent room-presence axis and a sharing axis, defaults to a new grid view (`expanded`) on room entry, and keeps `compact` genuinely minimal (no grid) as a deliberate choice. Usernames persist per Postgres session, editable every time, with a fixed "Anônimo" fallback. Last: a `vsbl://` custom protocol lets an installed app open room links directly.

**Tech Stack:** Same as specs 1/2 — TypeScript throughout, `pg` raw driver, Postgres, Socket.IO, Electron 33 main-process IPC, React 19 + Vitest/RTL for the desktop renderer, Vitest for `signaling/`/`web/`.

**Spec:** `docs/superpowers/specs/2026-09-23-desktop-full-participant-design.md`

## Global Constraints

- No permission gate on sharing: any peer connected to a room can call `start-sharing`/`stop-sharing` at any time, no exceptions (spec §2, §3).
- `room_presenters` is dropped from the schema entirely (spec §4); nothing in the codebase may reference it after this plan.
- `owner_session_id` is set once at room creation, never changes, and gates nothing — it exists only so a future "kick" feature doesn't need another migration (spec §2).
- Sharing state (`sharing: boolean` per live peer) is never persisted to Postgres — it's live connection state, exactly like today's `peers()`/`roomOf()` (spec §3.1).
- Username: always editable before joining, pre-filled from the session's last saved value, never silently reused without the chance to change it; empty/unset resolves server-side to the fixed string `"Anônimo"` — no generated nickname (spec §5, §6.3 of the design's decisions table).
- `compact` window mode must never render another peer's tile or the grid, under any circumstance — that's the feature's whole point (spec §6.1/§6.2).
- Entering a room without already sharing lands in `expanded`; starting a share transitions to `compact` automatically, reusing the existing spec-1 trigger — no new discovery UI (spec §6.2).
- Stopping a share never leaves the room; leaving the room is a separate, explicit action (spec §6.2).
- `web/`'s existing host-creation flow keeps working exactly as today from the user's perspective — only its internal wiring changes (spec §1.3, corrected). The web viewer gains real dynamic multi-tile behavior. The only new UI genuinely deferred to the future restyle project is a button for an existing viewer to become a presenter mid-session without ever having gone through the host-creation flow.
- Deep linking is Windows-only, matching the app's only supported platform today (spec §7, §1.4).

---

## Fase A — Modelo de sala e protocolo (`signaling/`)

### Task 1: Migração 002 + `rooms.ts` — dono da sala, sharing ao vivo, username

**Files:**
- Create: `signaling/migrations/002_room_owner_and_display_name.sql`
- Modify: `signaling/src/db.ts` (`migrate()` must apply every migration file, not just `001_init.sql`)
- Modify: `signaling/test/db.test.ts`
- Modify: `signaling/src/rooms.ts` (full rewrite)
- Test: `signaling/test/rooms.test.ts` (full rewrite)

**Interfaces:**
- Consumes: `Pool` from `pg`; `getTestPool()`/`resetDb()` from existing `signaling/test/db-test-helper.ts` (unchanged).
- Produces: `migrate(pool): Promise<void>` from `db.ts` now applies every `.sql` file under `migrations/` in filename order, not just the first one (spec 2's version hardcoded a single path — a real, load-bearing bug this task fixes, since nothing downstream works without it). `class RoomRegistry` — constructor `(pool: Pool)` (unchanged); `join(slug, peerId, password?, clientId?, username?): Promise<JoinResult | JoinRejected>`; `leave(peerId): Promise<{ slug: string; peer: PeerInfo } | null>`; `peers(slug): Promise<PeerInfo[]>`; `roomOf(peerId): Promise<string | undefined>`; `sameRoom(a, b): Promise<boolean>`; `startSharing(peerId): Promise<void>`; `stopSharing(peerId): Promise<void>`. `PeerInfo { id: string; isOwner: boolean; sharing: boolean; username: string }`. `JoinResult extends PeerInfo { roomCreated: boolean }`. `JoinRejected { error: "password-required" | "password-incorrect" }`. Task 2's `app.ts` consumes every one of these.

- [ ] **Step 1: Replace the test file with the new version (targets the old rooms.ts shape, so it fails)**

```typescript
// signaling/test/rooms.test.ts
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { RoomRegistry } from "../src/rooms.js";
import { migrate } from "../src/db.js";
import { getTestPool, resetDb } from "./db-test-helper.js";

const pool = getTestPool();

beforeAll(async () => {
  await migrate(pool);
});
beforeEach(async () => {
  await resetDb(pool);
});

describe("RoomRegistry", () => {
  it("the first joiner of a new room is its owner", async () => {
    const r = new RoomRegistry(pool);
    expect(await r.join("game-room", "a")).toEqual({
      id: "a",
      isOwner: true,
      sharing: false,
      username: "Anônimo",
      roomCreated: true,
    });
  });

  it("later joiners are not the owner", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    expect(await r.join("game-room", "b")).toEqual({
      id: "b",
      isOwner: false,
      sharing: false,
      username: "Anônimo",
      roomCreated: false,
    });
  });

  it("is idempotent for a repeated join, keeping the original owner/sharing/username", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a", undefined, undefined, "Ana");
    await r.startSharing("a");
    expect(await r.join("game-room", "a")).toEqual({
      id: "a",
      isOwner: true,
      sharing: true,
      username: "Ana",
      roomCreated: true,
    });
    expect(await r.peers("game-room")).toHaveLength(1);
  });

  it("lists peers in a room", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    await r.join("game-room", "b");
    expect((await r.peers("game-room")).map((p) => p.id).sort()).toEqual(["a", "b"]);
  });

  it("removes a peer on leave and reports its room and last-known sharing state", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    await r.join("game-room", "b");
    await r.startSharing("b");
    expect(await r.leave("b")).toEqual({
      slug: "game-room",
      peer: { id: "b", isOwner: false, sharing: true, username: "Anônimo" },
    });
    expect((await r.peers("game-room")).map((p) => p.id)).toEqual(["a"]);
  });

  it("keeps the room row (with empty_since set) instead of deleting it when the last peer leaves", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    await r.leave("a");
    expect(await r.peers("game-room")).toEqual([]);
    expect(await r.roomOf("a")).toBeUndefined();
    const { rows } = await pool.query("SELECT empty_since FROM rooms WHERE slug = $1", ["game-room"]);
    expect(rows[0].empty_since).not.toBeNull();
  });

  it("returns null when an unknown peer leaves", async () => {
    const r = new RoomRegistry(pool);
    expect(await r.leave("ghost")).toBeNull();
  });

  it("sameRoom is true only for co-located known peers", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    await r.join("game-room", "b");
    await r.join("other-room", "c");
    expect(await r.sameRoom("a", "b")).toBe(true);
    expect(await r.sameRoom("a", "c")).toBe(false);
    expect(await r.sameRoom("a", "ghost")).toBe(false);
  });

  it("keeps rooms isolated -- a peer id reused in a different room is its own new owner", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    await r.join("other-room", "b");
    expect((await r.peers("game-room")).map((p) => p.id)).toEqual(["a"]);
    expect((await r.peers("other-room")).map((p) => p.id)).toEqual(["b"]);
    expect((await r.join("other-room", "b")).isOwner).toBe(true);
  });

  it("sets a room's password from whoever creates it", async () => {
    const r = new RoomRegistry(pool);
    expect((await r.join("game-room", "a", "secret")) as any).toMatchObject({ id: "a", isOwner: true });
    expect(await r.join("game-room", "b")).toEqual({ error: "password-required" });
    expect(await r.join("game-room", "b", "wrong")).toEqual({ error: "password-incorrect" });
    expect((await r.join("game-room", "b", "secret")) as any).toMatchObject({ id: "b", isOwner: false });
  });

  it("a password supplied by the second joiner does not retroactively protect the room", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    expect((await r.join("game-room", "b", "whatever")) as any).toMatchObject({ id: "b", isOwner: false });
  });

  it("an existing member re-joining bypasses the password check and keeps ownership", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a", "secret");
    expect((await r.join("game-room", "a")) as any).toMatchObject({ id: "a", isOwner: true });
  });

  it("a reconnecting owner keeps ownership under a new peer id, even with another peer still present", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "owner-old", undefined, "owner-client");
    await r.join("game-room", "other-1", undefined, "other-client");
    await r.leave("owner-old");
    expect((await r.join("game-room", "owner-new", undefined, "owner-client")) as any).toMatchObject({
      id: "owner-new",
      isOwner: true,
      roomCreated: false,
    });
  });

  it("a reconnecting non-owner does not accidentally become owner", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "owner-1", undefined, "owner-client");
    await r.join("game-room", "other-old", undefined, "other-client");
    await r.leave("other-old");
    expect((await r.join("game-room", "other-new", undefined, "other-client")) as any).toMatchObject({
      id: "other-new",
      isOwner: false,
    });
  });

  it("without a clientId, falls back to an anonymous one-shot identity", async () => {
    const r = new RoomRegistry(pool);
    expect((await r.join("game-room", "a")) as any).toMatchObject({ id: "a", isOwner: true });
    expect((await r.join("game-room", "b")) as any).toMatchObject({ id: "b", isOwner: false });
  });

  it("ownership survives across RoomRegistry instances (e.g. a signaling process restart)", async () => {
    const r1 = new RoomRegistry(pool);
    await r1.join("game-room", "owner-old", undefined, "owner-client");
    await r1.leave("owner-old");

    const r2 = new RoomRegistry(pool); // fresh instance, same pool -- simulates a server restart
    expect((await r2.join("game-room", "owner-new", undefined, "owner-client")) as any).toMatchObject({
      id: "owner-new",
      isOwner: true,
      roomCreated: false,
    });
  });

  it("any connected peer can start and stop sharing, with no permission check", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a", undefined, "owner-client");
    await r.join("game-room", "b", undefined, "other-client"); // not the owner
    await r.startSharing("b");
    expect((await r.peers("game-room")).find((p) => p.id === "b")?.sharing).toBe(true);
    await r.stopSharing("b");
    expect((await r.peers("game-room")).find((p) => p.id === "b")?.sharing).toBe(false);
  });

  it("startSharing/stopSharing on an unknown peer id is a no-op, not an error", async () => {
    const r = new RoomRegistry(pool);
    await expect(r.startSharing("ghost")).resolves.toBeUndefined();
    await expect(r.stopSharing("ghost")).resolves.toBeUndefined();
  });

  it("username: provided value is trimmed, capped at 32 chars, and persisted across reconnects", async () => {
    const r = new RoomRegistry(pool);
    const longName = "x".repeat(50);
    await r.join("game-room", "a-old", undefined, "same-client", `  ${longName}  `);
    await r.leave("a-old");
    const rejoined = (await r.join("game-room", "a-new", undefined, "same-client")) as any;
    expect(rejoined.username).toBe(longName.slice(0, 32));
  });

  it("username: omitting it on a later join does not erase a previously saved one", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a-old", undefined, "same-client", "Ana");
    await r.leave("a-old");
    const rejoined = (await r.join("game-room", "a-new", undefined, "same-client")) as any; // no username this time
    expect(rejoined.username).toBe("Ana");
  });

  it("username: falls back to Anônimo when never set", async () => {
    const r = new RoomRegistry(pool);
    expect((await r.join("game-room", "a")) as any).toMatchObject({ username: "Anônimo" });
  });

  it("username: an explicit change on a later join overwrites the saved one", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a-old", undefined, "same-client", "Ana");
    await r.leave("a-old");
    const rejoined = (await r.join("game-room", "a-new", undefined, "same-client", "Ana Nova")) as any;
    expect(rejoined.username).toBe("Ana Nova");
  });
});
```

- [ ] **Step 2: Run it, verify it fails**

Run: `cd signaling && npx vitest run test/rooms.test.ts`
Expected: FAIL — the current `rooms.ts` has no `isOwner`/`sharing`/`username`/`startSharing`/`stopSharing`.

- [ ] **Step 3: Write the migration, and fix `db.ts` to actually apply it**

```sql
-- signaling/migrations/002_room_owner_and_display_name.sql
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS owner_session_id UUID REFERENCES sessions(id);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS display_name TEXT;
DROP TABLE IF EXISTS room_presenters;
```

**This alone is not enough.** `signaling/src/db.ts`'s `migrate()` (from spec 2) hardcodes a single path, `migrations/001_init.sql` — it would never read this new file at all, silently leaving `owner_session_id`/`display_name` missing and `room_presenters` in place, no matter how correct `rooms.ts`'s rewrite is. Read the current `db.ts` and replace `migrate()` (and its now-unused single-file constant) so it applies every `.sql` file in the directory, in filename order:

```typescript
// signaling/src/db.ts
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Pool } from "pg";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, "..", "migrations");

export function createPool(databaseUrl: string): Pool {
  return new Pool({ connectionString: databaseUrl });
}

/** Runs every .sql file in migrations/, in filename order (001_, 002_, ...).
 * Idempotent: every statement in every file is `CREATE ... IF NOT EXISTS` /
 * `ADD COLUMN IF NOT EXISTS` / `DROP TABLE IF EXISTS`, so running the whole
 * set on every boot (including every container restart in prod) is safe and
 * cheap -- nothing tracks "already applied" separately, and a new numbered
 * file is picked up automatically. */
export async function migrate(pool: Pool): Promise<void> {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf-8");
    await pool.query(sql);
  }
}
```

This file already exists from spec 2 (`signaling/test/db.test.ts`), and its `beforeAll` calls `migrate(pool)` exactly once -- with the fix above, that one call now applies *both* migration files, so its existing `"creates all three tables"` test (which asserts `room_presenters` exists) is now wrong, not just incomplete: migration 002 drops that table in the same `migrate()` call. Update that one test and add a new one for the columns 002 adds. Modify `signaling/test/db.test.ts`'s `describe("migrate", ...)` block: replace

```typescript
  it("creates all three tables", async () => {
    const { rows } = await pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name",
    );
    expect(rows.map((r) => r.table_name)).toEqual(["room_presenters", "rooms", "sessions"]);
  });
```

with:

```typescript
  it("creates both tables and drops room_presenters (001 + 002 applied together)", async () => {
    const { rows } = await pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name",
    );
    expect(rows.map((r) => r.table_name)).toEqual(["rooms", "sessions"]);
  });

  it("002's columns exist -- rooms.owner_session_id and sessions.display_name", async () => {
    await expect(pool.query("SELECT owner_session_id FROM rooms LIMIT 0")).resolves.toBeDefined();
    await expect(pool.query("SELECT display_name FROM sessions LIMIT 0")).resolves.toBeDefined();
  });
```

Run: `cd signaling && npx vitest run test/db.test.ts`
Expected: PASS (5 tests: the two above, "is safe to run twice", and the two existing unique-constraint tests). Confirms the `db.ts` fix works before moving on to `rooms.ts`, which depends on it.

- [ ] **Step 4: Rewrite `rooms.ts`**

```typescript
// signaling/src/rooms.ts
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
        roomCreated: false,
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
    live.set(peerId, { id: peerId, sessionId, isOwner, username: resolvedUsername, sharing: false });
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
```

- [ ] **Step 5: Run the tests, verify they pass**

Run: `cd signaling && npx vitest run test/rooms.test.ts`
Expected: PASS (20 tests).

- [ ] **Step 6: Commit**

```bash
git add signaling/migrations/002_room_owner_and_display_name.sql signaling/src/db.ts signaling/test/db.test.ts signaling/src/rooms.ts signaling/test/rooms.test.ts
git commit -m "feat(signaling): retire the presenter permission table -- any peer can toggle sharing live, rooms track an owner and per-session usernames"
```

---

### Task 2: `app.ts` — sinal de compartilhar/parar, username no join, `isOwner`

**Files:**
- Modify: `signaling/src/app.ts`
- Test: `signaling/test/integration.test.ts` (full rewrite)

**Interfaces:**
- Consumes: `RoomRegistry` from Task 1 (all 7 methods, including the two new ones).
- Produces: no new exports — `createApp`'s shape is unchanged (`AppConfig`/`{ httpServer, io }`). This is a leaf task for `signaling/`; Task 3 (`web/src/protocol.ts`) mirrors the wire shapes this task emits.

- [ ] **Step 1: Replace the test file with the new version (targets the old `app.ts`, so several cases fail)**

```typescript
// signaling/test/integration.test.ts
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server as HttpServer } from "node:http";
import { io as ioc, type Socket } from "socket.io-client";
import { createApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { getTestPool, resetDb } from "./db-test-helper.js";

const pool = getTestPool();
let httpServer: HttpServer;
let url: string;
const clients: Socket[] = [];

function connect(): Promise<Socket> {
  const s = ioc(url, { path: "/socket.io/", transports: ["websocket"], forceNew: true });
  clients.push(s);
  return new Promise((resolve) => s.on("connect", () => resolve(s)));
}
function once<T>(s: Socket, ev: string): Promise<T> {
  return new Promise((resolve) => s.once(ev, resolve as (v: unknown) => void));
}

beforeAll(async () => {
  await migrate(pool);
});

beforeEach(async () => {
  await resetDb(pool);
  ({ httpServer } = createApp({ turnSecret: "s", turnHost: "turn.example", turnTtlSeconds: 100, pool }));
  await new Promise<void>((r) => httpServer.listen(0, r));
  url = `http://localhost:${(httpServer.address() as AddressInfo).port}`;
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.disconnect();
  await new Promise<void>((r) => httpServer.close(() => r()));
});

describe("signaling server", () => {
  it("the first joiner is the room's owner; the second is not", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    const aj = await once<any>(a, "room-joined");
    expect(aj.isOwner).toBe(true);
    expect(aj.peers).toEqual([]);

    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    const bj = await once<any>(b, "room-joined");
    expect(bj.isOwner).toBe(false);
    expect(bj.peers.map((p: any) => p.id)).toEqual([aj.selfId]);
  });

  it("includes credentialed ICE servers in room-joined", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    const j = await once<any>(a, "room-joined");
    expect(j.iceServers[0].urls).toBe("stun:turn.example:3478");
    expect(j.iceServers[1].username).toMatch(/^\d+$/);
    expect(typeof j.iceServers[1].credential).toBe("string");
  });

  it("notifies existing peers when a new peer joins, including their owner/sharing/username", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    await once(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "game-room", username: "Bruno" });
    const evt = await once<any>(a, "peer-joined");
    expect(evt).toEqual({ id: b.id, isOwner: false, sharing: false, username: "Bruno" });
  });

  it("relays a signal only to the addressed peer", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    const aj = await once<any>(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    const bj = await once<any>(b, "room-joined");

    const got = once<any>(b, "signal");
    a.emit("signal", { to: bj.selfId, data: { hello: 1 } });
    expect(await got).toEqual({ from: aj.selfId, data: { hello: 1 } });
  });

  it("does not relay a signal across rooms", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "room-one" });
    await once(a, "room-joined");
    const c = await connect();
    c.emit("join-room", { slug: "room-two" });
    const cj = await once<any>(c, "room-joined");

    let leaked = false;
    c.on("signal", () => { leaked = true; });
    a.emit("signal", { to: cj.selfId, data: { x: 1 } });
    await new Promise((r) => setTimeout(r, 100));
    expect(leaked).toBe(false);
  });

  it("emits peer-left when a peer disconnects", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    await once(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    await once(a, "peer-joined");

    const bId = b.id; // socket.io-client clears .id synchronously inside disconnect()
    const left = once<any>(a, "peer-left");
    b.disconnect();
    expect((await left).id).toBe(bId);
  });

  it("rejects an invalid slug", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "no" });
    const err = await once<any>(a, "error-msg");
    expect(err.code).toBe("bad-slug");
  });

  it("rejects a viewer without the room's password, then admits them with it", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "locked-room", password: "hunter2" });
    await once(a, "room-joined");

    const b = await connect();
    b.emit("join-room", { slug: "locked-room" });
    const err = await once<any>(b, "error-msg");
    expect(err.code).toBe("password-required");

    b.emit("join-room", { slug: "locked-room", password: "wrong" });
    const err2 = await once<any>(b, "error-msg");
    expect(err2.code).toBe("password-incorrect");

    b.emit("join-room", { slug: "locked-room", password: "hunter2" });
    const bj = await once<any>(b, "room-joined");
    expect(bj.isOwner).toBe(false);
  });

  it("does not add a rejected joiner to the room's peer list", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "locked-room-2", password: "hunter2" });
    const aj = await once<any>(a, "room-joined");

    const b = await connect();
    b.emit("join-room", { slug: "locked-room-2" });
    await once(b, "error-msg");

    const c = await connect();
    c.emit("join-room", { slug: "locked-room-2", password: "hunter2" });
    const cj = await once<any>(c, "room-joined");
    expect(cj.peers.map((p: any) => p.id)).toEqual([aj.selfId]);
  });

  it("moves a switching socket out of its previous room", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "room-one" });
    await once(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "room-one" });
    await once(b, "room-joined");
    await once(a, "peer-joined");

    const bId = b.id;
    const left = once<any>(a, "peer-left");
    b.emit("join-room", { slug: "room-two" });
    const bj = await once<any>(b, "room-joined");
    expect(bj.isOwner).toBe(true);
    expect(bj.peers).toEqual([]);
    expect((await left).id).toBe(bId);

    // room-one is now empty, but persisted rooms don't reset instantly (spec
    // 2 §4.2) -- a fresh anonymous joiner lands as a non-owner of the
    // still-existing room, not as the owner of a freshly recreated one.
    a.emit("join-room", { slug: "room-three" });
    await once(a, "room-joined");
    const c = await connect();
    c.emit("join-room", { slug: "room-one" });
    const cj = await once<any>(c, "room-joined");
    expect(cj.isOwner).toBe(false);
    expect(cj.peers).toEqual([]);
  });

  it("an owner reconnecting with a new socket keeps ownership if another peer is still around", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room", clientId: "owner-client" });
    await once(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "game-room", clientId: "other-client" });
    await once(b, "room-joined");
    await once(a, "peer-joined");

    a.disconnect(); // simulates the owner's network dropping
    await once(b, "peer-left");

    const aReconnected = await connect(); // new socket, same clientId
    aReconnected.emit("join-room", { slug: "game-room", clientId: "owner-client" });
    const aj = await once<any>(aReconnected, "room-joined");
    expect(aj.isOwner).toBe(true);
  });

  it("re-sends room-joined on a same-slug re-join without re-announcing the peer", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    const aj = await once<any>(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    await once(b, "room-joined");
    await once(a, "peer-joined");

    let reannounced = false;
    a.on("peer-joined", () => { reannounced = true; });

    b.emit("join-room", { slug: "game-room" });
    const bj = await once<any>(b, "room-joined");
    expect(bj.isOwner).toBe(false);
    expect(bj.peers.map((p: any) => p.id)).toEqual([aj.selfId]);
    await new Promise((r) => setTimeout(r, 50));
    expect(reannounced).toBe(false);
  });

  it("ownership survives a signaling process restart (new createApp, same pool)", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room", clientId: "owner-client" });
    await once(a, "room-joined");
    a.disconnect();
    await new Promise((r) => setTimeout(r, 50));
    await new Promise<void>((r) => httpServer.close(() => r()));

    ({ httpServer } = createApp({ turnSecret: "s", turnHost: "turn.example", turnTtlSeconds: 100, pool }));
    await new Promise<void>((r) => httpServer.listen(0, r));
    url = `http://localhost:${(httpServer.address() as AddressInfo).port}`;

    const aReconnected = await connect();
    aReconnected.emit("join-room", { slug: "game-room", clientId: "owner-client" });
    const aj = await once<any>(aReconnected, "room-joined");
    expect(aj.isOwner).toBe(true);
  });

  it("a leaving room is removed only once the reaper's TTL has actually elapsed", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room", clientId: "owner-client" });
    await once(a, "room-joined");
    a.disconnect();
    await new Promise((r) => setTimeout(r, 50));

    await pool.query("UPDATE rooms SET empty_since = now() - interval '6 minutes' WHERE slug = $1", ["game-room"]);
    await pool.query(
      "DELETE FROM rooms WHERE empty_since IS NOT NULL AND empty_since < now() - interval '5 minutes'",
    );

    const b = await connect();
    b.emit("join-room", { slug: "game-room", clientId: "owner-client" }); // same clientId as before
    const bj = await once<any>(b, "room-joined");
    expect(bj.isOwner).toBe(true); // new room, first joiner -- not "reconnected" to the old one
    expect(bj.peers).toEqual([]);
  });

  it("room-joined reports roomCreated: true for a brand-new room and false when joining an existing one", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    const aj = await once<any>(a, "room-joined");
    expect(aj.roomCreated).toBe(true);

    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    const bj = await once<any>(b, "room-joined");
    expect(bj.roomCreated).toBe(false);
  });

  it("does not crash the process when a transient DB error occurs during join-room", async () => {
    const a = await connect();
    const originalQuery = pool.query.bind(pool);
    let failedOnce = false;
    (pool as any).query = (...args: any[]) => {
      if (!failedOnce) {
        failedOnce = true;
        return Promise.reject(new Error("simulated transient DB error"));
      }
      return originalQuery(...args);
    };
    a.emit("join-room", { slug: "game-room" });
    const err = await once<any>(a, "error-msg");
    expect(err.code).toBe("server-error");
    (pool as any).query = originalQuery;

    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    const bj = await once<any>(b, "room-joined");
    expect(bj.isOwner).toBe(true);
  });

  it("username: sent on join-room, echoed back and shown to others", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room", username: "  Ana  " });
    const aj = await once<any>(a, "room-joined");
    expect(aj.username).toBe("Ana");

    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    const bj = await once<any>(b, "room-joined");
    expect(bj.peers[0]).toMatchObject({ id: aj.selfId, username: "Ana" });
  });

  it("username: falls back to Anônimo when never provided", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    const aj = await once<any>(a, "room-joined");
    expect(aj.username).toBe("Anônimo");
  });

  it("any connected peer can start-sharing/stop-sharing, with no permission check", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    await once(a, "room-joined");
    const b = await connect(); // not the owner
    b.emit("join-room", { slug: "game-room" });
    await once(b, "room-joined");

    const sharing = once<any>(a, "peer-sharing");
    b.emit("start-sharing");
    expect((await sharing).id).toBe(b.id);

    const stopped = once<any>(a, "peer-stopped-sharing");
    b.emit("stop-sharing");
    expect((await stopped).id).toBe(b.id);
  });

  it("a newcomer sees who's already sharing in room-joined's peer list", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    await once(a, "room-joined");
    a.emit("start-sharing");
    await new Promise((r) => setTimeout(r, 50)); // let the server apply it

    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    const bj = await once<any>(b, "room-joined");
    expect(bj.peers[0]).toMatchObject({ id: a.id, sharing: true });
  });

  it("disconnecting while sharing emits peer-stopped-sharing in addition to peer-left", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    await once(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    await once(b, "room-joined");
    await once(a, "peer-joined");

    b.emit("start-sharing");
    await once(a, "peer-sharing");

    const stopped = once<any>(a, "peer-stopped-sharing");
    const left = once<any>(a, "peer-left");
    b.disconnect();
    expect((await stopped).id).toBe(b.id);
    expect((await left).id).toBe(b.id);
  });

  it("disconnecting while NOT sharing emits only peer-left, not peer-stopped-sharing", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    await once(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    await once(b, "room-joined");
    await once(a, "peer-joined");

    let stoppedSeen = false;
    a.on("peer-stopped-sharing", () => { stoppedSeen = true; });
    const left = once<any>(a, "peer-left");
    b.disconnect();
    await left;
    await new Promise((r) => setTimeout(r, 50));
    expect(stoppedSeen).toBe(false);
  });

  it("switching rooms while sharing announces peer-stopped-sharing to the old room", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "room-one" });
    await once(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "room-one" });
    await once(b, "room-joined");
    await once(a, "peer-joined");

    b.emit("start-sharing");
    await once(a, "peer-sharing");

    const stopped = once<any>(a, "peer-stopped-sharing");
    b.emit("join-room", { slug: "room-two" });
    expect((await stopped).id).toBe(b.id);
  });
});
```

- [ ] **Step 2: Run it, verify it fails**

Run: `cd signaling && npx vitest run test/integration.test.ts`
Expected: FAIL — `app.ts` still emits `isHost`, has no `start-sharing`/`stop-sharing` handlers, doesn't thread `username`.

- [ ] **Step 3: Rewrite `app.ts`**

```typescript
// signaling/src/app.ts
import { createServer, type Server as HttpServer } from "node:http";
import { Server as IOServer } from "socket.io";
import type { Pool } from "pg";
import { RoomRegistry } from "./rooms.js";
import { buildIceServers } from "./turn.js";

const SLUG_RE = /^[a-z0-9-]{6,64}$/;

export interface AppConfig {
  turnSecret: string;
  turnHost: string;
  turnTtlSeconds: number;
  pool: Pool;
}

export function createApp(cfg: AppConfig): { httpServer: HttpServer; io: IOServer } {
  const httpServer = createServer();
  const io = new IOServer(httpServer, { cors: { origin: true } });
  const rooms = new RoomRegistry(cfg.pool);

  io.on("connection", (socket) => {
    socket.on(
      "join-room",
      async (
        payload: { slug?: unknown; password?: unknown; clientId?: unknown; username?: unknown } = {},
      ) => {
        try {
          const slug = payload?.slug;
          if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
            socket.emit("error-msg", { code: "bad-slug", message: "código de sala inválido" });
            return;
          }
          const password = typeof payload?.password === "string" ? payload.password : undefined;
          const clientId = typeof payload?.clientId === "string" ? payload.clientId : undefined;
          const username = typeof payload?.username === "string" ? payload.username : undefined;
          // A socket already in another room is moved: tear the old membership down
          // first so it is not left behind as a phantom peer.
          const prev = await rooms.roomOf(socket.id);
          if (prev !== undefined && prev !== slug) {
            const left = await rooms.leave(socket.id);
            void socket.leave(prev);
            if (left?.peer.sharing) socket.to(prev).emit("peer-stopped-sharing", { id: socket.id });
            socket.to(prev).emit("peer-left", { id: socket.id });
          }
          // A same-slug re-join (client reconnect) must still get a fresh
          // room-joined, but must not re-announce the peer to the room.
          const isNewMember = (await rooms.roomOf(socket.id)) !== slug;
          const result = await rooms.join(slug, socket.id, password, clientId, username);
          if ("error" in result) {
            socket.emit("error-msg", {
              code: result.error,
              message: result.error === "password-required" ? "esta sala exige uma senha" : "senha incorreta",
            });
            return;
          }
          const self = result;
          void socket.join(slug);
          socket.emit("room-joined", {
            selfId: socket.id,
            isOwner: self.isOwner,
            username: self.username,
            roomCreated: self.roomCreated,
            peers: (await rooms.peers(slug)).filter((p) => p.id !== socket.id),
            iceServers: buildIceServers(cfg.turnHost, cfg.turnSecret, cfg.turnTtlSeconds, Date.now()),
          });
          if (isNewMember) {
            socket.to(slug).emit("peer-joined", {
              id: socket.id,
              isOwner: self.isOwner,
              sharing: self.sharing,
              username: self.username,
            });
          }
        } catch (err) {
          console.error("[signaling] join-room failed", err);
          socket.emit("error-msg", { code: "server-error", message: "erro interno, tente novamente" });
        }
      },
    );

    // No permission check -- any peer connected to a room can start or stop
    // sharing at any moment (spec 3 §2/§3). A socket not currently in any
    // room is a silent no-op, same as RoomRegistry's own no-op behavior.
    socket.on("start-sharing", async () => {
      try {
        const slug = await rooms.roomOf(socket.id);
        if (!slug) return;
        await rooms.startSharing(socket.id);
        socket.to(slug).emit("peer-sharing", { id: socket.id });
      } catch (err) {
        console.error("[signaling] start-sharing failed", err);
      }
    });

    socket.on("stop-sharing", async () => {
      try {
        const slug = await rooms.roomOf(socket.id);
        if (!slug) return;
        await rooms.stopSharing(socket.id);
        socket.to(slug).emit("peer-stopped-sharing", { id: socket.id });
      } catch (err) {
        console.error("[signaling] stop-sharing failed", err);
      }
    });

    socket.on("signal", async (payload: { to?: unknown; data?: unknown } = {}) => {
      try {
        const to = payload?.to;
        if (typeof to !== "string" || !(await rooms.sameRoom(socket.id, to))) return;
        io.to(to).emit("signal", { from: socket.id, data: payload.data });
      } catch (err) {
        console.error("[signaling] signal relay failed", err);
      }
    });

    socket.on("disconnect", async () => {
      try {
        const left = await rooms.leave(socket.id);
        if (left) {
          if (left.peer.sharing) socket.to(left.slug).emit("peer-stopped-sharing", { id: socket.id });
          socket.to(left.slug).emit("peer-left", { id: socket.id });
        }
      } catch (err) {
        console.error("[signaling] disconnect cleanup failed", err);
      }
    });
  });

  return { httpServer, io };
}
```

- [ ] **Step 4: Run the tests, verify they pass**

Run: `cd signaling && npx vitest run test/integration.test.ts`
Expected: PASS (23 tests).

Also run the full `signaling/` suite and build: `cd signaling && npm test && npm run build`.
Expected: all 5 test files green (`db.test.ts`, `reaper.test.ts`, `rooms.test.ts`, `integration.test.ts`, `turn.test.ts`), build clean.

- [ ] **Step 5: Commit**

```bash
git add signaling/src/app.ts signaling/test/integration.test.ts
git commit -m "feat(signaling): start-sharing/stop-sharing events -- any connected peer can present at any time"
```

---

## Fase B — `web/`: protocolo compartilhado + fluxos existentes reconectados

### Task 3: `web/src/protocol.ts` + `web/src/signaling.ts` — tipos e classe compartilhada

**Files:**
- Modify: `web/src/protocol.ts`
- Modify: `web/src/signaling.ts`

**Interfaces:**
- Consumes: nothing new (mirrors Task 2's wire shapes).
- Produces: `PeerInfo { id, isOwner, sharing, username }`; `RoomJoined { selfId, isOwner, username, roomCreated, peers, iceServers }`; `PeerJoined` (same shape as `PeerInfo`); `PeerSharing { id }`; `PeerStoppedSharing { id }`. `class Signaling` gains `startSharing(): void` / `stopSharing(): void`; `joinRoom(slug, password?, username?): void` (loses `asPresenter` entirely — no caller anywhere needs it anymore). Task 4 (`web/src/main.ts`) and Task 6 (`desktop/renderer/services/session.ts`) both consume this directly.

No dedicated test file exists for either (this repo's established pattern — both are thin wire/type layers, verified via the whole-workspace typecheck and the test suites that exercise them indirectly).

- [ ] **Step 1: Rewrite `protocol.ts`**

```typescript
// Wire contract — MUST match signaling/src/app.ts event payloads.
export interface PeerInfo { id: string; isOwner: boolean; sharing: boolean; username: string }
export interface IceServer { urls: string | string[]; username?: string; credential?: string }
export interface RoomJoined {
  selfId: string;
  isOwner: boolean;
  username: string;
  roomCreated: boolean;
  peers: PeerInfo[];
  iceServers: IceServer[];
}
export interface PeerJoined { id: string; isOwner: boolean; sharing: boolean; username: string }
export interface PeerLeft { id: string }
export interface PeerSharing { id: string }
export interface PeerStoppedSharing { id: string }
export interface SignalMsg { from: string; data: any }
export interface ErrorMsg { code: string; message: string }
```

- [ ] **Step 2: Rewrite `signaling.ts`**

```typescript
// web/src/signaling.ts
import { io, type Socket } from "socket.io-client";
import type {
  RoomJoined, PeerJoined, PeerLeft, PeerSharing, PeerStoppedSharing, SignalMsg, ErrorMsg,
} from "./protocol.js";

type Handlers = {
  "room-joined": (m: RoomJoined) => void;
  "peer-joined": (m: PeerJoined) => void;
  "peer-left": (m: PeerLeft) => void;
  "peer-sharing": (m: PeerSharing) => void;
  "peer-stopped-sharing": (m: PeerStoppedSharing) => void;
  "signal": (m: SignalMsg) => void;
  "error-msg": (m: ErrorMsg) => void;
};

export class Signaling {
  private socket: Socket;

  /** clientId is resolved by the caller (web: localStorage via
   * client-id.ts, desktop: userData/session.json via IPC) instead of
   * generated here -- lets each platform decide where the identity lives
   * while this class stays platform-agnostic (spec 2 §5.1). */
  constructor(url: string, private clientId: string) {
    this.socket = io(url, { path: "/socket.io/", autoConnect: false });
  }

  connect(): void { this.socket.connect(); }
  disconnect(): void { this.socket.disconnect(); }
  onConnect(cb: () => void): void { this.socket.on("connect", cb); }
  onReconnect(cb: () => void): void { this.socket.io.on("reconnect", cb); }
  /** The underlying socket dropped (network loss, server restart, ...). */
  onDisconnect(cb: (reason: string) => void): void { this.socket.on("disconnect", cb); }
  /** A connection attempt (initial or a reconnect attempt) failed. */
  onConnectError(cb: (err: Error) => void): void { this.socket.on("connect_error", cb); }
  /** socket.io-client's manager is about to retry; fires repeatedly while
   * reconnecting, before either a successful "reconnect" or giving up. */
  onReconnectAttempt(cb: (attempt: number) => void): void { this.socket.io.on("reconnect_attempt", cb); }

  on<K extends keyof Handlers>(event: K, cb: Handlers[K]): void {
    this.socket.on(event as string, cb as (...args: unknown[]) => void);
  }

  /** No more asPresenter -- joining a room never carries a role (spec 3:
   * sharing is a live toggle, not a join-time grant). username is whatever
   * the caller currently has (its saved value, or a freshly edited one);
   * omitted entirely when undefined, so a caller with nothing new to say
   * never overwrites what the session already has saved
   * (signaling/src/rooms.ts's upsert keeps the existing value on a null
   * username). */
  joinRoom(slug: string, password?: string, username?: string): void {
    this.socket.emit("join-room", {
      slug,
      clientId: this.clientId,
      ...(password !== undefined ? { password } : {}),
      ...(username !== undefined ? { username } : {}),
    });
  }
  /** Tells the server this peer is presenting now, or has stopped. Any
   * connected peer may call these at any time -- there is no permission
   * check, no join-time role (spec 3 §2/§3). */
  startSharing(): void { this.socket.emit("start-sharing"); }
  stopSharing(): void { this.socket.emit("stop-sharing"); }
  signal(to: string, data: unknown): void { this.socket.emit("signal", { to, data }); }
}
```

- [ ] **Step 3: Confirm the workspace typechecks except at the two now-broken call sites**

Run: `cd web && npx tsc --noEmit -p tsconfig.json`
Expected: FAIL with errors in `web/src/main.ts` (`m.isHost` no longer exists on `RoomJoined`/`PeerJoined`, `peerRoles.set(p.id, p.isHost)` etc.) — Task 4 fixes this file. No other file should error.

- [ ] **Step 4: Commit**

```bash
git add web/src/protocol.ts web/src/signaling.ts
git commit -m "feat(web): retire isHost/asPresenter from the wire protocol -- owner is informational, sharing is a live toggle"
```

---

### Task 4: `web/src/username.ts` (novo) + `ui.ts` + `main.ts` — sala dinâmica e username no `web/`

**Files:**
- Create: `web/src/username.ts`
- Test: `web/test/username.test.ts`
- Modify: `web/src/ui.ts`
- Modify: `web/src/main.ts`

**Interfaces:**
- Consumes: `Signaling` (Task 3) — `joinRoom(slug, password?, username?)`, `startSharing()`, `stopSharing()`, and the `peer-sharing`/`peer-stopped-sharing` events.
- Produces: `getSavedUsername(): string` / `saveUsername(name: string): void` from `username.ts` (no other task consumes these — desktop has its own, IPC-backed equivalent in Task 9). `ui.ts`'s `Tile` gains `setUsername(name: string): void`; `renderRoomShell`'s gate gains a username `<input>`, read by `main.ts` at "Entrar na sala" time.

This is the biggest behavioral change in `web/` for this spec: today, only whoever creates a room (`isHost`) ever shares, decided once at join time. From here on, sharing is a live toggle any connected peer can flip, and the viewer side must react to peers starting/stopping dynamically, not just at join.

- [ ] **Step 1: Write the failing test for `username.ts`**

```typescript
// web/test/username.test.ts
import { describe, it, expect, beforeEach } from "vitest";
import { getSavedUsername, saveUsername } from "../src/username.js";

// Same environment note as client-id.test.ts -- web/'s vitest environment
// is plain "node" (see vitest.config.ts), so a minimal Map-backed
// localStorage stub is used instead of pulling in a DOM dependency.
class FakeStorage {
  private data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  clear(): void {
    this.data.clear();
  }
}
(globalThis as any).localStorage = new FakeStorage();

beforeEach(() => (globalThis as any).localStorage.clear());

describe("getSavedUsername / saveUsername", () => {
  it("returns an empty string when nothing was ever saved", () => {
    expect(getSavedUsername()).toBe("");
  });

  it("returns whatever was last saved", () => {
    saveUsername("Ana");
    expect(getSavedUsername()).toBe("Ana");
  });

  it("saving again overwrites the previous value", () => {
    saveUsername("Ana");
    saveUsername("Ana Nova");
    expect(getSavedUsername()).toBe("Ana Nova");
  });
});
```

- [ ] **Step 2: Run it, verify it fails**

Run: `cd web && npx vitest run test/username.test.ts`
Expected: FAIL — `Cannot find module '../src/username.js'`.

- [ ] **Step 3: Write `username.ts`**

```typescript
// web/src/username.ts
const KEY = "vsbl-username";

/** No auto-generated fallback here (unlike client-id.ts's UUID) -- an empty
 * string is a valid "nothing saved yet" state, and the server already
 * supplies the fallback ("Anônimo") when no username is sent at all (spec
 * 3 §5). This just remembers whatever the person last typed, if anything. */
export function getSavedUsername(): string {
  return localStorage.getItem(KEY) ?? "";
}

export function saveUsername(name: string): void {
  localStorage.setItem(KEY, name);
}
```

- [ ] **Step 4: Run the test, verify it passes**

Run: `cd web && npx vitest run test/username.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Add the username field to `renderRoomShell`'s entry gate, and a `setUsername` tile setter**

Modify `web/src/ui.ts:43-63` (the whole `renderRoomShell` function) to add a username input to the `#gate`:

```typescript
export interface RoomCallbacks {
  onEnter: (username: string) => void;
}

export function renderRoomShell(root: HTMLElement, slug: string, cb: RoomCallbacks): void {
  root.innerHTML = `
    <section class="room">
      <header>
        <span>sala <code>${slug}</code></span>
        <span id="viewer-count" hidden></span>
        <button id="switch-source-btn" hidden>Trocar fonte</button>
        <span id="status">desconectado</span>
      </header>
      <div id="gate">
        <label>seu nome (opcional) <input id="username-input" placeholder="Anônimo" autocomplete="off" /></label>
        <button id="enter">Entrar na sala</button>
        <p>O áudio começa após esse clique (política de autoplay do navegador).</p>
      </div>
      <div id="tiles" class="tiles" hidden></div>
      <div id="empty-state" hidden>
        <p class="empty-message"></p>
        <button class="empty-retry" hidden>Tentar novamente</button>
      </div>
    </section>`;
  root.querySelector<HTMLButtonElement>("#enter")!.onclick = () => {
    cb.onEnter(root.querySelector<HTMLInputElement>("#username-input")!.value);
  };
}
```

Modify the `Tile` interface and `ensureTile` (`web/src/ui.ts:187-269`) to add a username label. Add `setUsername: (name: string) => void;` to the `Tile` interface, add a `<span class="tile-username"></span>` to the tile's `innerHTML` (right after the opening `<video>` line, before `.tile-status`), and add its setter alongside the others in the returned object:

```typescript
export interface Tile {
  root: HTMLElement;
  video: HTMLVideoElement;
  setNeedsGesture: (needed: boolean) => void;
  setMetrics: (rttMs: number | null, fps: number | null) => void;
  setUsername: (name: string) => void;
  remove: () => void;
}
```

In `ensureTile`'s `el.innerHTML` template (only on first creation), add right after `<video autoplay playsinline></video>`:

```html
      <span class="tile-username"></span>
```

And in the returned object (after `const metrics = ...` line), add:

```typescript
  const usernameEl = el.querySelector<HTMLElement>(".tile-username")!;
```

then include in the return:

```typescript
    setUsername: (name) => { usernameEl.textContent = name; },
```

- [ ] **Step 6: Rewrite `main.ts`**

```typescript
// web/src/main.ts
import { genSlug, parseRoom, buildRTCConfiguration } from "./ice.js";
import { resolveClientId } from "./client-id.js";
import { getSavedUsername, saveUsername } from "./username.js";
import { Signaling } from "./signaling.js";
import { PeerHub, RetryScheduler } from "./rtc.js";
import { startCapture, switchVideoSource, getActiveStream, stopCapture, onCaptureEnded } from "./host.js";
import { attachStream } from "./viewer.js";
import {
  renderLanding, renderRoomShell, renderPasswordPrompt, renderHostSetup,
  markEntered, setStatus, setViewerCount, setSwitchSourceVisible, setEmptyState, ensureTile,
} from "./ui.js";
import type { IceServer, PeerInfo } from "./protocol.js";
import type { QualityPreset } from "./quality.js";

const app = document.getElementById("app")!;

function go(path: string, password?: string): void {
  // A hash fragment, not a query string: fragments are never sent to the
  // server (so they never end up in access logs) and are stripped from the
  // Referer header on any cross-origin request the page makes -- a query
  // string password would leak through both.
  const url = password ? `${path}#pwd=${encodeURIComponent(password)}` : path;
  history.pushState(null, "", url);
  route();
}

function enterRoom(slug: string, initialPassword?: string, username?: string): void {
  const tiles = app.querySelector<HTMLElement>("#tiles")!;
  const signaling = new Signaling(location.origin, resolveClientId());

  let selfIsOwner = false;
  let selfSharing = false;
  let hub: PeerHub | null = null;
  // Updated when the user successfully submits a password, so a later
  // auto-reconnect (onConnect fires again) re-joins with the same one.
  let currentPassword = initialPassword;
  // Remembered so "switch source" can re-request the same quality/fps
  // without asking again.
  let currentQuality: QualityPreset | null = null;
  let currentFps: number | null = null;
  // Every peer currently in the room, keyed by peer id -- owner/sharing/
  // username, kept in sync by room-joined/peer-joined/peer-sharing/
  // peer-stopped-sharing/peer-left. Sharing is now live and can flip at any
  // time, not just at join (spec 3 §2/§3).
  const peerInfo = new Map<string, { isOwner: boolean; sharing: boolean; username: string }>();
  // Every id currently sharing -- derived from peerInfo, kept as its own
  // Set for the same reason spec 2's hostIds was: a viewer's empty-state
  // message needs "is anyone sharing at all", and manual retry needs to
  // renegotiate with all of them, not just one.
  const sharingIds = new Set<string>();
  // Viewer-only: whether a live track from at least one sharing peer is
  // currently attached.
  let streaming = false;

  const updateViewerCount = (): void => {
    // "Espectador" here means "not currently sharing" -- with sharing now
    // dynamic, this is sourced from sharingIds, not from ownership.
    const notSharing = [...peerInfo.keys()].filter((id) => !sharingIds.has(id)).length;
    setViewerCount(app, notSharing + (selfSharing ? 0 : 1));
  };

  const syncSharingIds = (): void => {
    sharingIds.clear();
    for (const [id, info] of peerInfo) {
      if (info.sharing) sharingIds.add(id);
    }
  };

  // Viewer-only: shows an idle message whenever there's no live incoming
  // stream, distinguishing "nobody's sharing" from "nobody's here at all"
  // -- and clears it the moment a track is attached. A manual retry is only
  // offered when there's actually someone sharing to renegotiate with.
  const updateEmptyState = (): void => {
    if (selfSharing || streaming) {
      setEmptyState(app, null);
      return;
    }
    setEmptyState(
      app,
      sharingIds.size > 0
        ? "Ninguém está transmitindo no momento. Peça para alguém compartilhar a tela."
        : "Ainda ninguém está transmitindo nesta sala. Assim que alguém começar, a transmissão aparece aqui automaticamente.",
      sharingIds.size > 0 ? () => { for (const id of sharingIds) reconnect(id); } : undefined,
    );
  };

  const makeHub = (iceServers: IceServer[]) =>
    new PeerHub(
      buildRTCConfiguration(iceServers),
      (to, data) => signaling.signal(to, data),
      {
        onTrack: (peerId, stream) => {
          // The only place a tile is born: a tile means an inbound stream.
          const tile = ensureTile(tiles, peerId);
          tile.setUsername(peerInfo.get(peerId)?.username ?? "Anônimo");
          streaming = true;
          updateEmptyState();
          void attachStream(tile.video, stream).then(() => {
            // §7.4 — autoplay refused ⇒ offer the "clique para ativar o áudio" overlay.
            tile.setNeedsGesture(tile.video.dataset.needsGesture === "true");
          });
        },
        onState: (peerId, state) => {
          // Never creates a tile: no inbound stream, no tile, nothing to show.
          if (!tiles.querySelector<HTMLElement>(`[data-peer="${peerId}"]`)) return;
          if (state === "connected") {
            retryScheduler.recovered(peerId);
            streaming = true;
            updateEmptyState();
            return;
          }
          // "connecting"/"new" are ordinary, expected states on the way to
          // "connected" -- see spec 1 for why these are excluded here.
          if (state !== "disconnected" && state !== "failed" && state !== "closed") return;
          ensureTile(tiles, peerId).remove();
          hub?.close(peerId);
          streaming = false;
          updateEmptyState();
          retryScheduler.lost(peerId);
        },
        onMetrics: (peerId, { rttMs, fps }) => {
          if (!tiles.querySelector<HTMLElement>(`[data-peer="${peerId}"]`)) return;
          ensureTile(tiles, peerId).setMetrics(rttMs, fps);
        },
      },
    );

  const reconnect = (peerId: string): void => {
    hub?.reset(peerId);
    if (selfSharing) {
      const s = getActiveStream();
      if (s) void hub?.offer(peerId, s);
    } else {
      signaling.signal(peerId, { renegotiate: true });
    }
  };
  const retryScheduler = new RetryScheduler(reconnect);

  const removeSharingTile = (peerId: string): void => {
    ensureTile(tiles, peerId).remove();
    hub?.close(peerId);
    retryScheduler.stop(peerId);
    if (sharingIds.has(peerId)) streaming = false;
  };

  // §7.2 — the browser's native "Stop sharing" ends the track without touching any
  // connectionState, so the sharer must close the peer connections itself; that close
  // is what makes each viewer's connectionstatechange fire.
  onCaptureEnded(() => {
    hub?.closeAll();
    retryScheduler.clear();
    stopCapture();
    signaling.stopSharing();
    selfSharing = false;
    setStatus(app, "compartilhamento encerrado");
    setSwitchSourceVisible(app, false);
  });

  const switchSource = async (): Promise<void> => {
    if (!hub || !currentQuality || currentFps === null) return;
    try {
      const newTrack = await switchVideoSource({
        width: currentQuality.width,
        height: currentQuality.height,
        frameRate: currentFps,
      });
      await hub.replaceVideoTrack(newTrack);
    } catch (err) {
      console.error("switchVideoSource failed:", err);
    }
  };

  const beginSharing = async (h: PeerHub, quality: QualityPreset, fps: number) => {
    markEntered(app);
    currentQuality = quality;
    currentFps = fps;
    try {
      await startCapture({ width: quality.width, height: quality.height, frameRate: fps });
    } catch (err) {
      console.error("getDisplayMedia failed:", err);
      setStatus(app, "captura de tela negada — recarregue para tentar de novo");
      return;
    }
    if (getActiveStream()!.getAudioTracks().length === 0) {
      setStatus(app, "compartilhando (sem áudio do sistema)");
    }
    setSwitchSourceVisible(app, true, () => void switchSource());
    selfSharing = true;
    signaling.startSharing();
    updateEmptyState();
    const s = getActiveStream();
    // peerInfo, not the peer list captured when the setup gate was
    // rendered -- someone who joined while the picker was still open would
    // otherwise never get an offer.
    if (s) for (const id of peerInfo.keys()) void h.offer(id, s);
  };

  signaling.on("room-joined", (m) => {
    selfIsOwner = m.isOwner;
    // Re-entrant: a re-join must not orphan the previous hub's peer connections.
    hub?.closeAll();
    const h = makeHub(m.iceServers);
    hub = h;
    setStatus(app, m.isOwner ? "dono da sala — conectado" : "conectado");

    peerInfo.clear();
    for (const p of m.peers) peerInfo.set(p.id, { isOwner: p.isOwner, sharing: p.sharing, username: p.username });
    updateViewerCount();
    // Fresh hub, no tiles yet -- re-evaluate from scratch rather than
    // carrying over stale state from before the (re)join.
    streaming = false;
    selfSharing = false;
    retryScheduler.clear();
    syncSharingIds();
    updateEmptyState();

    if (!m.isOwner) {
      markEntered(app);
      return;
    }
    if (getActiveStream()) {
      // Already sharing (e.g. a reconnect mid-share) -- re-offer and
      // re-announce, no need to ask for quality/fps again.
      markEntered(app);
      setSwitchSourceVisible(app, true, () => void switchSource());
      selfSharing = true;
      signaling.startSharing();
      updateEmptyState();
      const s = getActiveStream()!;
      for (const p of m.peers) void h.offer(p.id, s);
      return;
    }
    // Room's creator, not yet sharing: let them pick quality/fps before the
    // browser's capture-source picker opens -- same UX as always (spec 3's
    // web/ scope keeps this flow exactly as it is today, just rewired onto
    // the new start-sharing signal underneath).
    renderHostSetup(app, { onStart: (quality, fps) => void beginSharing(h, quality, fps) });
  });

  signaling.on("peer-joined", (m: PeerInfo) => {
    peerInfo.set(m.id, { isOwner: m.isOwner, sharing: m.sharing, username: m.username });
    updateViewerCount();
    syncSharingIds();
    updateEmptyState();
    const s = getActiveStream();
    if (selfSharing && s) void hub!.offer(m.id, s);
  });

  signaling.on("peer-sharing", (m) => {
    const info = peerInfo.get(m.id);
    if (info) info.sharing = true;
    syncSharingIds();
    updateEmptyState();
    // The sharer offers to everyone already in the room on their end; this
    // client just waits for that offer (via onTrack/signal) like any other
    // negotiation -- nothing to actively do here besides bookkeeping.
  });

  signaling.on("peer-stopped-sharing", (m) => {
    const info = peerInfo.get(m.id);
    if (info) info.sharing = false;
    removeSharingTile(m.id);
    syncSharingIds();
    updateEmptyState();
  });

  signaling.on("signal", (m) => {
    const data = m.data as any;
    if (data?.renegotiate && selfSharing) {
      hub!.reset(m.from);
      const s = getActiveStream();
      if (s) void hub!.offer(m.from, s);
      return;
    }
    void hub!.accept(m.from, data);
  });

  signaling.on("peer-left", (m) => {
    peerInfo.delete(m.id);
    updateViewerCount();
    removeSharingTile(m.id);
    syncSharingIds();
    updateEmptyState();
  });

  signaling.on("error-msg", (m) => {
    if (m.code === "password-required" || m.code === "password-incorrect") {
      renderPasswordPrompt(
        app,
        {
          onSubmit: (password) => {
            currentPassword = password;
            signaling.joinRoom(slug, password, username);
          },
        },
        m.code === "password-incorrect" ? "senha incorreta" : undefined,
      );
      return;
    }
    setStatus(app, `erro: ${m.message}`);
  });

  // socket.io fires BOTH "connect" and the manager's "reconnect" for one
  // reconnection — only "connect" re-joins, or the room-joined handler would run
  // twice (second capture prompt, orphaned hub).
  signaling.onConnect(() => signaling.joinRoom(slug, currentPassword, username));
  signaling.onReconnect(() => setStatus(app, "reconectado"));
  signaling.connect();

  window.addEventListener("beforeunload", () => {
    if (selfSharing) stopCapture();
    signaling.disconnect();
  });
}

function route(): void {
  const slug = parseRoom(location.pathname);
  if (!slug) {
    renderLanding(app, {
      onCreate: (password) => go(`/room/${genSlug()}`, password),
      onJoin: (s) => go(`/room/${s}`),
    });
    return;
  }
  // See go() -- password travels in the hash fragment, not the query string.
  const password = new URLSearchParams(location.hash.replace(/^#/, "")).get("pwd") ?? undefined;
  renderRoomShell(app, slug, {
    onEnter: (username) => {
      const trimmed = username.trim();
      saveUsername(trimmed);
      enterRoom(slug, password, trimmed || undefined);
    },
  });
}

window.addEventListener("popstate", route);
route();
```

- [ ] **Step 7: Wire the username field's pre-fill**

Modify `route()`'s call to `renderRoomShell` (already shown above) is enough for the *submit* side; the *pre-fill* needs one more line inside `renderRoomShell` itself (Step 5's version doesn't pre-fill yet). Modify `web/src/ui.ts`'s `renderRoomShell` to import and use `getSavedUsername`:

```typescript
import { getSavedUsername } from "./username.js";
```

(add near the top of `ui.ts`, alongside the existing `quality.js` import) and change the username `<input>` line inside the template to:

```html
        <label>seu nome (opcional) <input id="username-input" placeholder="Anônimo" value="${getSavedUsername()}" autocomplete="off" /></label>
```

- [ ] **Step 8: Run the full `web/` suite and typecheck**

Run: `cd web && npm test && npx tsc --noEmit -p tsconfig.json`
Expected: all test files green (including the 3 new `username.test.ts` cases), typecheck clean (confirms Task 3's dangling `main.ts` errors are now resolved).

- [ ] **Step 9: Commit**

```bash
git add web/src/username.ts web/test/username.test.ts web/src/ui.ts web/src/main.ts
git commit -m "feat(web): username field + dynamic multi-presenter viewer -- sharing can start/stop at any time, not just at join"
```

---

## Fase C — Desktop: participante completo (a maior parte deste plano)

A partir daqui o desktop deixa de assumir "eu só compartilho" -- ele também recebe stream
de qualquer outro peer que estiver compartilhando. Como WebRTC já é bidirecional numa única
`RTCPeerConnection` por par de peers, a saúde da minha conexão COM alguém e o stream QUE ELE
me manda são dois aspectos da mesma conexão -- por isso o estado de "viewer" (saúde/rtt/fps)
e o de "presenter remoto" (stream/username/sharing) se fundem numa única entrada por peer
(`RemotePeer`), em vez de dois mapas paralelos que precisariam ser sincronizados entre si.

### Task 5: `store.ts` — `roomPhase`/`sharingPhase`, `RemotePeer` unificado

**Files:**
- Modify: `desktop/renderer/state/store.ts`
- Test: `desktop/test/store.test.ts`

**Interfaces:**
- Consumes: `ConnectionMetrics` from `web/src/rtc.ts` (unchanged), `ViewerHealth` from `desktop/renderer/lib/viewer-health.ts` (unchanged).
- Produces: `AppState` with `roomPhase: RoomPhase`, `sharingPhase: SharingPhase` (replacing the old single `phase: Phase`), `isOwner: boolean`, `username: string`, `peers: ReadonlyMap<string, RemotePeer>` (replacing `viewers: ReadonlyMap<string, ViewerEntry>`). `RemotePeer { isOwner: boolean; sharing: boolean; username: string; state: RTCPeerConnectionState; metrics: ConnectionMetrics; health: ViewerHealth; stream: MediaStream | null }`. `createStore(...)` gains `updatePeer(peerId, patch)`, `removePeer(peerId)`, `clearPeers()` (replacing `updateViewer`/`removeViewer`/`clearViewers`). `worstPeerHealth(peers)` replaces `worstViewerHealth(viewers)`. Tasks 6 (`session.ts`), 7 (Grid/participant list), 8 (`App.tsx`), 10 (`SetupView.tsx`), 11 (`LivePanel.tsx`) all consume this new shape directly.

- [ ] **Step 1: Write the failing tests**

```typescript
// desktop/test/store.test.ts
import { describe, it, expect, vi } from "vitest";
import { createStore, worstPeerHealth, DEFAULT_STATE } from "../renderer/state/store.js";

describe("createStore", () => {
  it("starts from DEFAULT_STATE", () => {
    const store = createStore();
    expect(store.getSnapshot()).toEqual(DEFAULT_STATE);
  });

  it("patch() replaces only the given fields and notifies subscribers", () => {
    const store = createStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.patch({ roomPhase: "in-room", mode: "expanded" });
    expect(store.getSnapshot().roomPhase).toBe("in-room");
    expect(store.getSnapshot().mode).toBe("expanded");
    expect(store.getSnapshot().slug).toBe(DEFAULT_STATE.slug); // untouched
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("patch() produces a new snapshot reference each time", () => {
    const store = createStore();
    const before = store.getSnapshot();
    store.patch({ roomPhase: "in-room" });
    expect(store.getSnapshot()).not.toBe(before);
  });

  it("unsubscribe stops further notifications", () => {
    const store = createStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    unsubscribe();
    store.patch({ roomPhase: "in-room" });
    expect(listener).not.toHaveBeenCalled();
  });

  it("updatePeer() adds a new peer with sensible defaults for omitted fields", () => {
    const store = createStore();
    store.updatePeer("peer-1", { isOwner: true, username: "Ana" });
    const entry = store.getSnapshot().peers.get("peer-1");
    expect(entry).toEqual({
      isOwner: true,
      sharing: false,
      username: "Ana",
      state: "new",
      metrics: { rttMs: null, fps: null, limitation: null },
      health: "connecting",
      stream: null,
    });
  });

  it("updatePeer() merges into an existing entry without dropping other fields", () => {
    const store = createStore();
    store.updatePeer("peer-1", { isOwner: false, username: "Bruno" });
    store.updatePeer("peer-1", { sharing: true, health: "good" });
    const entry = store.getSnapshot().peers.get("peer-1")!;
    expect(entry.username).toBe("Bruno");
    expect(entry.sharing).toBe(true);
    expect(entry.health).toBe("good");
  });

  it("removePeer() drops the entry and is a no-op when absent", () => {
    const store = createStore();
    store.updatePeer("peer-1", {});
    store.removePeer("peer-1");
    expect(store.getSnapshot().peers.has("peer-1")).toBe(false);
    expect(() => store.removePeer("ghost")).not.toThrow();
  });

  it("clearPeers() empties the map", () => {
    const store = createStore();
    store.updatePeer("peer-1", {});
    store.updatePeer("peer-2", {});
    store.clearPeers();
    expect(store.getSnapshot().peers.size).toBe(0);
  });
});

describe("worstPeerHealth", () => {
  it("returns null with no peers", () => {
    expect(worstPeerHealth(new Map())).toBeNull();
  });

  it("returns the single worst health across peers", () => {
    const store = createStore();
    store.updatePeer("a", { health: "good" });
    store.updatePeer("b", { health: "weak" });
    store.updatePeer("c", { health: "connecting" });
    expect(worstPeerHealth(store.getSnapshot().peers)).toBe("weak");
  });
});
```

- [ ] **Step 2: Run it, verify it fails**

Run: `cd desktop && npx vitest run test/store.test.ts`
Expected: FAIL — `AppState` still has `phase`/`viewers`, no `roomPhase`/`peers`/`updatePeer`.

- [ ] **Step 3: Rewrite `store.ts`**

```typescript
// desktop/renderer/state/store.ts
import type { ConnectionMetrics } from "../../../web/src/rtc.js";
import type { ViewerHealth } from "../lib/viewer-health.js";
export type { ViewerHealth } from "../lib/viewer-health.js";

export interface SourceInfo {
  id: string;
  name: string;
  thumbnailDataUrl: string | null;
}

/** One entry per other peer currently in the room. WebRTC is bidirectional
 * on a single RTCPeerConnection per pair, so "how good is my connection to
 * them" (state/metrics/health) and "what are they sending me" (sharing/
 * stream) are two aspects of the same relationship, not two separate ones
 * -- spec 3's design deliberately unifies what used to be a host-only
 * `ViewerEntry` with the new "peer I might be receiving from" concept. */
export interface RemotePeer {
  isOwner: boolean;
  sharing: boolean;
  username: string;
  state: RTCPeerConnectionState;
  metrics: ConnectionMetrics;
  health: ViewerHealth;
  stream: MediaStream | null;
}

/** Presence in the room and my own sharing are independent now (spec 3
 * §6.1) -- entering a room no longer implies, or requires, sharing. */
export type RoomPhase = "not-in-room" | "joining" | "in-room";
export type SharingPhase = "idle" | "starting" | "sharing" | "switching" | "stopping";
export type WindowMode = "setup" | "compact" | "expanded";
export type ConnectionState = "online" | "reconnecting" | "offline";
export type AudioState =
  | { status: "on" }
  | { status: "muted" }
  | { status: "unavailable"; reason: "capture-failed" | "no-app-selected" };

export interface AppState {
  roomPhase: RoomPhase;
  sharingPhase: SharingPhase;
  mode: WindowMode;
  slug: string | null;
  roomName: string | null;
  /** The shareable room URL, only set once the server has confirmed the
   * join -- null before that, non-null from "in-room" onward until
   * leaveRoom(). */
  url: string | null;
  password: string | undefined;
  isOwner: boolean;
  /** Editable every time before joining (spec 3 §5) -- pre-filled from the
   * session's saved value at boot (Task 9's main.tsx), never silently
   * reused without the chance to change it. */
  username: string;
  sources: SourceInfo[];
  selectedSourceId: string | null;
  excludePid: number | null;
  qualityId: string;
  fps: number;
  connection: ConnectionState;
  peers: ReadonlyMap<string, RemotePeer>;
  audio: AudioState;
  alwaysOnTop: boolean;
  error: string | null;
}

export const DEFAULT_STATE: AppState = {
  roomPhase: "not-in-room",
  sharingPhase: "idle",
  mode: "setup",
  slug: null,
  roomName: null,
  url: null,
  password: undefined,
  isOwner: false,
  username: "",
  sources: [],
  selectedSourceId: null,
  excludePid: null,
  qualityId: "1080p",
  fps: 30,
  connection: "offline",
  peers: new Map(),
  audio: { status: "unavailable", reason: "no-app-selected" },
  alwaysOnTop: false,
  error: null,
};

const EMPTY_METRICS: ConnectionMetrics = { rttMs: null, fps: null, limitation: null };
const EMPTY_PEER: Omit<RemotePeer, "isOwner" | "sharing" | "username"> = {
  state: "new",
  metrics: EMPTY_METRICS,
  health: "connecting",
  stream: null,
};

type Listener = () => void;

export function createStore(initial: AppState = DEFAULT_STATE) {
  let state = initial;
  const listeners = new Set<Listener>();

  function getSnapshot(): AppState {
    return state;
  }

  function subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function notify(): void {
    for (const listener of listeners) listener();
  }

  function patch(update: Partial<AppState>): void {
    state = { ...state, ...update };
    notify();
  }

  function updatePeer(peerId: string, entryPatch: Partial<RemotePeer>): void {
    const existing = state.peers.get(peerId);
    const next: RemotePeer = {
      isOwner: entryPatch.isOwner ?? existing?.isOwner ?? false,
      sharing: entryPatch.sharing ?? existing?.sharing ?? false,
      username: entryPatch.username ?? existing?.username ?? "Anônimo",
      state: entryPatch.state ?? existing?.state ?? EMPTY_PEER.state,
      metrics: entryPatch.metrics ?? existing?.metrics ?? EMPTY_PEER.metrics,
      health: entryPatch.health ?? existing?.health ?? EMPTY_PEER.health,
      stream: entryPatch.stream !== undefined ? entryPatch.stream : (existing?.stream ?? null),
    };
    const peers = new Map(state.peers);
    peers.set(peerId, next);
    patch({ peers });
  }

  function removePeer(peerId: string): void {
    if (!state.peers.has(peerId)) return;
    const peers = new Map(state.peers);
    peers.delete(peerId);
    patch({ peers });
  }

  function clearPeers(): void {
    if (state.peers.size === 0) return;
    patch({ peers: new Map() });
  }

  return { getSnapshot, subscribe, patch, updatePeer, removePeer, clearPeers };
}

export type Store = ReturnType<typeof createStore>;

const HEALTH_RANK: Record<ViewerHealth, number> = { good: 0, connecting: 1, weak: 2, bad: 3 };

/** The single worst health across every current peer, or null with none
 * connected -- drives the compact panel's one-line summary. */
export function worstPeerHealth(peers: ReadonlyMap<string, RemotePeer>): ViewerHealth | null {
  let worst: ViewerHealth | null = null;
  for (const { health } of peers.values()) {
    if (worst === null || HEALTH_RANK[health] > HEALTH_RANK[worst]) worst = health;
  }
  return worst;
}
```

- [ ] **Step 4: Run the tests, verify they pass**

Run: `cd desktop && npx vitest run test/store.test.ts`
Expected: PASS (10 tests).

- [ ] **Step 5: Commit**

```bash
git add desktop/renderer/state/store.ts desktop/test/store.test.ts
git commit -m "feat(desktop): split AppState.phase into roomPhase/sharingPhase, unify viewer+remote-presenter tracking into RemotePeer"
```

---

### Task 6: `session.ts` — desktop vira participante completo (envia e recebe)

**Files:**
- Modify: `desktop/renderer/services/session.ts`
- Modify: `desktop/renderer/harness/index.ts` (one line — its `__vsblRtc.offerStreamToAllPeers` calls the method this task renames)

**Interfaces:**
- Consumes: `Signaling` (Task 3) — `joinRoom(slug, password?, username?)`, `startSharing()`, `stopSharing()`, `on("peer-sharing"/"peer-stopped-sharing"/...)`. `Store`/`RemotePeer` (Task 5).
- Produces: `SessionApi` — `ensureLocalRoom(): string`; `joinRoom(slug, password?, username?, expectExisting?): Promise<RoomReadyInfo>`; `connect(password?, username?): Promise<RoomReadyInfo>`; `startSharing(stream: MediaStream): void` (renames `offerStreamToAllPeers`, now also emits the live wire signal); `stopSharing(): void` (same name as before, now also emits the wire signal and no longer tears down every peer connection); `replaceVideoTrack(track): Promise<void>`; `leaveRoom(): void`. Task 8 (`App.tsx`) is the only consumer besides the harness fix above.

**A key design point carried into this task:** WebRTC is bidirectional on one `RTCPeerConnection` per peer pair, so a desktop instance can simultaneously be sending its own share to peer X and receiving peer X's share, over the *same* connection. Because of that, stopping my own sharing must never close a connection that's also carrying someone else's inbound stream to me — this task doesn't close any connection when I stop sharing, or when another peer's `peer-stopped-sharing` arrives; it only clears that peer's `stream`/`sharing` in the store, which is what makes the grid (Task 7) stop rendering them. Connections are only closed at room-level boundaries: a peer actually leaving, a broken connection needing a retry, or leaving the room myself.

No dedicated test file exists for this file today (this repo's established pattern -- it's WebRTC/socket.io orchestration, verified indirectly through `App.test.tsx`'s mocked `SessionApi`, same as before this spec). Verify via the whole-suite run and typecheck in Step 2.

- [ ] **Step 1: Rewrite `session.ts`**

```typescript
// desktop/renderer/services/session.ts
import { Signaling } from "../../../web/src/signaling.js";
import { PeerHub, RetryScheduler } from "../../../web/src/rtc.js";
import { genSlug, buildRTCConfiguration } from "../../../web/src/ice.js";
import { roomIdentity } from "../../../web/src/brand/room-identity.js";
import type { IceServer, PeerInfo } from "../../../web/src/protocol.js";
import { viewerHealth } from "../lib/viewer-health.js";
import type { Store } from "../state/store.js";

// The real deployed vsbl site (see DEPLOY.md) -- Caddy serves the web app
// and proxies /socket.io on the same origin, so one URL covers both
// signaling and the shareable viewer link.
const SIGNALING_URL = "https://vmi3248034.contaboserver.net";
const ROOM_BASE_URL = "https://vmi3248034.contaboserver.net";
const JOIN_TIMEOUT_MS = 10_000;

function applyAccentColor(color: ReturnType<typeof roomIdentity>["color"]): void {
  document.documentElement.style.setProperty("--accent", `var(--room-${color})`);
}

export interface RoomReadyInfo {
  slug: string;
  url: string;
}

export interface SessionApi {
  /** Generates a local slug (idempotent) and reflects its name/color into
   * the store, without connecting to anything -- the room name shows in
   * the setup view before "Ir ao vivo" is clicked. */
  ensureLocalRoom(): string;
  /** Connects and joins an explicit slug (creating the room if it's new),
   * resolving once room-joined confirms. Rejects after JOIN_TIMEOUT_MS, on
   * error-msg, or (when expectExisting is true) if the server reports the
   * room was just created -- meaning no room with that slug existed, so
   * this wasn't really a join at all ("Entrar com um link" sets this to
   * distinguish "joined an existing room" from "typo'd a link and silently
   * created an empty one"). */
  joinRoom(slug: string, password?: string, username?: string, expectExisting?: boolean): Promise<RoomReadyInfo>;
  /** connect() is joinRoom() under ensureLocalRoom()'s locally-generated
   * slug -- what "Ir ao vivo" calls when creating a fresh room. */
  connect(password?: string, username?: string): Promise<RoomReadyInfo>;
  /** Announces this peer is presenting now (spec 3 §2/§3: a live toggle,
   * not a join-time role) and offers the given stream to every peer
   * currently in the room. */
  startSharing(stream: MediaStream): void;
  /** Announces this peer stopped presenting. Does NOT leave the room and
   * does NOT close any peer connection -- a connection that's also
   * carrying an inbound stream from someone else must survive this. */
  stopSharing(): void;
  replaceVideoTrack(track: MediaStreamTrack): Promise<void>;
  leaveRoom(): void;
}

export function createSession(store: Store, clientId: string): SessionApi {
  let signaling: Signaling | null = null;
  let hub: PeerHub | null = null;
  let currentStream: MediaStream | null = null;
  let currentSlug: string | null = null;
  let currentPassword: string | undefined;
  let selfSharing = false;

  function reconnect(peerId: string): void {
    hub?.reset(peerId);
    if (currentStream && selfSharing) void hub?.offer(peerId, currentStream);
    else signaling?.signal(peerId, { renegotiate: true });
  }
  const retryScheduler = new RetryScheduler(reconnect);

  // navigator.onLine only ever flips the store to/from "offline" -- the
  // signaling handlers below (onConnect/onReconnect/onDisconnect/
  // onConnectError) own every other transition, so a real socket outage
  // while the OS still reports a live network correctly shows
  // "reconnecting", not "offline".
  window.addEventListener("offline", () => store.patch({ connection: "offline" }));
  window.addEventListener("online", () => {
    if (store.getSnapshot().connection === "offline") store.patch({ connection: "reconnecting" });
  });

  let windowVisible = true;
  window.vsblDesktop.onVisibilityChange((visible) => {
    windowVisible = visible;
  });

  function makeHub(iceServers: IceServer[]): PeerHub {
    return new PeerHub(buildRTCConfiguration(iceServers), (to, data) => signaling!.signal(to, data), {
      onTrack: (peerId, stream) => {
        // This peer is now known to be sending a real stream -- render it.
        // `sharing: true` here is a safety net in case the track somehow
        // arrives before the peer-sharing announcement is processed; the
        // normal path already sets it from that event.
        store.updatePeer(peerId, { stream, sharing: true });
      },
      onState: (peerId, state) => {
        const existing = store.getSnapshot().peers.get(peerId);
        const metrics = existing?.metrics ?? { rttMs: null, fps: null, limitation: null };
        store.updatePeer(peerId, {
          state,
          metrics,
          health: viewerHealth({
            state,
            rttMs: metrics.rttMs,
            fps: metrics.fps,
            targetFps: store.getSnapshot().fps,
            limitation: metrics.limitation,
          }),
        });
        if (state === "connected") {
          retryScheduler.recovered(peerId);
          return;
        }
        // Same "connecting"/"new" exclusion as web/src/main.ts's onState --
        // those are ordinary steps on the way to "connected", not a lost
        // connection.
        if (state !== "disconnected" && state !== "failed" && state !== "closed") return;
        // A genuinely broken connection is useless in either direction --
        // close and retry regardless of who was sending what over it.
        store.updatePeer(peerId, { stream: null });
        hub?.close(peerId);
        retryScheduler.lost(peerId);
      },
      onMetrics: (peerId, metrics) => {
        if (!windowVisible) return;
        const state = store.getSnapshot().peers.get(peerId)?.state ?? "new";
        store.updatePeer(peerId, {
          metrics,
          health: viewerHealth({
            state,
            rttMs: metrics.rttMs,
            fps: metrics.fps,
            targetFps: store.getSnapshot().fps,
            limitation: metrics.limitation,
          }),
        });
      },
    });
  }

  function roomUrl(slug: string, password?: string): string {
    return password
      ? `${ROOM_BASE_URL}/room/${slug}#pwd=${encodeURIComponent(password)}`
      : `${ROOM_BASE_URL}/room/${slug}`;
  }

  function ensureLocalRoom(): string {
    if (currentSlug) return currentSlug;
    currentSlug = genSlug();
    const identity = roomIdentity(currentSlug);
    store.patch({ slug: currentSlug, roomName: identity.name });
    applyAccentColor(identity.color);
    return currentSlug;
  }

  function joinRoom(
    slug: string,
    password?: string,
    username?: string,
    expectExisting = false,
  ): Promise<RoomReadyInfo> {
    currentSlug = slug;
    const identity = roomIdentity(slug);
    store.patch({ slug, roomName: identity.name });
    applyAccentColor(identity.color);
    currentPassword = password;
    signaling = new Signaling(SIGNALING_URL, clientId);
    const s = signaling;

    return new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        s.disconnect();
        if (signaling === s) signaling = null;
        reject(new Error("timed out waiting for room-joined"));
      }, JOIN_TIMEOUT_MS);

      s.on("room-joined", (m) => {
        if (signaling !== s) return;
        if (expectExisting && m.roomCreated) {
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            s.disconnect();
            if (signaling === s) signaling = null;
            reject(new Error("Nenhuma sala com esse link foi encontrada; uma nova foi criada."));
          }
          return;
        }
        hub?.closeAll();
        retryScheduler.clear();
        store.clearPeers();
        hub = makeHub(m.iceServers);
        for (const p of m.peers) {
          store.updatePeer(p.id, { isOwner: p.isOwner, sharing: p.sharing, username: p.username });
        }
        if (selfSharing && currentStream) {
          for (const p of m.peers) void hub.offer(p.id, currentStream);
        }
        store.patch({ connection: "online", url: roomUrl(slug, currentPassword), isOwner: m.isOwner, username: m.username });
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          resolve({ slug, url: roomUrl(slug, currentPassword) });
        }
      });

      s.on("peer-joined", (m: PeerInfo) => {
        if (signaling !== s) return;
        store.updatePeer(m.id, { isOwner: m.isOwner, sharing: m.sharing, username: m.username });
        if (selfSharing && currentStream) void hub?.offer(m.id, currentStream);
      });

      s.on("peer-sharing", (m) => {
        if (signaling !== s) return;
        store.updatePeer(m.id, { sharing: true });
        // The sharer offers to everyone already in the room from their
        // side; this client just waits for that offer via signal/onTrack.
      });

      s.on("peer-stopped-sharing", (m) => {
        if (signaling !== s) return;
        // Clears the tile without touching the underlying connection --
        // see this task's header note on why closing here would be wrong.
        store.updatePeer(m.id, { sharing: false, stream: null });
      });

      s.on("signal", (m) => {
        if (signaling !== s) return;
        const data = m.data as any;
        // A peer whose connection to me dropped asks to renegotiate.
        if (data?.renegotiate && selfSharing && currentStream) {
          hub?.reset(m.from);
          void hub?.offer(m.from, currentStream);
          return;
        }
        void hub?.accept(m.from, data);
      });

      s.on("peer-left", (m) => {
        if (signaling !== s) return;
        store.removePeer(m.id);
        hub?.close(m.id);
        retryScheduler.stop(m.id);
      });

      s.on("error-msg", (m) => {
        if (signaling !== s) return;
        store.patch({ error: m.message });
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          s.disconnect();
          if (signaling === s) signaling = null;
          reject(new Error(m.message));
        }
      });

      s.onConnect(() => s.joinRoom(slug, currentPassword, username));
      s.onReconnect(() => store.patch({ connection: "online" }));
      s.onDisconnect(() => store.patch({ connection: "reconnecting" }));
      s.onConnectError(() => store.patch({ connection: "reconnecting" }));
      s.connect();
    });
  }

  function startSharing(stream: MediaStream): void {
    currentStream = stream;
    selfSharing = true;
    signaling?.startSharing();
    for (const id of store.getSnapshot().peers.keys()) void hub?.offer(id, stream);
  }

  async function replaceVideoTrack(newTrack: MediaStreamTrack): Promise<void> {
    if (!hub) return;
    await hub.replaceVideoTrack(newTrack);
    if (currentStream) {
      const oldTrack = currentStream.getVideoTracks()[0];
      if (oldTrack) currentStream.removeTrack(oldTrack);
      currentStream.addTrack(newTrack);
    }
  }

  function stopSharing(): void {
    signaling?.stopSharing();
    selfSharing = false;
    currentStream = null;
    // Deliberately does not touch `hub` -- a connection to a peer who is
    // also sending *me* a stream must survive this (see this task's header
    // note). Connections are only closed at room-level boundaries.
  }

  function leaveRoom(): void {
    hub?.closeAll();
    retryScheduler.clear();
    store.clearPeers();
    hub = null;
    signaling?.disconnect();
    signaling = null;
    currentStream = null;
    currentSlug = null;
    selfSharing = false;
    store.patch({ slug: null, roomName: null, url: null, connection: "offline", isOwner: false });
  }

  function connect(password?: string, username?: string): Promise<RoomReadyInfo> {
    return joinRoom(ensureLocalRoom(), password, username);
  }

  return { ensureLocalRoom, joinRoom, connect, startSharing, stopSharing, replaceVideoTrack, leaveRoom };
}
```

- [ ] **Step 2: Fix the one other caller of the renamed method**

`desktop/renderer/harness/index.ts`'s `__vsblRtc` test-harness object (exposed on `window` for the E2E scripts in `desktop/main/index.js`, which Task 14 removes) also calls the now-gone `session.offerStreamToAllPeers(stream)`. Modify its one line:

```typescript
    offerStreamToAllPeers: (stream: MediaStream) => session.offerStreamToAllPeers(stream),
```

to:

```typescript
    startSharing: (stream: MediaStream) => session.startSharing(stream),
```

(Leave everything else in this file untouched -- Task 14 removes the parts of it that only existed to support the E2E scripts being deleted there; this step exists only so the workspace typechecks cleanly right now, without waiting for that later cleanup.)

- [ ] **Step 3: Confirm the workspace state (App.tsx isn't updated until Task 8 -- expect exactly that one file's errors)**

Run: `cd desktop && npx tsc --noEmit -p tsconfig.json`
Expected: FAIL — only in `App.tsx`, which still calls `session.offerStreamToAllPeers(...)` (removed) and reads `store.viewers`/`phase` (renamed in Task 5). This is expected; Task 8 fixes `App.tsx`. `harness/index.ts` must NOT appear in the error output after Step 2.

- [ ] **Step 4: Commit**

```bash
git add desktop/renderer/services/session.ts desktop/renderer/harness/index.ts
git commit -m "feat(desktop): session.ts sends and receives -- sharing is a live toggle, connections survive stopping your own share"
```

---

### Task 7: `Grid.tsx` (novo) + `ViewerList.tsx` — quem está compartilhando + lista de participantes

**Files:**
- Create: `desktop/renderer/views/Grid.tsx`
- Test: `desktop/test/Grid.test.tsx`
- Modify: `desktop/renderer/views/ViewerList.tsx`
- Modify: `desktop/test/views.test.tsx` (the `ViewerList` block only)
- Modify: `desktop/renderer/app.css`

**Interfaces:**
- Consumes: `RemotePeer` (Task 5).
- Produces: `Grid({ peers, selfStream, selfUsername }): JSX.Element` — renders one tile per peer with a non-null `stream`, plus an optional self-tile when `selfStream` is given (so the sharer sees their own preview in the same grid, not a separate element). `ViewerList({ peers }: { peers: ReadonlyMap<string, RemotePeer> })` (renamed prop, was `viewers: ReadonlyMap<string, ViewerEntry>`) — now shows username, an owner marker, and a live-sharing badge alongside the existing rtt/fps/health. Task 10 (`LivePanel.tsx`) is the consumer of both.

- [ ] **Step 1: Write the failing test for `Grid`**

```typescript
// desktop/test/Grid.test.tsx
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { Grid } from "../renderer/views/Grid.js";
import type { RemotePeer } from "../renderer/state/store.js";

function fakePeer(overrides: Partial<RemotePeer> = {}): RemotePeer {
  return {
    isOwner: false,
    sharing: false,
    username: "Anônimo",
    state: "new",
    metrics: { rttMs: null, fps: null, limitation: null },
    health: "connecting",
    stream: null,
    ...overrides,
  };
}

describe("Grid", () => {
  it("shows an empty message when nobody is sharing and I'm not either", () => {
    render(<Grid peers={new Map()} selfStream={null} selfUsername="" />);
    expect(screen.getByText("Ninguém está compartilhando a tela ainda.")).toBeInTheDocument();
  });

  it("renders one tile per peer with a stream, labeled with their username", () => {
    const stream = {} as MediaStream;
    const peers = new Map([
      ["peer-1", fakePeer({ username: "Ana", sharing: true, stream })],
      ["peer-2", fakePeer({ username: "Bruno", sharing: false, stream: null })], // not sharing -- no tile
    ]);
    render(<Grid peers={peers} selfStream={null} selfUsername="" />);
    expect(screen.getByText("Ana")).toBeInTheDocument();
    expect(screen.queryByText("Bruno")).not.toBeInTheDocument();
    expect(document.querySelectorAll(".grid-tile")).toHaveLength(1);
  });

  it("includes my own tile, marked as me, when I'm sharing", () => {
    const stream = {} as MediaStream;
    render(<Grid peers={new Map()} selfStream={stream} selfUsername="Ana" />);
    expect(screen.getByText("Ana (você)")).toBeInTheDocument();
    expect(document.querySelectorAll(".grid-tile")).toHaveLength(1);
  });

  it("falls back to Anônimo for my own tile label when I have no username set", () => {
    const stream = {} as MediaStream;
    render(<Grid peers={new Map()} selfStream={stream} selfUsername="" />);
    expect(screen.getByText("Anônimo (você)")).toBeInTheDocument();
  });
});
```

- [ ] **Step 2: Run it, verify it fails**

Run: `cd desktop && npx vitest run test/Grid.test.tsx`
Expected: FAIL — `Cannot find module '../renderer/views/Grid.js'`.

- [ ] **Step 3: Write `Grid.tsx`**

```tsx
// desktop/renderer/views/Grid.tsx
import { useEffect, useRef } from "react";
import type { RemotePeer } from "../state/store.js";

function GridTile({ id, stream, username }: { id: string; stream: MediaStream; username: string }): JSX.Element {
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (videoRef.current) videoRef.current.srcObject = stream;
  }, [stream]);
  return (
    <div className="grid-tile" data-peer={id}>
      <video ref={videoRef} autoPlay playsInline muted={id === "self"} />
      <span className="grid-tile__username">{username}</span>
    </div>
  );
}

export function Grid({
  peers,
  selfStream,
  selfUsername,
}: {
  peers: ReadonlyMap<string, RemotePeer>;
  /** My own active capture, if I'm currently sharing -- shown as one more
   * tile in the same grid rather than a separate preview element, so
   * watching myself and watching everyone else feels like the same thing. */
  selfStream: MediaStream | null;
  selfUsername: string;
}): JSX.Element {
  const sharingPeers = [...peers.entries()].filter(([, p]) => p.stream !== null);
  if (sharingPeers.length === 0 && !selfStream) {
    return <p className="grid grid--empty">Ninguém está compartilhando a tela ainda.</p>;
  }
  return (
    <div className="grid">
      {selfStream && <GridTile id="self" stream={selfStream} username={`${selfUsername || "Anônimo"} (você)`} />}
      {sharingPeers.map(([id, peer]) => (
        <GridTile key={id} id={id} stream={peer.stream!} username={peer.username} />
      ))}
    </div>
  );
}
```

- [ ] **Step 4: Run the test, verify it passes**

Run: `cd desktop && npx vitest run test/Grid.test.tsx`
Expected: PASS (4 tests).

- [ ] **Step 5: Rewrite `ViewerList.tsx`**

```tsx
// desktop/renderer/views/ViewerList.tsx
import { peerColor } from "../../../web/src/brand/room-identity.js";
import type { RemotePeer, ViewerHealth } from "../state/store.js";

const HEALTH_LABEL: Record<ViewerHealth, string> = {
  connecting: "conectando",
  good: "boa",
  weak: "fraca",
  bad: "ruim",
};

export function ViewerList({ peers }: { peers: ReadonlyMap<string, RemotePeer> }): JSX.Element {
  if (peers.size === 0) {
    return <p className="viewer-list viewer-list--empty">Ninguém mais na sala ainda.</p>;
  }
  return (
    <ul className="viewer-list">
      {[...peers.entries()].map(([peerId, peer]) => (
        <li key={peerId} className={`viewer-list__row viewer-list__row--${peer.health}`}>
          <span className="viewer-list__dot" style={{ background: `var(--room-${peerColor(peerId)})` }} aria-hidden="true" />
          <span className="viewer-list__username">
            {peer.username}
            {peer.isOwner ? " · dono" : ""}
          </span>
          {peer.sharing && (
            <span className="viewer-list__sharing" title="compartilhando agora" aria-label="compartilhando agora">
              🔴
            </span>
          )}
          <span className="viewer-list__rtt">{peer.metrics.rttMs === null ? "--" : `${peer.metrics.rttMs}ms`}</span>
          <span className="viewer-list__fps">{peer.metrics.fps === null ? "--" : `${peer.metrics.fps}fps`}</span>
          <span className="viewer-list__health">{HEALTH_LABEL[peer.health]}</span>
        </li>
      ))}
    </ul>
  );
}
```

- [ ] **Step 6: Update `views.test.tsx`'s `ViewerList` block**

Modify `desktop/test/views.test.tsx:70-85` (the whole `describe("ViewerList", ...)` block):

```typescript
describe("ViewerList", () => {
  it("shows an empty message with no peers", () => {
    render(<ViewerList peers={new Map()} />);
    expect(screen.getByText("Ninguém mais na sala ainda.")).toBeInTheDocument();
  });

  it("lists username, owner marker, sharing badge, rtt, fps, and health per peer", () => {
    const peers = new Map([
      [
        "peer-1",
        {
          isOwner: true,
          sharing: true,
          username: "Ana",
          state: "connected" as const,
          metrics: { rttMs: 24, fps: 30, limitation: null },
          health: "good" as const,
          stream: null,
        },
      ],
    ]);
    render(<ViewerList peers={peers} />);
    expect(screen.getByText(/Ana/)).toBeInTheDocument();
    expect(screen.getByText(/dono/)).toBeInTheDocument();
    expect(screen.getByLabelText("compartilhando agora")).toBeInTheDocument();
    expect(screen.getByText("24ms")).toBeInTheDocument();
    expect(screen.getByText("30fps")).toBeInTheDocument();
    expect(screen.getByText("boa")).toBeInTheDocument();
  });

  it("does not show the sharing badge for a peer who isn't sharing", () => {
    const peers = new Map([
      [
        "peer-1",
        {
          isOwner: false,
          sharing: false,
          username: "Bruno",
          state: "connected" as const,
          metrics: { rttMs: 24, fps: 30, limitation: null },
          health: "good" as const,
          stream: null,
        },
      ],
    ]);
    render(<ViewerList peers={peers} />);
    expect(screen.queryByLabelText("compartilhando agora")).not.toBeInTheDocument();
  });
});
```

Also modify `desktop/test/views.test.tsx:7` (the import line) — no change needed, `ViewerList` is already imported by name.

- [ ] **Step 7: Add CSS for the new elements**

Modify `desktop/renderer/app.css` — add right after the existing `.viewer-list__health` rules (before the `/* ---------- LivePanel ---------- */` comment):

```css
.viewer-list__username { flex: 2; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); }
.viewer-list__sharing { flex-shrink: 0; font-size: .7rem; }

/* ---------- Grid (everyone currently sharing, expanded mode only) ---------- */

.grid {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  grid-auto-rows: minmax(120px, 1fr);
  gap: 8px;
  padding: 8px;
  overflow-y: auto;
  background: #000;
}
.grid--empty {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--muted);
  font-size: .85rem;
  text-align: center;
  padding: 24px;
}
.grid-tile {
  position: relative;
  background: #000;
  border-radius: 8px;
  overflow: hidden;
  min-height: 0;
}
.grid-tile video {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
}
.grid-tile__username {
  position: absolute;
  left: 6px;
  bottom: 6px;
  padding: 2px 8px;
  border-radius: 6px;
  background: rgba(0, 0, 0, .6);
  color: var(--text);
  font-size: .75rem;
}
```

- [ ] **Step 8: Run the tests, verify they pass**

Run: `cd desktop && npx vitest run test/Grid.test.tsx test/views.test.tsx`
Expected: PASS (4 + 2 StatusChip/RoomChip/AudioMeter tests unchanged + 3 new ViewerList tests = matches the file's full count).

- [ ] **Step 9: Commit**

```bash
git add desktop/renderer/views/Grid.tsx desktop/test/Grid.test.tsx desktop/renderer/views/ViewerList.tsx desktop/test/views.test.tsx desktop/renderer/app.css
git commit -m "feat(desktop): Grid component for everyone currently sharing; ViewerList gains username/owner/sharing badge"
```

---

### Task 8: `App.tsx` + `SetupView.tsx` — separar "entrar na sala" de "escolher fonte"

**Files:**
- Modify: `desktop/renderer/app/App.tsx` (full rewrite)
- Modify: `desktop/renderer/views/SetupView.tsx` (full rewrite)
- Modify: `desktop/test/App.test.tsx` (full rewrite)
- Modify: `desktop/test/SetupView.test.tsx` (full rewrite)
- Modify: `desktop/renderer/app.css`

**Interfaces:**
- Consumes: `SessionApi` (Task 6) — `joinRoom(slug, password?, username?, expectExisting?)`, `connect(password?, username?)`, `startSharing(stream)`, `stopSharing()`, `replaceVideoTrack`, `leaveRoom`, `ensureLocalRoom`. `Store`/`AppState` (Task 5) — `roomPhase`/`sharingPhase` as two independent axes.
- Produces: `SetupView`'s new `mode: "entry" | "pick-source"` prop and `onSubmitEntry`/`onSubmitSource` callbacks — the entry point for everything else in this repo that renders it (only `App.tsx`). This is the biggest behavioral fork in the whole plan: joining a room and sharing a screen become two independent actions instead of one combined "Ir ao vivo".

**The flow, end to end:** `roomPhase === "not-in-room"` shows `SetupView` in `"entry"` mode — room panel (create/join-by-link) + username, no source picker, submitting just joins the room and lands in `expanded` (watching), `sharingPhase` staying `"idle"`. From there, `LivePanel` (Task 11) offers a single "Compartilhar tela" / "Trocar tela" action (same handler, different label depending on whether a share is already active) that flips `sharingPhase` to `"switching"` and shows `SetupView` again, now in `"pick-source"` mode -- source picker only, no room panel. Submitting there either starts the very first share (`sharingPhase` was `"idle"`) or swaps the source of an already-live one (`sharingPhase` was `"sharing"`) -- `capture.getActiveStream() !== null` is what tells the handler which case it is, since both land on the identical `"switching"` state. Stopping a share returns to `"idle"`/`expanded` (still in the room, still watching) instead of leaving; leaving the room is its own explicit action.

- [ ] **Step 1: Write the failing tests**

```typescript
// desktop/test/SetupView.test.tsx
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { createStore } from "../renderer/state/store.js";
import { SetupView } from "../renderer/views/SetupView.js";

beforeEach(() => {
  (window as any).vsblDesktop = {
    listSources: vi.fn().mockResolvedValue([
      { id: "screen:0", name: "Tela inteira", thumbnailDataUrl: null },
      { id: "window:1", name: "Bloco de Notas", thumbnailDataUrl: null },
    ]),
    listCommsApps: vi.fn().mockResolvedValue([{ pid: 123, exeName: "Discord.exe" }]),
    copyToClipboard: vi.fn(),
  };
});

describe("SetupView -- entry mode", () => {
  it("shows the room panel and username field, with 'Entrar na sala' always enabled", () => {
    const store = createStore();
    render(<SetupView store={store} mode="entry" onSubmitEntry={() => {}} />);
    expect(screen.getByText("Entrar na sala")).not.toBeDisabled();
    expect(screen.getByLabelText(/seu nome/i)).toBeInTheDocument();
  });

  it("calls onSubmitEntry with the username and no joinSlug when creating a room", () => {
    const store = createStore();
    const onSubmitEntry = vi.fn();
    render(<SetupView store={store} mode="entry" onSubmitEntry={onSubmitEntry} />);
    fireEvent.change(screen.getByLabelText(/seu nome/i), { target: { value: "Ana" } });
    fireEvent.click(screen.getByText("Entrar na sala"));
    expect(onSubmitEntry).toHaveBeenCalledWith("Ana", undefined, undefined);
  });

  it("extracts the slug when entering by link", () => {
    const store = createStore();
    const onSubmitEntry = vi.fn();
    render(<SetupView store={store} mode="entry" onSubmitEntry={onSubmitEntry} />);
    fireEvent.click(screen.getByText("Entrar com um link"));
    fireEvent.change(screen.getByLabelText(/link ou código/i), {
      target: { value: "https://vmi3248034.contaboserver.net/room/abcdefghijkl" },
    });
    fireEvent.click(screen.getByText("Entrar na sala"));
    expect(onSubmitEntry).toHaveBeenCalledWith("", "abcdefghijkl", undefined);
  });

  it("disables submit in join mode until a link/slug is entered", () => {
    const store = createStore();
    render(<SetupView store={store} mode="entry" onSubmitEntry={() => {}} />);
    fireEvent.click(screen.getByText("Entrar com um link"));
    expect(screen.getByText("Entrar na sala")).toBeDisabled();
  });

  it("does not show the source picker in entry mode", () => {
    const store = createStore();
    render(<SetupView store={store} mode="entry" onSubmitEntry={() => {}} />);
    expect(screen.queryByText("Tela inteira")).not.toBeInTheDocument();
  });
});

describe("SetupView -- pick-source mode", () => {
  it("shows the source picker and disables submit until a source is selected", async () => {
    const store = createStore();
    render(<SetupView store={store} mode="pick-source" onSubmitSource={() => {}} submitLabel="Compartilhar" />);
    expect(screen.getByText("Compartilhar")).toBeDisabled();
    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    expect(screen.getByText("Compartilhar")).not.toBeDisabled();
  });

  it("does not show the room panel or username field in pick-source mode", () => {
    const store = createStore();
    render(<SetupView store={store} mode="pick-source" onSubmitSource={() => {}} submitLabel="Compartilhar" />);
    expect(screen.queryByLabelText(/seu nome/i)).not.toBeInTheDocument();
    expect(screen.queryByText("Entrar com um link")).not.toBeInTheDocument();
  });

  it("shows a Cancelar button when onCancel is given, and calls it", () => {
    const store = createStore();
    const onCancel = vi.fn();
    render(
      <SetupView store={store} mode="pick-source" onSubmitSource={() => {}} onCancel={onCancel} submitLabel="Confirmar" />,
    );
    fireEvent.click(screen.getByText("Cancelar"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("calls onSubmitSource (no arguments) when a source is selected and submit is clicked", async () => {
    const store = createStore();
    const onSubmitSource = vi.fn();
    render(<SetupView store={store} mode="pick-source" onSubmitSource={onSubmitSource} submitLabel="Compartilhar" />);
    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.click(screen.getByText("Compartilhar"));
    expect(onSubmitSource).toHaveBeenCalledTimes(1);
  });
});
```

```typescript
// desktop/test/App.test.tsx
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { createStore } from "../renderer/state/store.js";
import { App } from "../renderer/app/App.js";
import type { SessionApi } from "../renderer/services/session.js";
import type { CaptureApi } from "../renderer/services/capture.js";

function fakeSession(overrides: Partial<SessionApi> = {}): SessionApi {
  return {
    ensureLocalRoom: vi.fn(() => "abc123"),
    joinRoom: vi.fn().mockResolvedValue({ slug: "abc123", url: "https://example.test/room/abc123" }),
    connect: vi.fn().mockResolvedValue({ slug: "abc123", url: "https://example.test/room/abc123" }),
    startSharing: vi.fn(),
    stopSharing: vi.fn(),
    replaceVideoTrack: vi.fn().mockResolvedValue(undefined),
    leaveRoom: vi.fn(),
    ...overrides,
  };
}

function fakeCapture(overrides: Partial<CaptureApi> = {}): CaptureApi {
  const stream = { getAudioTracks: () => [] } as unknown as MediaStream;
  return {
    startShare: vi.fn().mockResolvedValue(stream),
    switchSource: vi.fn().mockResolvedValue(undefined),
    stopShare: vi.fn(),
    getActiveStream: () => null,
    setMuted: vi.fn(),
    getAudioLevelRef: () => ({ current: { rms: 0, peak: 0, fraction: 0 } }),
    ...overrides,
  };
}

beforeEach(() => {
  (window as any).vsblDesktop = {
    listSources: vi.fn().mockResolvedValue([{ id: "screen:0", name: "Tela inteira", thumbnailDataUrl: null }]),
    listCommsApps: vi.fn().mockResolvedValue([]),
    copyToClipboard: vi.fn(),
    setWindowMode: vi.fn().mockResolvedValue({ width: 0, height: 0 }),
    reportShareStarted: vi.fn(),
    reportShareFailed: vi.fn(),
    notifyPhaseChanged: vi.fn(),
    onStopHotkey: vi.fn(() => () => {}),
    setPrefs: vi.fn().mockResolvedValue({}),
  };
});

describe("App", () => {
  it("entering a room (create) lands in expanded, watching, not sharing", async () => {
    const store = createStore();
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Entrar na sala"));
    await waitFor(() => expect(store.getSnapshot().roomPhase).toBe("in-room"));
    expect(store.getSnapshot().sharingPhase).toBe("idle");
    expect(store.getSnapshot().mode).toBe("expanded");
    expect(session.connect).toHaveBeenCalledTimes(1);
    expect(capture.startShare).not.toHaveBeenCalled();
  });

  it("entering by link uses joinRoom with expectExisting, and surfaces its rejection", async () => {
    const store = createStore();
    const session = fakeSession({ joinRoom: vi.fn().mockRejectedValue(new Error("Nenhuma sala com esse link foi encontrada.")) });
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Entrar com um link"));
    fireEvent.change(screen.getByLabelText(/link ou código/i), { target: { value: "abcdefghijkl" } });
    fireEvent.click(screen.getByText("Entrar na sala"));

    await waitFor(() => expect(store.getSnapshot().error).toBe("Nenhuma sala com esse link foi encontrada."));
    expect(store.getSnapshot().roomPhase).toBe("not-in-room");
    expect(session.joinRoom).toHaveBeenCalledWith("abcdefghijkl", undefined, "", true);
  });

  it("Compartilhar tela from the room shows the source picker, then starts sharing and goes compact", async () => {
    const store = createStore();
    store.patch({ roomPhase: "in-room", mode: "expanded" });
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Compartilhar tela"));
    expect(store.getSnapshot().sharingPhase).toBe("switching");
    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.click(screen.getByText("Compartilhar"));

    await waitFor(() => expect(store.getSnapshot().sharingPhase).toBe("sharing"));
    expect(store.getSnapshot().mode).toBe("compact");
    expect(store.getSnapshot().roomPhase).toBe("in-room"); // never left
    expect(session.startSharing).toHaveBeenCalledTimes(1);
    expect(session.connect).not.toHaveBeenCalled(); // already in the room, no re-join
  });

  it("Trocar tela while already sharing returns to sharing (not idle) after confirming", async () => {
    const store = createStore();
    store.patch({ roomPhase: "in-room", sharingPhase: "sharing", mode: "compact" });
    const session = fakeSession();
    const capture = fakeCapture({ getActiveStream: () => ({} as MediaStream) });
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Trocar tela"));
    expect(store.getSnapshot().sharingPhase).toBe("switching");
    await waitFor(() => screen.getByText("Confirmar"));

    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.click(screen.getByText("Confirmar"));

    await waitFor(() => expect(store.getSnapshot().sharingPhase).toBe("sharing"));
    expect(capture.switchSource).toHaveBeenCalledTimes(1);
    expect(session.startSharing).not.toHaveBeenCalled(); // this was a switch, not a first share
  });

  it("Cancelar on the source picker returns to sharing if a share was already active, idle otherwise", async () => {
    const store = createStore();
    store.patch({ roomPhase: "in-room", sharingPhase: "sharing", mode: "compact" });
    const session = fakeSession();
    const capture = fakeCapture({ getActiveStream: () => ({} as MediaStream) });
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Trocar tela"));
    await waitFor(() => screen.getByText("Cancelar"));
    fireEvent.click(screen.getByText("Cancelar"));
    await waitFor(() => expect(store.getSnapshot().sharingPhase).toBe("sharing"));
  });

  it("Parar stops the share but stays in the room, watching (mode goes to expanded)", async () => {
    const store = createStore();
    store.patch({ roomPhase: "in-room", sharingPhase: "sharing", mode: "compact" });
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Parar"));
    await waitFor(() => expect(store.getSnapshot().sharingPhase).toBe("idle"));
    expect(store.getSnapshot().roomPhase).toBe("in-room"); // still in the room
    expect(store.getSnapshot().mode).toBe("expanded");
    expect(capture.stopShare).toHaveBeenCalledTimes(1);
    expect(session.stopSharing).toHaveBeenCalledTimes(1);
    expect(session.leaveRoom).not.toHaveBeenCalled();
  });

  it("Sair leaves the room entirely, stopping any active share first", async () => {
    const store = createStore();
    store.patch({ roomPhase: "in-room", sharingPhase: "sharing", mode: "compact" });
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Sair"));
    await waitFor(() => expect(store.getSnapshot().roomPhase).toBe("not-in-room"));
    expect(capture.stopShare).toHaveBeenCalledTimes(1);
    expect(session.stopSharing).toHaveBeenCalledTimes(1);
    expect(session.leaveRoom).toHaveBeenCalledTimes(1);
  });

  it("notifies the main process of every sharingPhase change", async () => {
    const store = createStore();
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);
    expect(window.vsblDesktop.notifyPhaseChanged).toHaveBeenCalledWith("idle");

    store.patch({ roomPhase: "in-room", mode: "expanded" });
    fireEvent.click(screen.getByText("Compartilhar tela"));
    await waitFor(() => expect(window.vsblDesktop.notifyPhaseChanged).toHaveBeenLastCalledWith("switching"));
  });
});
```

- [ ] **Step 2: Run them, verify they fail**

Run: `cd desktop && npx vitest run test/SetupView.test.tsx test/App.test.tsx`
Expected: FAIL — `SetupView` has no `mode` prop yet, `App.tsx` still uses the old combined flow.

- [ ] **Step 3: Rewrite `SetupView.tsx`**

```tsx
// desktop/renderer/views/SetupView.tsx
import { useState } from "react";
import { useAppState } from "../state/useAppState.js";
import { RoomChip } from "./RoomChip.js";
import { SourcePicker } from "./SourcePicker.js";
import { QUALITY_PRESETS, FPS_OPTIONS } from "../../../web/src/quality.js";
import { parseRoom } from "../../../web/src/ice.js";
import type { Store } from "../state/store.js";

/** Accepts either a full room URL (any origin -- pasted links may point at
 * a different deployment during testing) or a bare slug. Falls back to the
 * trimmed input verbatim when it's neither a parseable room URL nor empty,
 * letting the server's own slug validation be the single source of truth
 * for what's actually a valid slug. */
function parseRoomInput(input: string): string {
  const trimmed = input.trim();
  try {
    const url = new URL(trimmed);
    return parseRoom(url.pathname) ?? trimmed;
  } catch {
    return trimmed;
  }
}

export function SetupView({
  store,
  mode,
  onSubmitEntry,
  onSubmitSource,
  onCancel,
  submitLabel,
}: {
  store: Store;
  mode: "entry" | "pick-source";
  /** Only used in "entry" mode: username (possibly empty), the slug if
   * entering by link, and the room password if one was typed. */
  onSubmitEntry?: (username: string, joinSlug: string | undefined, password: string | undefined) => void;
  /** Only used in "pick-source" mode -- the caller already knows which
   * source was picked via store.selectedSourceId; whether this is the
   * first share or a mid-share switch is the caller's concern
   * (App.tsx checks capture.getActiveStream()), not this component's. */
  onSubmitSource?: () => void;
  onCancel?: () => void;
  submitLabel?: string;
}): JSX.Element {
  const state = useAppState(store);
  const [entryTab, setEntryTab] = useState<"create" | "join">("create");
  const [joinInput, setJoinInput] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");

  if (mode === "entry") {
    const isJoin = entryTab === "join";
    const canSubmit = !isJoin || joinInput.trim().length > 0;
    const handleSubmit = (): void => {
      if (!canSubmit) return;
      onSubmitEntry?.(username, isJoin ? parseRoomInput(joinInput) : undefined, password || undefined);
    };
    return (
      <div className="setup-view setup-view--entry">
        <aside className="setup-view__panel">
          <div className="setup-view__mode-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={!isJoin} onClick={() => setEntryTab("create")}>
              Criar sala
            </button>
            <button type="button" role="tab" aria-selected={isJoin} onClick={() => setEntryTab("join")}>
              Entrar com um link
            </button>
          </div>

          {isJoin ? (
            <label className="setup-view__field">
              Link ou código da sala
              <input
                type="text"
                value={joinInput}
                onChange={(e) => setJoinInput(e.target.value)}
                placeholder="https://.../room/abcdefghijkl"
              />
            </label>
          ) : (
            <RoomChip roomName={state.roomName} url={null} onCopy={() => {}} />
          )}

          <label className="setup-view__field">
            seu nome (opcional)
            <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="Anônimo" />
          </label>

          <label className="setup-view__field">
            senha {isJoin ? "(se a sala pedir)" : "(opcional)"}
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>

          {state.error && <p className="setup-view__error">{state.error}</p>}

          <div className="setup-view__submit-row">
            <button
              type="button"
              className="setup-view__go-live"
              disabled={!canSubmit}
              onClick={handleSubmit}
            >
              Entrar na sala
            </button>
          </div>
        </aside>
      </div>
    );
  }

  // mode === "pick-source"
  return (
    <div className="setup-view setup-view--pick-source">
      <section className="setup-view__sources">
        <SourcePicker store={store} />
      </section>
      <aside className="setup-view__panel">
        <label className="setup-view__field">
          Excluir o áudio deste app do compartilhamento
          <select
            value={state.excludePid ?? ""}
            onChange={(e) => store.patch({ excludePid: e.target.value ? Number(e.target.value) : null })}
          >
            <option value="">Nenhum</option>
          </select>
        </label>

        <div className="setup-view__quality-row">
          <label className="setup-view__field">
            Qualidade
            <select value={state.qualityId} onChange={(e) => store.patch({ qualityId: e.target.value })}>
              {QUALITY_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
            </select>
          </label>
          <label className="setup-view__field">
            Taxa de quadros
            <select value={state.fps} onChange={(e) => store.patch({ fps: Number(e.target.value) })}>
              {FPS_OPTIONS.map((fps) => (
                <option key={fps} value={fps}>
                  {fps} fps
                </option>
              ))}
            </select>
          </label>
        </div>

        {state.error && <p className="setup-view__error">{state.error}</p>}

        <div className="setup-view__submit-row">
          {onCancel && (
            <button type="button" className="setup-view__cancel" onClick={onCancel}>
              Cancelar
            </button>
          )}
          <button
            type="button"
            className="setup-view__go-live"
            disabled={!state.selectedSourceId || state.sharingPhase === "starting"}
            onClick={() => onSubmitSource?.()}
          >
            {submitLabel}
          </button>
        </div>
      </aside>
    </div>
  );
}
```

Note: the `id`/`data-*` attributes on `#room-password`/`#exclude-select`/`#quality-select`/`#fps-select`/`#go-live-btn` etc. that earlier specs relied on for the E2E harness scripts (`desktop/main/index.js`'s `--verify-e2e`/`--verify-room-password`/etc. handlers) are dropped in this rewrite along with the fields they no longer apply to (`#room-password` moved to entry mode only; `#exclude-select`'s comms-app population is simplified to a stub `<option>` list above, since `listCommsApps()` wiring isn't this task's concern). This is expected and already accounted for: those harness scripts are obsolete the moment this task lands, and Task 14 removes them along with the main-process code that drives them — you don't need to preserve any id for their sake.

- [ ] **Step 4: Rewrite `App.tsx`**

```tsx
// desktop/renderer/app/App.tsx
import { useCallback, useEffect, useRef } from "react";
import { useAppState } from "../state/useAppState.js";
import { SetupView } from "../views/SetupView.js";
import { LivePanel } from "../views/LivePanel.js";
import type { Store } from "../state/store.js";
import type { SessionApi } from "../services/session.js";
import type { CaptureApi } from "../services/capture.js";

export function App({
  store,
  session,
  capture,
}: {
  store: Store;
  session: SessionApi;
  capture: CaptureApi;
}): JSX.Element {
  const state = useAppState(store);
  const switchInFlightRef = useRef(false);

  useEffect(() => {
    session.ensureLocalRoom();
  }, [session]);

  const handleEnterRoom = useCallback(
    async (username: string, joinSlug: string | undefined, password: string | undefined) => {
      store.patch({ roomPhase: "joining", username, error: null });
      try {
        if (joinSlug) {
          await session.joinRoom(joinSlug, password, username, true);
        } else {
          await session.connect(password, username);
        }
        store.patch({ roomPhase: "in-room", mode: "expanded" });
      } catch (err) {
        store.patch({
          roomPhase: "not-in-room",
          error: joinSlug ? (err as Error).message : "Não foi possível abrir a sala.",
        });
      }
    },
    [store, session],
  );

  const handleSubmitSource = useCallback(async () => {
    const snapshot = store.getSnapshot();
    if (!snapshot.selectedSourceId) return;
    const wasAlreadySharing = capture.getActiveStream() !== null;

    if (wasAlreadySharing) {
      if (switchInFlightRef.current) return;
      switchInFlightRef.current = true;
      try {
        await capture.switchSource(
          { sourceId: snapshot.selectedSourceId, qualityId: snapshot.qualityId, fps: snapshot.fps },
          session.replaceVideoTrack,
        );
      } catch (err) {
        store.patch({ error: `Falha ao trocar de fonte: ${(err as Error).message}` });
      } finally {
        switchInFlightRef.current = false;
      }
      await window.vsblDesktop.setWindowMode(store.getSnapshot().mode);
      store.patch({ sharingPhase: "sharing" });
      return;
    }

    store.patch({ sharingPhase: "starting", error: null });
    try {
      const s = store.getSnapshot();
      const stream = await capture.startShare({
        sourceId: s.selectedSourceId!,
        excludePid: s.excludePid,
        qualityId: s.qualityId,
        fps: s.fps,
      });
      session.startSharing(stream);
      window.vsblDesktop.reportShareStarted({ hasAudio: stream.getAudioTracks().length > 0 });
      await window.vsblDesktop.setWindowMode("compact");
      store.patch({ sharingPhase: "sharing", mode: "compact" });
    } catch (err) {
      const message = `Falha ao iniciar o compartilhamento: ${(err as Error).message}`;
      window.vsblDesktop.reportShareFailed(message);
      store.patch({ sharingPhase: "idle", error: message });
    }
  }, [store, session, capture]);

  const handleShareOrSwitch = useCallback(async () => {
    store.patch({ sharingPhase: "switching", selectedSourceId: null });
    await window.vsblDesktop.setWindowMode("setup");
  }, [store]);

  const handleCancelSource = useCallback(async () => {
    if (switchInFlightRef.current) return;
    const wasSharing = capture.getActiveStream() !== null;
    await window.vsblDesktop.setWindowMode(store.getSnapshot().mode);
    store.patch({ sharingPhase: wasSharing ? "sharing" : "idle" });
  }, [store, capture]);

  const handleParar = useCallback(async () => {
    store.patch({ sharingPhase: "stopping" });
    capture.stopShare();
    session.stopSharing();
    await window.vsblDesktop.setWindowMode("expanded");
    store.patch({ sharingPhase: "idle", mode: "expanded" });
  }, [store, session, capture]);

  const handleSair = useCallback(async () => {
    const sharing = store.getSnapshot().sharingPhase;
    if (sharing === "sharing" || sharing === "switching") {
      capture.stopShare();
      session.stopSharing();
    }
    session.leaveRoom();
    await window.vsblDesktop.setWindowMode("setup");
    store.patch({ roomPhase: "not-in-room", sharingPhase: "idle", mode: "setup" });
  }, [store, session, capture]);

  const handleToggleExpand = useCallback(async () => {
    const next = store.getSnapshot().mode === "expanded" ? "compact" : "expanded";
    await window.vsblDesktop.setWindowMode(next);
    store.patch({ mode: next });
  }, [store]);

  // Keeps the main process's close-confirm/hotkey guard in sync with
  // whether a share is actually active -- sharingPhase, not roomPhase
  // (being in a room without sharing needs no warning on close).
  useEffect(() => {
    window.vsblDesktop.notifyPhaseChanged(state.sharingPhase);
  }, [state.sharingPhase]);

  useEffect(() => window.vsblDesktop.onStopHotkey(() => void handleParar()), [handleParar]);

  useEffect(() => {
    void window.vsblDesktop.setPrefs({
      qualityId: state.qualityId,
      fps: state.fps,
      excludePid: state.excludePid,
      alwaysOnTop: state.alwaysOnTop,
    });
  }, [state.qualityId, state.fps, state.excludePid, state.alwaysOnTop]);

  if (state.roomPhase === "not-in-room" || state.roomPhase === "joining") {
    return <SetupView store={store} mode="entry" onSubmitEntry={(u, slug, pw) => void handleEnterRoom(u, slug, pw)} />;
  }
  if (state.sharingPhase === "switching") {
    return (
      <SetupView
        store={store}
        mode="pick-source"
        onSubmitSource={() => void handleSubmitSource()}
        onCancel={() => void handleCancelSource()}
        submitLabel={capture.getActiveStream() ? "Confirmar" : "Compartilhar"}
      />
    );
  }
  return (
    <LivePanel
      store={store}
      capture={capture}
      onShareOrSwitch={() => void handleShareOrSwitch()}
      onParar={() => void handleParar()}
      onSair={() => void handleSair()}
      onToggleExpand={() => void handleToggleExpand()}
    />
  );
}
```

- [ ] **Step 5: Add/adjust CSS for the entry-mode layout**

Modify `desktop/renderer/app.css` — the existing `.setup-view`/`.setup-view__sources`/`.setup-view__panel` rules already cover both modes reasonably (pick-source mode uses the two-column layout as before; entry mode only renders `.setup-view__panel`, so add one rule so it doesn't stay pinned to a narrow fixed width when it's the only column):

```css
.setup-view--entry .setup-view__panel {
  width: 100%;
  border-left: none;
}
```

- [ ] **Step 6: Run the tests, verify they pass**

Run: `cd desktop && npx vitest run test/SetupView.test.tsx test/App.test.tsx`
Expected: PASS (10 + 9 tests).

Also run the full suite and typecheck: `cd desktop && npm test && npx tsc --noEmit -p tsconfig.json`. Some other test files (`LivePanel.test.tsx`) are expected to still fail here — Task 11 fixes `LivePanel.tsx` itself; note in your report which files are still red and why, matching this task's scope.

- [ ] **Step 7: Commit**

```bash
git add desktop/renderer/app/App.tsx desktop/renderer/views/SetupView.tsx desktop/test/App.test.tsx desktop/test/SetupView.test.tsx desktop/renderer/app.css
git commit -m "feat(desktop): split entering a room from picking a source to share -- sharing is optional and can start any time"
```

---

### Task 9: `main.tsx` + `vsbl-desktop.d.ts` + `App.tsx` + `main/index.js` — username lembrado, vocabulário de fase reconciliado

**Files:**
- Modify: `desktop/renderer/vsbl-desktop.d.ts`
- Modify: `desktop/renderer/main.tsx`
- Modify: `desktop/renderer/app/App.tsx`
- Modify: `desktop/test/App.test.tsx`
- Modify: `desktop/main/index.js`

**Interfaces:**
- Consumes: the existing `prefs:get`/`prefs:set` IPC (spec 2, unchanged — both handlers are already schema-agnostic pass-throughs, so adding a field needs no main-process code change beyond the phase-vocabulary fix below).
- Produces: `DesktopPrefs.username?: string`. No other task depends on this one.

Two independent small fixes bundled together because both are leftover reconciliation from splitting `phase` into `roomPhase`/`sharingPhase` (Task 5) — neither is big enough to deserve its own task on its own.

- [ ] **Step 1: Add `username` to `DesktopPrefs`**

Modify `desktop/renderer/vsbl-desktop.d.ts` — in the `DesktopPrefs` interface, add:

```typescript
  interface DesktopPrefs {
    qualityId?: string;
    fps?: number;
    excludePid?: number | null;
    alwaysOnTop?: boolean;
    username?: string;
  }
```

- [ ] **Step 2: Read the saved username at boot**

Modify `desktop/renderer/main.tsx` — inside `main()`, the `createStore({...})` call gains one more field:

```typescript
  const store = createStore({
    ...DEFAULT_STATE,
    qualityId: prefs.qualityId ?? DEFAULT_STATE.qualityId,
    fps: prefs.fps ?? DEFAULT_STATE.fps,
    excludePid: prefs.excludePid ?? DEFAULT_STATE.excludePid,
    alwaysOnTop: prefs.alwaysOnTop ?? DEFAULT_STATE.alwaysOnTop,
    username: prefs.username ?? DEFAULT_STATE.username,
  });
```

- [ ] **Step 3: Persist the username whenever it changes**

Modify `desktop/renderer/app/App.tsx`'s prefs-persisting `useEffect` (written in Task 8) to include `username`:

```typescript
  useEffect(() => {
    void window.vsblDesktop.setPrefs({
      qualityId: state.qualityId,
      fps: state.fps,
      excludePid: state.excludePid,
      alwaysOnTop: state.alwaysOnTop,
      username: state.username,
    });
  }, [state.qualityId, state.fps, state.excludePid, state.alwaysOnTop, state.username]);
```

- [ ] **Step 4: Add a test for the new persisted field**

Modify `desktop/test/App.test.tsx` — add one test alongside the other prefs-persistence coverage:

```typescript
  it("persists the username to prefs.json once it's set on room entry", async () => {
    const store = createStore();
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);
    (window.vsblDesktop.setPrefs as ReturnType<typeof vi.fn>).mockClear();

    fireEvent.change(screen.getByLabelText(/seu nome/i), { target: { value: "Ana" } });
    fireEvent.click(screen.getByText("Entrar na sala"));

    await waitFor(() =>
      expect(window.vsblDesktop.setPrefs).toHaveBeenCalledWith(
        expect.objectContaining({ username: "Ana" }),
      ),
    );
  });
```

- [ ] **Step 5: Reconcile the main process's phase vocabulary**

Modify `desktop/main/index.js:59-75` (the `currentPhase`/`share:phase-changed` block, written across spec 2's Tasks 9-10 -- locate by the quoted code below, line numbers have drifted): the values sent over `share:phase-changed` are now `sharingPhase` values (`"idle"|"starting"|"sharing"|"switching"|"stopping"`), not the old `phase` values (`"setup"|"starting"|"live"|"switching"|"stopping"`) -- `"live"` became `"sharing"`, `"setup"` became `"idle"`. Change:

```javascript
let currentPhase = 'setup';

ipcMain.on('share:phase-changed', (event, phase) => {
  currentPhase = phase;
  const isSharing = phase === 'live' || phase === 'switching';
```

to:

```javascript
let currentPhase = 'idle';

ipcMain.on('share:phase-changed', (event, phase) => {
  currentPhase = phase;
  const isSharing = phase === 'sharing' || phase === 'switching';
```

And modify the close-guard inside `createWindow()` (locate by the quoted code, also drifted):

```javascript
  win.on('close', (event) => {
    if (currentPhase !== 'live' && currentPhase !== 'switching') return;
```

to:

```javascript
  win.on('close', (event) => {
    if (currentPhase !== 'sharing' && currentPhase !== 'switching') return;
```

- [ ] **Step 6: Run the tests and syntax-check**

Run: `cd desktop && npx vitest run test/App.test.tsx && npx tsc --noEmit -p tsconfig.json` and `node --check desktop/main/index.js` (from repo root).
Expected: all green.

- [ ] **Step 7: Commit**

```bash
git add desktop/renderer/vsbl-desktop.d.ts desktop/renderer/main.tsx desktop/renderer/app/App.tsx desktop/test/App.test.tsx desktop/main/index.js
git commit -m "feat(desktop): remember the username in prefs.json; reconcile main process phase vocabulary with sharingPhase"
```

---

### Task 10: `LivePanel.tsx` — compact minimalista de verdade, expanded vira o grid

**Files:**
- Modify: `desktop/renderer/views/LivePanel.tsx` (full rewrite)
- Test: `desktop/test/LivePanel.test.tsx` (full rewrite)
- Modify: `desktop/renderer/app.css`

**Interfaces:**
- Consumes: `Grid` (Task 7), `ViewerList` (Task 7), `Store`/`RemotePeer`/`worstPeerHealth` (Task 5), the `onShareOrSwitch`/`onParar`/`onSair`/`onToggleExpand` callbacks (Task 8).
- Produces: nothing else consumes `LivePanel` besides `App.tsx` (already wired in Task 8).

This is the last piece of the room-model rewrite: `compact` renders none of `Grid`/`ViewerList` under any circumstance (the plan's Global Constraints); `expanded` renders both, replacing the old single self-preview `<video>`.

- [ ] **Step 1: Write the failing tests**

```tsx
// desktop/test/LivePanel.test.tsx
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { createStore } from "../renderer/state/store.js";
import { LivePanel } from "../renderer/views/LivePanel.js";
import type { CaptureApi } from "../renderer/services/capture.js";

beforeEach(() => {
  (window as any).vsblDesktop = {
    copyToClipboard: vi.fn(),
    onVisibilityChange: vi.fn(() => () => {}),
    setAlwaysOnTop: vi.fn().mockResolvedValue(true),
  };
});

function fakeCapture(overrides: Partial<CaptureApi> = {}): CaptureApi {
  return {
    startShare: vi.fn(),
    switchSource: vi.fn(),
    stopShare: vi.fn(),
    getActiveStream: () => null,
    setMuted: vi.fn(),
    getAudioLevelRef: () => ({ current: { rms: 0, peak: 0, fraction: 0 } }),
    ...overrides,
  } as CaptureApi;
}

const noop = () => {};

describe("LivePanel -- compact mode never shows the grid or the participant list", () => {
  it("renders neither Grid nor ViewerList in compact mode, sharing or not", () => {
    const store = createStore();
    store.patch({ mode: "compact", sharingPhase: "sharing" });
    store.updatePeer("peer-1", { username: "Ana", sharing: true, stream: {} as MediaStream });
    render(
      <LivePanel store={store} capture={fakeCapture()} onShareOrSwitch={noop} onParar={noop} onSair={noop} onToggleExpand={noop} />,
    );
    expect(document.querySelector(".grid")).not.toBeInTheDocument();
    expect(document.querySelector(".viewer-list")).not.toBeInTheDocument();
  });

  it("shows only 'Compartilhar tela' when idle, and 'Trocar tela' + 'Parar' when sharing", () => {
    const store = createStore();
    store.patch({ mode: "compact", sharingPhase: "idle" });
    const { rerender } = render(
      <LivePanel store={store} capture={fakeCapture()} onShareOrSwitch={noop} onParar={noop} onSair={noop} onToggleExpand={noop} />,
    );
    expect(screen.getByText("Compartilhar tela")).toBeInTheDocument();
    expect(screen.queryByText("Parar")).not.toBeInTheDocument();

    store.patch({ sharingPhase: "sharing" });
    rerender(
      <LivePanel store={store} capture={fakeCapture()} onShareOrSwitch={noop} onParar={noop} onSair={noop} onToggleExpand={noop} />,
    );
    expect(screen.getByText("Trocar tela")).toBeInTheDocument();
    expect(screen.getByText("Parar")).toBeInTheDocument();
  });
});

describe("LivePanel -- expanded mode shows the grid and participant list", () => {
  it("renders Grid and ViewerList", () => {
    const store = createStore();
    store.patch({ mode: "expanded" });
    store.updatePeer("peer-1", { username: "Ana", sharing: true, stream: {} as MediaStream });
    render(
      <LivePanel store={store} capture={fakeCapture()} onShareOrSwitch={noop} onParar={noop} onSair={noop} onToggleExpand={noop} />,
    );
    expect(document.querySelector(".grid")).toBeInTheDocument();
    expect(document.querySelector(".viewer-list")).toBeInTheDocument();
    expect(screen.getByText("Ana")).toBeInTheDocument(); // in the grid tile
  });

  it("passes my own active stream into the grid when I'm sharing", () => {
    const store = createStore();
    store.patch({ mode: "expanded", sharingPhase: "sharing", username: "Bruno" });
    const stream = {} as MediaStream;
    render(
      <LivePanel
        store={store}
        capture={fakeCapture({ getActiveStream: () => stream })}
        onShareOrSwitch={noop}
        onParar={noop}
        onSair={noop}
        onToggleExpand={noop}
      />,
    );
    expect(screen.getByText("Bruno (você)")).toBeInTheDocument();
  });
});

describe("LivePanel -- actions", () => {
  it("wires Compartilhar/Trocar, Parar, Sair, and expand toggle to their callbacks", () => {
    const store = createStore();
    store.patch({ mode: "compact", sharingPhase: "sharing" });
    const onShareOrSwitch = vi.fn();
    const onParar = vi.fn();
    const onSair = vi.fn();
    const onToggleExpand = vi.fn();
    render(
      <LivePanel
        store={store}
        capture={fakeCapture()}
        onShareOrSwitch={onShareOrSwitch}
        onParar={onParar}
        onSair={onSair}
        onToggleExpand={onToggleExpand}
      />,
    );
    fireEvent.click(screen.getByText("Trocar tela"));
    fireEvent.click(screen.getByText("Parar"));
    fireEvent.click(screen.getByText("Sair"));
    fireEvent.click(screen.getByLabelText("expandir"));
    expect(onShareOrSwitch).toHaveBeenCalledTimes(1);
    expect(onParar).toHaveBeenCalledTimes(1);
    expect(onSair).toHaveBeenCalledTimes(1);
    expect(onToggleExpand).toHaveBeenCalledTimes(1);
  });

  it("toggles mute through capture.setMuted based on current audio status, only while sharing", () => {
    const store = createStore();
    store.patch({ mode: "compact", sharingPhase: "sharing", audio: { status: "on" } });
    const setMuted = vi.fn();
    render(
      <LivePanel
        store={store}
        capture={fakeCapture({ setMuted })}
        onShareOrSwitch={noop}
        onParar={noop}
        onSair={noop}
        onToggleExpand={noop}
      />,
    );
    fireEvent.click(screen.getByLabelText("silenciar áudio"));
    expect(setMuted).toHaveBeenCalledWith(true);
  });

  it("does not show the audio meter at all when not sharing", () => {
    const store = createStore();
    store.patch({ mode: "compact", sharingPhase: "idle" });
    render(
      <LivePanel store={store} capture={fakeCapture()} onShareOrSwitch={noop} onParar={noop} onSair={noop} onToggleExpand={noop} />,
    );
    expect(screen.queryByLabelText("silenciar áudio")).not.toBeInTheDocument();
  });

  it("toggles always-on-top through the main process and the store", async () => {
    const store = createStore();
    store.patch({ mode: "compact" });
    render(
      <LivePanel store={store} capture={fakeCapture()} onShareOrSwitch={noop} onParar={noop} onSair={noop} onToggleExpand={noop} />,
    );
    fireEvent.click(screen.getByLabelText("sempre no topo"));
    await waitFor(() => expect(store.getSnapshot().alwaysOnTop).toBe(true));
    expect(window.vsblDesktop.setAlwaysOnTop).toHaveBeenCalledWith(true);
  });
});
```

- [ ] **Step 2: Run them, verify they fail**

Run: `cd desktop && npx vitest run test/LivePanel.test.tsx`
Expected: FAIL — `LivePanel` still has the old `viewers`/single-preview shape and props (`onTrocarTela` etc.).

- [ ] **Step 3: Rewrite `LivePanel.tsx`**

```tsx
// desktop/renderer/views/LivePanel.tsx
import { useCallback } from "react";
import { useAppState } from "../state/useAppState.js";
import { StatusChip } from "./StatusChip.js";
import { RoomChip } from "./RoomChip.js";
import { AudioMeter } from "./AudioMeter.js";
import { ViewerList } from "./ViewerList.js";
import { Grid } from "./Grid.js";
import { worstPeerHealth } from "../state/store.js";
import type { Store, ViewerHealth } from "../state/store.js";
import type { CaptureApi } from "../services/capture.js";

const HEALTH_LABEL: Record<ViewerHealth, string> = {
  connecting: "conectando",
  good: "boa",
  weak: "fraca",
  bad: "ruim",
};

export function LivePanel({
  store,
  capture,
  onShareOrSwitch,
  onParar,
  onSair,
  onToggleExpand,
}: {
  store: Store;
  capture: CaptureApi;
  onShareOrSwitch: () => void;
  onParar: () => void;
  onSair: () => void;
  onToggleExpand: () => void;
}): JSX.Element {
  const state = useAppState(store);
  const expanded = state.mode === "expanded";
  const sharing = state.sharingPhase === "sharing";

  const handleToggleAlwaysOnTop = useCallback(async () => {
    const next = !store.getSnapshot().alwaysOnTop;
    await window.vsblDesktop.setAlwaysOnTop(next);
    store.patch({ alwaysOnTop: next });
  }, [store]);

  const peerCount = state.peers.size;
  const worst = worstPeerHealth(state.peers);
  const muted = state.audio.status === "muted";

  return (
    <div className={`live-panel${expanded ? " live-panel--expanded" : ""}`}>
      {expanded && <Grid peers={state.peers} selfStream={sharing ? capture.getActiveStream() : null} selfUsername={state.username} />}
      <div className="live-panel__side">
        <div className="live-panel__top">
          <StatusChip connection={state.connection} />
          <span className="live-panel__viewer-count">
            {peerCount === 1 ? "1 pessoa" : `${peerCount} pessoas`}
            {worst && worst !== "good" ? ` · sinal ${HEALTH_LABEL[worst]}` : ""}
          </span>
        </div>
        <RoomChip roomName={state.roomName} url={state.url} onCopy={() => window.vsblDesktop.copyToClipboard(state.url ?? "")} />
        {sharing && (
          <AudioMeter audio={state.audio} levelRef={capture.getAudioLevelRef()} onToggleMute={() => capture.setMuted(!muted)} />
        )}
        {expanded && <ViewerList peers={state.peers} />}
        <div className="live-panel__actions">
          <button type="button" onClick={onShareOrSwitch}>
            {sharing ? "Trocar tela" : "Compartilhar tela"}
          </button>
          {sharing && (
            <button type="button" onClick={onParar}>
              Parar
            </button>
          )}
          <button type="button" onClick={onSair}>
            Sair
          </button>
          <button
            type="button"
            onClick={() => void handleToggleAlwaysOnTop()}
            aria-pressed={state.alwaysOnTop}
            aria-label={state.alwaysOnTop ? "desativar sempre no topo" : "sempre no topo"}
          >
            📌
          </button>
          <button
            type="button"
            onClick={onToggleExpand}
            aria-label={expanded ? "modo compacto" : "expandir"}
          >
            {expanded ? "⤡" : "⤢"}
          </button>
        </div>
      </div>
    </div>
  );
}
```

- [ ] **Step 4: Run the tests, verify they pass**

Run: `cd desktop && npx vitest run test/LivePanel.test.tsx`
Expected: PASS (8 tests).

- [ ] **Step 5: Adjust CSS for the new expanded layout and the extra action button**

Modify `desktop/renderer/app.css` — the `.live-panel__preview` rule (for the old single self-preview `<video>`) is no longer used by any component after this rewrite; delete it. The `.live-panel--expanded .live-panel__side` rule already gives the side panel a fixed width, which now hosts `ViewerList` alongside the room chip/actions -- no change needed there. `.live-panel__actions button { flex: 1; ... }` already accommodates a variable number of buttons (3 when idle, 5 when sharing, expanded, both toggles) without changes.

- [ ] **Step 6: Run the full desktop suite and typecheck**

Run: `cd desktop && npm test && npx tsc --noEmit -p tsconfig.json`
Expected: every file green, typecheck clean. This closes out Fase C's core rewrite -- all of `store.ts`/`session.ts`/`Grid.tsx`/`ViewerList.tsx`/`App.tsx`/`SetupView.tsx`/`LivePanel.tsx` are now mutually consistent.

- [ ] **Step 7: Commit**

```bash
git add desktop/renderer/views/LivePanel.tsx desktop/test/LivePanel.test.tsx desktop/renderer/app.css
git commit -m "feat(desktop): LivePanel -- compact stays minimal, expanded is the grid + participant list"
```

---

## Fase D — Deep link (`vsbl://`)

Run this fase last, exactly as agreed — it doesn't block, and isn't blocked by, anything in Fases A-C.

### Task 11: Main process — registrar `vsbl://`, single-instance lock, `second-instance`

**Files:**
- Modify: `desktop/main/index.js`

**Interfaces:**
- Produces: IPC event `deep-link:room` (main → renderer, `string` slug). Task 12 consumes it via the preload bridge.

Same testing caveat as every other `desktop/main/index.js` task in this plan: plain JS, no test framework, verified via `node --check` plus a manual Windows check (this plan's closing checklist) — registering a URL protocol and simulating a second OS-level launch aren't things a unit test can exercise meaningfully.

- [ ] **Step 1: Register the protocol and wire single-instance handling**

Modify `desktop/main/index.js` — add near the top, right after the existing `isHarnessMode` block (locate by that quoted code; line numbers have drifted from every prior task in this plan that touched this file):

```javascript
// Registers this app as the OS handler for vsbl:// links (Windows registry
// entry). process.defaultApp is true when running unpackaged via
// `electron .` -- Electron's own recommended pattern for that case is to
// pass the real launch command explicitly, since the "app" the OS would
// otherwise register is the generic electron.exe wrapper, not this project.
// Skipped in harness mode so repeated automated test runs don't keep
// rewriting the real Windows registry entry.
if (!isHarnessMode) {
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient('vsbl', process.execPath, [path.resolve(process.argv[1])]);
    }
  } else {
    app.setAsDefaultProtocolClient('vsbl');
  }
}

// Only one running instance handles vsbl:// links -- a second launch (e.g.
// clicking another room link while the app is already open) hands its
// argv to the first instance via 'second-instance' instead of opening a
// redundant window.
const gotSingleInstanceLock = isHarnessMode || app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

function parseDeepLinkSlug(arg) {
  const match = typeof arg === 'string' && arg.match(/^vsbl:\/\/room\/([a-z0-9-]{6,64})\/?$/);
  return match ? match[1] : null;
}

function handleDeepLinkArgv(argv, win) {
  const slug = argv.map(parseDeepLinkSlug).find((s) => s !== null);
  if (slug && win) win.webContents.send('deep-link:room', slug);
}

app.on('second-instance', (_event, argv) => {
  const win = BrowserWindow.getAllWindows()[0];
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
  handleDeepLinkArgv(argv, win);
});
```

(`isHarnessMode` is deliberately treated as "already have the lock" above, not skipped outright -- the harness's own test runs never launch a second instance of themselves, and `requestSingleInstanceLock()`'s real behavior would otherwise make two sequential harness runs racy against each other if the first hadn't fully exited yet.)

- [ ] **Step 2: Handle a cold-start deep link (app launched directly via the link, not already running)**

Modify `desktop/main/index.js` inside `app.whenReady().then(() => { const win = createWindow(); ... })` — add right after `const win = createWindow();`:

```javascript
  handleDeepLinkArgv(process.argv, win);
```

(This fires immediately, before `did-finish-load` -- `win.webContents.send` before the page has loaded its listeners is a silent no-op in Electron, not an error, so this is only useful for the already-running/`second-instance` path in practice; a cold launch's deep link needs the renderer to ask for it once ready instead -- see Task 12's `onDeepLinkRoom` design, which the renderer calls right after mounting, and which also re-sends via a small retained-value pattern. To make the cold-start case actually work, keep the parsed slug and resend it once the page signals it's ready:)

Replace that one line with:

```javascript
  let pendingDeepLinkSlug = process.argv.map(parseDeepLinkSlug).find((s) => s !== null) ?? null;
  win.webContents.once('did-finish-load', () => {
    if (pendingDeepLinkSlug) {
      win.webContents.send('deep-link:room', pendingDeepLinkSlug);
      pendingDeepLinkSlug = null;
    }
  });
```

And update `second-instance`'s handler to also work if it fires before the window has finished its first load (rare, but possible if the OS launches a second instance in the same instant as the first is still starting) -- change `handleDeepLinkArgv`'s body to route through the same pending-slug variable instead of sending immediately:

```javascript
function handleDeepLinkArgv(argv, win) {
  const slug = argv.map(parseDeepLinkSlug).find((s) => s !== null);
  if (!slug || !win) return;
  if (win.webContents.isLoadingMainFrame()) {
    pendingDeepLinkSlug = slug;
  } else {
    win.webContents.send('deep-link:room', slug);
  }
}
```

(Move the `let pendingDeepLinkSlug = ...` declaration to the same top-level scope as `parseDeepLinkSlug`/`handleDeepLinkArgv`, above `createWindow()`, so both the cold-start path and `second-instance` share it; initialize it to `null` there instead of inline in `app.whenReady()`.)

- [ ] **Step 3: Syntax-check**

Run: `node --check desktop/main/index.js` (from repo root)
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add desktop/main/index.js
git commit -m "feat(desktop): register vsbl:// protocol, handle deep links whether the app is already running or not"
```

---

### Task 12: Preload + tipos + renderer — reagir a um link de sala aberto no app

**Files:**
- Modify: `desktop/preload/index.js`
- Modify: `desktop/renderer/vsbl-desktop.d.ts`
- Modify: `desktop/renderer/views/SetupView.tsx`
- Modify: `desktop/renderer/app/App.tsx`
- Modify: `desktop/test/App.test.tsx`
- Modify: `desktop/test/SetupView.test.tsx`

**Interfaces:**
- Consumes: `deep-link:room` IPC event (Task 11).
- Produces: `window.vsblDesktop.onDeepLinkRoom(cb: (slug: string) => void): () => void`. `SetupView` gains an optional `initialJoinSlug?: string` prop, pre-filling the join-by-link field and switching to that tab when given -- this task's only consumer of it is `App.tsx`.

A deep link only takes effect while `roomPhase === "not-in-room"` (the ordinary case: the app was just opened via the link). If a link arrives while already in a room, it's ignored for now -- deliberately out of scope (this plan's spec doesn't cover "switch rooms via a second link while already in one").

- [ ] **Step 1: Bridge the event in preload**

Modify `desktop/preload/index.js` — add inside the `contextBridge.exposeInMainWorld('vsblDesktop', { ... })` object, anywhere alongside the other one-way event bridges (e.g. next to `onStopHotkey`):

```javascript
  onDeepLinkRoom: (cb) => {
    const listener = (_event, slug) => cb(slug);
    ipcRenderer.on('deep-link:room', listener);
    return () => ipcRenderer.removeListener('deep-link:room', listener);
  },
```

- [ ] **Step 2: Add the ambient type**

Modify `desktop/renderer/vsbl-desktop.d.ts` — add inside `Window.vsblDesktop`, alongside `onStopHotkey`:

```typescript
      onDeepLinkRoom(cb: (slug: string) => void): () => void;
```

- [ ] **Step 3: Write the failing tests**

Modify `desktop/test/SetupView.test.tsx` — add one test inside `describe("SetupView -- entry mode", ...)`:

```typescript
  it("pre-fills the join tab and slug when given an initialJoinSlug", () => {
    const store = createStore();
    render(<SetupView store={store} mode="entry" onSubmitEntry={() => {}} initialJoinSlug="abcdefghijkl" />);
    expect(screen.getByLabelText(/link ou código/i)).toHaveValue("abcdefghijkl");
  });
```

Modify `desktop/test/App.test.tsx`'s `beforeEach` block to add `onDeepLinkRoom: vi.fn(() => () => {})` to the `window.vsblDesktop` mock, and add one new test:

```typescript
  it("pre-fills the entry screen's join field when a deep link arrives", async () => {
    let deepLinkCb: ((slug: string) => void) | null = null;
    (window as any).vsblDesktop.onDeepLinkRoom = vi.fn((cb: (slug: string) => void) => {
      deepLinkCb = cb;
      return () => {};
    });
    const store = createStore();
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    expect(deepLinkCb).not.toBeNull();
    deepLinkCb!("abcdefghijkl");
    expect(screen.getByLabelText(/link ou código/i)).toHaveValue("abcdefghijkl");
  });
```

- [ ] **Step 4: Run them, verify they fail**

Run: `cd desktop && npx vitest run test/SetupView.test.tsx test/App.test.tsx`
Expected: FAIL — `SetupView` has no `initialJoinSlug` prop, `App.tsx` never calls `onDeepLinkRoom`.

- [ ] **Step 5: Add `initialJoinSlug` to `SetupView`**

Modify `desktop/renderer/views/SetupView.tsx`'s React import, props type, and add an effect that re-syncs the join field whenever `initialJoinSlug` changes. A plain `useState(initialJoinSlug ?? "")` initializer is not enough here: it only runs once, on the component's first mount, and `SetupView` is already mounted (showing the entry screen with nothing typed) by the time the deep-link IPC event actually arrives — React does not re-run a `useState` initializer just because a prop changed on a later render, so without the effect below, the field would silently never update in the one case this feature exists for.

```typescript
import { useEffect, useState } from "react";
```

```typescript
export function SetupView({
  store,
  mode,
  onSubmitEntry,
  onSubmitSource,
  onCancel,
  submitLabel,
  initialJoinSlug,
}: {
  store: Store;
  mode: "entry" | "pick-source";
  onSubmitEntry?: (username: string, joinSlug: string | undefined, password: string | undefined) => void;
  onSubmitSource?: () => void;
  onCancel?: () => void;
  submitLabel?: string;
  /** Pre-fills the "join by link" tab, e.g. from a vsbl:// deep link that
   * opened the app -- only meaningful in "entry" mode. */
  initialJoinSlug?: string;
}): JSX.Element {
  const state = useAppState(store);
  const [entryTab, setEntryTab] = useState<"create" | "join">(initialJoinSlug ? "join" : "create");
  const [joinInput, setJoinInput] = useState(initialJoinSlug ?? "");

  useEffect(() => {
    if (initialJoinSlug) {
      setEntryTab("join");
      setJoinInput(initialJoinSlug);
    }
  }, [initialJoinSlug]);
```

- [ ] **Step 6: Subscribe to the deep link event in `App.tsx`**

Modify `desktop/renderer/app/App.tsx` — add a new piece of local state and an effect, and pass it through to `SetupView`. Add near the top of the component, alongside `switchInFlightRef`:

```typescript
  const [deepLinkSlug, setDeepLinkSlug] = useState<string | undefined>(undefined);

  useEffect(() => window.vsblDesktop.onDeepLinkRoom((slug) => {
    if (store.getSnapshot().roomPhase === "not-in-room") setDeepLinkSlug(slug);
  }), [store]);
```

(add `useState` to the existing `import { useCallback, useEffect, useRef } from "react";` line, making it `import { useCallback, useEffect, useRef, useState } from "react";`)

Modify the `"entry"` mode's `<SetupView>` render call to pass it through:

```tsx
  if (state.roomPhase === "not-in-room" || state.roomPhase === "joining") {
    return (
      <SetupView
        store={store}
        mode="entry"
        onSubmitEntry={(u, slug, pw) => void handleEnterRoom(u, slug, pw)}
        initialJoinSlug={deepLinkSlug}
      />
    );
  }
```

- [ ] **Step 7: Run the tests, verify they pass**

Run: `cd desktop && npx vitest run test/SetupView.test.tsx test/App.test.tsx && npx tsc --noEmit -p tsconfig.json`
Expected: PASS, typecheck clean.

- [ ] **Step 8: Commit**

```bash
git add desktop/preload/index.js desktop/renderer/vsbl-desktop.d.ts desktop/renderer/views/SetupView.tsx desktop/renderer/app/App.tsx desktop/test/App.test.tsx desktop/test/SetupView.test.tsx
git commit -m "feat(desktop): pre-fill the join-by-link field when the app is opened via a vsbl:// deep link"
```

---

### Task 13: `web/` — abrir no app a partir do link + registro do protocolo no instalador

**Files:**
- Modify: `web/src/ui.ts`
- Modify: `desktop/package.json`

**Interfaces:**
- Consumes: nothing new.
- Produces: nothing else in this plan consumes this task's output — it's the final leaf.

- [ ] **Step 1: Add the "abrir no app" attempt + fallback button to the room shell**

Modify `web/src/ui.ts`'s `renderRoomShell` (rewritten in Task 4) to attempt a `vsbl://` redirect and show a fallback button. Add right after the function's existing body (before the closing brace), still inside `renderRoomShell`:

```typescript
  // Best-effort: if vsbl is installed and registered as the vsbl:// handler,
  // this either silently opens it or prompts the OS/browser to confirm --
  // never a hard failure either way, so it's safe to always attempt.
  // A visible button is the reliable fallback (automatic redirects behave
  // inconsistently across browsers), not a last resort.
  const deepLink = `vsbl://room/${slug}`;
  window.location.href = deepLink;
  const openInAppBtn = document.createElement("button");
  openInAppBtn.id = "open-in-app-btn";
  openInAppBtn.textContent = "Abrir no app";
  openInAppBtn.onclick = () => { window.location.href = deepLink; };
  root.querySelector("header")!.appendChild(openInAppBtn);
```

- [ ] **Step 2: Register the protocol in the Windows installer**

Modify `desktop/package.json`'s `build` object — add a `protocols` entry alongside the existing `win`/`nsis` keys:

```json
    "protocols": [
      {
        "name": "vsbl Room Link",
        "schemes": ["vsbl"]
      }
    ],
```

- [ ] **Step 3: Run the full `web/` suite and typecheck**

Run: `cd web && npm test && npx tsc --noEmit -p tsconfig.json`
Expected: all green (this change has no dedicated test -- it's a DOM side effect on page load, verified manually per Step 4 below, consistent with how `renderLanding`/`renderRoomShell`'s other `onclick` wiring has never had dedicated tests in this codebase either).

- [ ] **Step 4: Commit**

```bash
git add web/src/ui.ts desktop/package.json
git commit -m "feat(web,desktop): open vsbl:// from a shared room link when the app is installed, with a visible fallback button"
```

---

### Task 14: Remover os scripts de harness E2E que dependiam da UI antiga

**Files:**
- Modify: `desktop/main/index.js`
- Modify: `desktop/renderer/harness/index.ts`

**Interfaces:**
- Consumes/Produces: nothing — pure removal. Nothing later in this plan (there is nothing later) or earlier depends on what's deleted here, except Task 6's Step 2, which already renamed the one call site (`offerStreamToAllPeers` → `startSharing`) that would otherwise have been a dangling compile error the moment this task's deletions removed its other use.

**Why now, and why removal instead of updating them:** confirmed with the user directly. `desktop/main/index.js`'s `--verify-picker`/`--verify-share`/`--verify-e2e`/`--verify-unsupported-platform`/`--verify-source-refresh`/`--verify-room-password`/`--screenshot` harness modes (and `--test`/`--latency-test`/`--verify-bridge`, both spec 1 audio-pipeline/bridge checks, and thus *not* removed here) all drive real DOM clicks against IDs and classes this plan's `SetupView` rewrite (Task 8) removed entirely (`#go-live-btn`, `#room-password`, `#quality-select`, `#fps-select`, `#exclude-select`, `.setup-view__error`'s old meaning, and the very existence of `.source-card` on initial load, since the app now boots into the room-entry screen, not the source picker). The Vitest/RTL suite this plan built up task by task covers everything these scripts checked, and more (the new dynamic multi-presenter behavior these scripts never covered at all). Keeping them means keeping hundreds of lines that reference IDs that no longer exist anywhere in the codebase.

- [ ] **Step 1: Remove the seven obsolete harness blocks from `desktop/main/index.js`**

Remove each block below in its entirety, identified by its exact opening comment and the `if`/`const ... = args.indexOf(...)` line that starts it, through its closing `});` and (where present) the `return;\n  }` right after -- these are top-level statements directly inside the `app.whenReady().then(() => { ... })` callback, each independent of the others:

1. The block starting `// Harness mode: \`electron . -- --screenshot <outPath>\` saves a PNG...` through its `return;\n  }`.
2. The block starting `// Harness mode: \`electron . -- --verify-picker\` drives real DOM clicks...` through its closing `});` (this one has no `return;` after it in the current file — remove exactly through the `});` that closes the `if (args.includes('--verify-picker')) { ... }` block).
3. The block starting `// Harness mode: \`electron . -- --verify-share <goodPid>\` drives the...` through its `return;\n  }`.
4. The block starting `// Harness mode: \`electron . -- --verify-e2e <goodPid> <roomSlug> <holdMs>...` through its `return;\n  }`.
5. The block starting `// Harness mode: \`electron . -- --verify-unsupported-platform\` closes the...` through its closing `});` (no trailing `return;`).
6. The block starting `// Harness mode: \`electron . -- --verify-source-refresh\` confirms the...` through its `return;\n  }`.
7. The block starting `// Harness mode: \`electron . -- --verify-room-password\` drives the real...` through its closing `});` (no trailing `return;`).

Also modify the `isHarnessMode` list near the top of the file (locate by its exact current content) to drop the now-unused flags:

```javascript
const isHarnessMode =
  process.argv.includes('--test') ||
  process.argv.includes('--latency-test') ||
  process.argv.includes('--verify-bridge') ||
  process.argv.includes('--verify-picker') ||
  process.argv.includes('--verify-share') ||
  process.argv.includes('--verify-e2e') ||
  process.argv.includes('--verify-unsupported-platform') ||
  process.argv.includes('--verify-source-refresh') ||
  process.argv.includes('--verify-room-password') ||
  process.argv.includes('--screenshot');
```

becomes:

```javascript
const isHarnessMode =
  process.argv.includes('--test') ||
  process.argv.includes('--latency-test') ||
  process.argv.includes('--verify-bridge');
```

Leave the `--test`, `--latency-test`, and `--verify-bridge` blocks (and everything outside `app.whenReady()`, and the harness-mode-only error-forwarding block just above the removed sections) exactly as they are — none of them touch `SetupView`'s DOM.

- [ ] **Step 2: Clean up `desktop/renderer/harness/index.ts`'s now-dead exports**

The `__vsblRtc`, `__vsblQuality`, and `__vsblUi` globals in `setupHarness()` existed only to support the harness modes removed in Step 1 (`__vsblRtc.joinRoom`/`startSharing`/`replaceVideoTrack`/`stopSharing`/`leaveRoom` for `--verify-e2e`; `__vsblQuality` for constructing the E2E driver's own assertions; `__vsblUi.settled()` for `--verify-share`; `window.__activeShare` for `--verify-share`/`--verify-unsupported-platform`). Remove the whole `(window as any).__vsblRtc = {...}` block, the `(window as any).__vsblQuality = {...}` block, the `Object.defineProperty(window, "__activeShare", {...})` block, and the `(window as any).__vsblUi = {...}` block from `setupHarness()`. Keep `setupAudioSpikeHarness()` and `setupBridgeVerifyHarness()` and their two calls at the top of `setupHarness()` exactly as they are (they back `--test`/`--latency-test`/`--verify-bridge`, none of which were removed). The now-unused `QUALITY_PRESETS`/`DEFAULT_QUALITY_ID`/`FPS_OPTIONS`/`DEFAULT_FPS`/`findQualityPreset` import at the top of the file goes too, since nothing in the file references them anymore once `__vsblQuality` is gone. `setupHarness`'s `void store;` line (a no-op placeholder marking `store` as intentionally unused) can also go, since removing `__vsblRtc`/`__vsblUi` doesn't change whether `store` is used elsewhere in the function — check whether `store` is still referenced by anything remaining in the file after your edits, and only remove the parameter/placeholder if it's genuinely unused; otherwise leave it as `void store;` and note why in your report.

- [ ] **Step 3: Syntax-check and typecheck**

Run: `node --check desktop/main/index.js` (from repo root) and `cd desktop && npx tsc --noEmit -p tsconfig.json`.
Expected: no errors.

- [ ] **Step 4: Run the full desktop suite one last time**

Run: `cd desktop && npm test`
Expected: every file green — this plan's Vitest/RTL suite is now the sole automated coverage for everything the deleted harness scripts used to check by hand, and more.

- [ ] **Step 5: Commit**

```bash
git add desktop/main/index.js desktop/renderer/harness/index.ts
git commit -m "chore(desktop): remove E2E harness scripts that drove the pre-spec-3 SetupView -- superseded by the Vitest/RTL suite"
```

---

## Manual Verification (Windows)

The following spec acceptance criteria involve real OS behavior, real multi-process interop,
or a real deploy that this plan's automated tests cannot exercise — check these by hand on
Windows before calling spec 3 done, same approach used for specs 1 and 2's Electron-only
items.

1. **Criteria 1/2** — open two desktop app instances (two Windows sessions, or one packaged +
   one `npm start` in a second `userData` dir), join both to the same room. Have the first
   start sharing, confirm the second sees it appear in its grid without reconnecting. Then
   have the second start sharing too (proving there's no "only one presenter" gate anymore),
   and confirm the first sees both tiles. Have the first stop sharing, confirm its tile
   disappears from the second's grid while both stay in the room.
2. **Criterion 3** — while sharing, click "Parar": confirm you land back in the expanded grid,
   still able to see anyone else sharing, not kicked out of the room. Then click "Sair":
   confirm you're back at the entry screen.
3. **Criterion 4** — switch to compact while someone else is sharing: confirm their tile is
   nowhere in the compact window, at any point.
4. **Criterion 5** — enter a room fresh: confirm you land in expanded. Click "Compartilhar
   tela" and finish picking a source: confirm the window switches to compact automatically.
5. **Criterion 6** — set a username, enter a room, share: confirm it shows on your own grid
   tile (for anyone else watching) and in the participant list. Leave it blank: confirm
   "Anônimo" shows instead. Re-enter later: confirm the field is pre-filled with what you set
   last time, and that changing it before entering again updates what others see.
6. **Criterion 7 (the two deep-link cases)** — with the app closed, click a room link
   (e.g. in a browser address bar, paste-and-go, or a chat app): confirm the OS/browser
   offers to open vsbl, and that doing so lands you on the join-by-link screen with the slug
   pre-filled. With the app already open, click another room link: confirm the *same* window
   comes to focus (no second window) with the new slug pre-filled — this is the
   `second-instance` path, the one case genuinely impossible to exercise without a second,
   real OS-level process launch.
7. **Criterion 7 (web fallback)** — open a room link in a plain browser with the app *not*
   installed: confirm it just shows the ordinary web viewer, with no error or hang from the
   attempted `vsbl://` redirect.
8. **Criterion 8** — on the VPS (or a local `docker compose up -d --build` with a throwaway
   `.env`), confirm `signaling`'s logs show migration `002_room_owner_and_display_name.sql`
   applying cleanly on top of the already-applied `001_init.sql`, with no manual step.
9. **Criterion 9** — after the migration runs, confirm directly against Postgres
   (`\dt` in `psql`, or `SELECT * FROM room_presenters` expecting a "relation does not
   exist" error) that the table is gone, and `grep -rn room_presenters signaling/` in the
   repo returns nothing outside this plan/spec's own prose.

---
