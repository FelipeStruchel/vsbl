# Sessão de Dispositivo e Ciclo de Vida do Desktop (Spec 2) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the ephemeral, in-memory `clientId`/`RoomRegistry` with a Postgres-backed device session and persistent rooms (5-minute empty-room grace period), add a small set of Electron lifecycle conveniences (remembered prefs, close-confirm, global stop hotkey, always-on-top), and let the desktop app join an existing room by link as an additional presenter.

**Architecture:** `signaling/` moves from a synchronous in-memory `RoomRegistry` to an async, Postgres-backed one (`pg` pool, hand-written parameterized SQL, an idempotent `CREATE TABLE IF NOT EXISTS` migration run on boot, a 60s-interval reaper deleting rooms empty for 5+ minutes). The shared `Signaling` class (`web/src/signaling.ts`, imported directly by both `web/src/main.ts` and `desktop/renderer/services/session.ts`) receives its `clientId` from the caller instead of generating one, and gains an `asPresenter` join flag. Web sources its id from `localStorage`; desktop from a token written to `userData/session.json` via IPC. Desktop's Electron main process gains four small IPC surfaces (session token, prefs, close-confirm, global hotkey, always-on-top), and `SetupView` gains a second entry mode ("Entrar com um link") that calls the existing-but-so-far-test-only `SessionApi.joinRoom` with `asPresenter: true`.

**Tech Stack:** TypeScript (`signaling/` + `web/`, strict), `pg` (raw driver, no ORM), Postgres 17 (`postgres:17-alpine` in prod via `docker-compose.yml`; a local `postgres:17-alpine` container on a dedicated test port for `signaling/`'s vitest suite), Electron 33 main-process IPC (plain JS, no test framework — matches the rest of `desktop/main/`), React 19 + `@testing-library/react` for renderer components (existing `desktop/` vitest+jsdom setup).

**Spec:** `docs/superpowers/specs/2026-09-23-session-lifecycle-design.md`

## Global Constraints

- Schema, exactly as specified (§3): `sessions(id, token_hash, created_at, last_seen_at)`, `rooms(id, slug, password_hash, created_at, empty_since)`, `room_presenters(room_id, session_id, granted_at)` PK `(room_id, session_id)`, partial index `rooms_empty_since_idx` on `empty_since WHERE empty_since IS NOT NULL`, `pgcrypto` extension for `gen_random_uuid()`.
- Empty-room TTL is exactly 5 minutes (§2, §9 criteria 3/4); reaper interval is 60s (§4.1).
- `token_hash` is `SHA-256` of the client-supplied token — the server never persists a raw token, and the server never receives a pre-hashed value from the client (§3, §4.2).
- No ORM, no migration tool — raw `pg` queries and one idempotent SQL file run at boot (§2 table, "Driver"/"Migração de schema" rows).
- No mocking the data layer in tests — every `rooms.ts`/`db.ts`/`reaper.ts`-correctness test hits a real Postgres (§7).
- `web/` never sends `asPresenter` on `join-room` — only `desktop/` does, always `true` (§6.5, §9 criterion 10).
- Viewers never get a `sessions`/`room_presenters` row — only whoever asks to present does (§3, "Viewers não entram em nenhuma tabela").
- Everything in §10 ("Fora de escopo") stays out: real user accounts, cross-machine sync, hotkey-remapping UI, `web/` restyle, Postgres backups, and both variants of full/permanent multi-presenter (in-room spectator→presenter promotion).

## Local environment note (read before Task 1)

`signaling/`'s tests need a real Postgres reachable from wherever `npm test` runs (never mocked — see Global Constraints). This repo's dev machine has Docker Desktop with WSL integration enabled and no conflicting Postgres on host port `55433`. Task 1 starts a disposable `postgres:17-alpine` container via `signaling/docker-compose.test.yml` on that port — no manual DB/role provisioning needed, and nothing here touches the already-installed apt Postgres 16 cluster or any other project's containers.

---

## Task 1: Postgres migration, `db.ts`, and local test infra

**Files:**
- Create: `signaling/migrations/001_init.sql`
- Create: `signaling/src/db.ts`
- Create: `signaling/docker-compose.test.yml`
- Create: `signaling/test/db-test-helper.ts`
- Test: `signaling/test/db.test.ts`
- Modify: `signaling/package.json`

**Interfaces:**
- Produces: `createPool(databaseUrl: string): Pool` and `migrate(pool: Pool): Promise<void>` from `signaling/src/db.ts`. `TEST_DATABASE_URL: string`, `getTestPool(): Pool`, `resetDb(pool?: Pool): Promise<void>` from `signaling/test/db-test-helper.ts` — every later DB-touching test file imports these.

- [ ] **Step 1: Add the `pg` dependency**

Edit `signaling/package.json`'s `dependencies`/`devDependencies`:

```json
  "dependencies": {
    "pg": "^8.13.1",
    "socket.io": "^4.8.3"
  },
  "devDependencies": {
    "@types/node": "^26.4.1",
    "@types/pg": "^8.11.10",
    "socket.io-client": "^4.8.3",
    "tsx": "^4.23.13",
    "typescript": "^7.0.2",
    "vitest": "^4.1.11"
  }
```

Run: `cd signaling && npm install`

- [ ] **Step 2: Add the local test-Postgres compose file and start it**

```yaml
# signaling/docker-compose.test.yml
# Ephemeral Postgres for `npm test` in this package only -- NOT the
# production docker-compose.yml at the repo root (see ../docker-compose.yml
# for that, added in Task 5). Data is disposable; no named volume.
services:
  postgres-test:
    image: postgres:17-alpine
    environment:
      POSTGRES_DB: vsbl_test
      POSTGRES_USER: vsbl
      POSTGRES_PASSWORD: vsbl
    ports:
      - "55433:5432"
```

Run: `cd signaling && docker compose -f docker-compose.test.yml up -d`
Expected: container reports healthy within a few seconds (`docker compose -f docker-compose.test.yml ps` shows `Up`).

- [ ] **Step 3: Write the test-Postgres helper**

```typescript
// signaling/test/db-test-helper.ts
import type { Pool } from "pg";
import { createPool } from "../src/db.js";

export const TEST_DATABASE_URL =
  process.env.DATABASE_URL_TEST ?? "postgresql://vsbl:vsbl@localhost:55433/vsbl_test";

let pool: Pool | null = null;

/** Shared across a whole test file -- migrate() is idempotent, so calling
 * it once per file (not per test) is enough and keeps tests fast. */
export function getTestPool(): Pool {
  if (!pool) pool = createPool(TEST_DATABASE_URL);
  return pool;
}

/** Wipes all rows between tests without dropping/recreating tables --
 * CASCADE clears room_presenters' FK rows along with rooms/sessions in one
 * statement. */
export async function resetDb(p: Pool = getTestPool()): Promise<void> {
  await p.query("TRUNCATE sessions, rooms, room_presenters CASCADE");
}
```

- [ ] **Step 4: Write the failing test**

```typescript
// signaling/test/db.test.ts
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { migrate } from "../src/db.js";
import { getTestPool, resetDb } from "./db-test-helper.js";

const pool = getTestPool();

beforeAll(async () => {
  await migrate(pool);
});
beforeEach(async () => {
  await resetDb(pool);
});
afterAll(async () => {
  await pool.end();
});

describe("migrate", () => {
  it("creates all three tables", async () => {
    const { rows } = await pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name",
    );
    expect(rows.map((r) => r.table_name)).toEqual(["room_presenters", "rooms", "sessions"]);
  });

  it("is safe to run twice (idempotent)", async () => {
    await expect(migrate(pool)).resolves.not.toThrow();
  });

  it("enforces a unique constraint on sessions.token_hash", async () => {
    await pool.query("INSERT INTO sessions (token_hash) VALUES ($1)", ["hash-a"]);
    await expect(pool.query("INSERT INTO sessions (token_hash) VALUES ($1)", ["hash-a"])).rejects.toThrow();
  });

  it("enforces a unique constraint on rooms.slug", async () => {
    await pool.query("INSERT INTO rooms (slug) VALUES ($1)", ["game-room"]);
    await expect(pool.query("INSERT INTO rooms (slug) VALUES ($1)", ["game-room"])).rejects.toThrow();
  });
});
```

- [ ] **Step 5: Run it, verify it fails**

Run: `cd signaling && npx vitest run test/db.test.ts`
Expected: FAIL — `Cannot find module '../src/db.js'` (neither `db.ts` nor the migration file exist yet).

- [ ] **Step 6: Write the migration SQL**

```sql
-- signaling/migrations/001_init.sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS sessions (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash   TEXT NOT NULL UNIQUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS rooms (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug          TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  empty_since   TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS room_presenters (
  room_id    UUID NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, session_id)
);

CREATE INDEX IF NOT EXISTS rooms_empty_since_idx ON rooms (empty_since) WHERE empty_since IS NOT NULL;
```

- [ ] **Step 7: Write `db.ts`**

```typescript
// signaling/src/db.ts
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Pool } from "pg";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATH = join(__dirname, "..", "migrations", "001_init.sql");

export function createPool(databaseUrl: string): Pool {
  return new Pool({ connectionString: databaseUrl });
}

/** Idempotent: every statement in the migration file is `CREATE ... IF NOT
 * EXISTS`, so running this on every boot (including every container
 * restart in prod) is safe and cheap. */
export async function migrate(pool: Pool): Promise<void> {
  const sql = readFileSync(MIGRATION_PATH, "utf-8");
  await pool.query(sql);
}
```

- [ ] **Step 8: Run the test, verify it passes**

Run: `cd signaling && npx vitest run test/db.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 9: Commit**

```bash
git add signaling/package.json signaling/package-lock.json signaling/migrations signaling/src/db.ts signaling/docker-compose.test.yml signaling/test/db-test-helper.ts signaling/test/db.test.ts
git commit -m "feat(signaling): add Postgres pool, idempotent migration, and local test DB infra"
```

---

## Task 2: `reaper.ts` — empty-room TTL sweep

**Files:**
- Create: `signaling/src/reaper.ts`
- Test: `signaling/test/reaper.test.ts`

**Interfaces:**
- Consumes: `getTestPool()`, `resetDb()` from Task 1's `db-test-helper.ts`; `migrate()` from `db.ts`.
- Produces: `startReaper(pool: Pool, intervalMs?: number): () => void` — Task 4's `server.ts` calls this at boot with default `intervalMs`.

- [ ] **Step 1: Write the failing tests**

```typescript
// signaling/test/reaper.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { startReaper } from "../src/reaper.js";
import { migrate } from "../src/db.js";
import { getTestPool, resetDb } from "./db-test-helper.js";

describe("startReaper -- scheduling", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("queries on the given interval and stops when told to", () => {
    const query = vi.fn().mockResolvedValue({});
    const pool = { query } as any;
    const stop = startReaper(pool, 1000);

    expect(query).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(query).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2000);
    expect(query).toHaveBeenCalledTimes(3);

    stop();
    vi.advanceTimersByTime(5000);
    expect(query).toHaveBeenCalledTimes(3); // no further calls after stop()
  });
});

describe("startReaper -- real deletion", () => {
  const pool = getTestPool();
  beforeEach(async () => {
    await migrate(pool);
    await resetDb(pool);
  });

  it("deletes only rooms empty for 5+ minutes, leaving newer-empty and non-empty rooms alone", async () => {
    await pool.query(
      "INSERT INTO rooms (slug, empty_since) VALUES ($1, now() - interval '6 minutes'), ($2, now() - interval '1 minute'), ($3, NULL)",
      ["long-empty", "recently-empty", "occupied"],
    );

    const stop = startReaper(pool, 20);
    await new Promise((r) => setTimeout(r, 100));
    stop();

    const { rows } = await pool.query<{ slug: string }>("SELECT slug FROM rooms ORDER BY slug");
    expect(rows.map((r) => r.slug)).toEqual(["occupied", "recently-empty"]);
  });
});
```

- [ ] **Step 2: Run it, verify it fails**

Run: `cd signaling && npx vitest run test/reaper.test.ts`
Expected: FAIL — `Cannot find module '../src/reaper.js'`.

- [ ] **Step 3: Write `reaper.ts`**

```typescript
// signaling/src/reaper.ts
import type { Pool } from "pg";

/** Deletes rooms that have been empty for 5+ minutes. Runs on an interval
 * from server boot; returns a stop function so tests (and a graceful
 * shutdown, if one is ever added) can clear the timer. Idempotent by
 * construction -- DELETE ... WHERE ... < now() - 5min matches nothing on a
 * re-run against rooms it already removed. */
export function startReaper(pool: Pool, intervalMs = 60_000): () => void {
  const timer = setInterval(() => {
    pool
      .query("DELETE FROM rooms WHERE empty_since IS NOT NULL AND empty_since < now() - interval '5 minutes'")
      .catch((err) => console.error("[reaper] delete failed", err));
  }, intervalMs);
  return () => clearInterval(timer);
}
```

- [ ] **Step 4: Run the tests, verify they pass**

Run: `cd signaling && npx vitest run test/reaper.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add signaling/src/reaper.ts signaling/test/reaper.test.ts
git commit -m "feat(signaling): add 5-minute empty-room reaper"
```

---

## Task 3: `rooms.ts` — async, Postgres-backed `RoomRegistry`

**Files:**
- Modify: `signaling/src/rooms.ts` (full rewrite)
- Test: `signaling/test/rooms.test.ts` (full rewrite)

**Interfaces:**
- Consumes: `Pool` from `pg`; `getTestPool()`/`resetDb()`/`migrate()` from Task 1.
- Produces: `class RoomRegistry` — constructor `(pool: Pool)`; `join(slug: string, peerId: string, password?: string, clientId?: string, asPresenter?: boolean): Promise<PeerInfo | JoinRejected>`; `leave(peerId: string): Promise<{ slug: string; peer: PeerInfo } | null>`; `peers(slug: string): Promise<PeerInfo[]>`; `roomOf(peerId: string): Promise<string | undefined>`; `sameRoom(a: string, b: string): Promise<boolean>`. `PeerInfo { id: string; isHost: boolean }` and `JoinRejected { error: "password-required" | "password-incorrect" }` keep their existing shapes. Task 4's `app.ts` is the consumer of all five methods.

- [ ] **Step 1: Replace the test file with the async version (still targeting the old sync `RoomRegistry`, so it fails)**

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
  it("makes the first joiner the host", async () => {
    const r = new RoomRegistry(pool);
    expect(await r.join("game-room", "a")).toEqual({ id: "a", isHost: true });
  });

  it("makes later joiners viewers", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    expect(await r.join("game-room", "b")).toEqual({ id: "b", isHost: false });
  });

  it("is idempotent for a repeated join", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    expect(await r.join("game-room", "a")).toEqual({ id: "a", isHost: true });
    expect(await r.peers("game-room")).toHaveLength(1);
  });

  it("lists peers in a room", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    await r.join("game-room", "b");
    expect((await r.peers("game-room")).map((p) => p.id).sort()).toEqual(["a", "b"]);
  });

  it("removes a peer on leave and reports its room", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    await r.join("game-room", "b");
    expect(await r.leave("b")).toEqual({ slug: "game-room", peer: { id: "b", isHost: false } });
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

  it("keeps rooms isolated", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    await r.join("other-room", "b");
    expect((await r.peers("game-room")).map((p) => p.id)).toEqual(["a"]);
    expect((await r.peers("other-room")).map((p) => p.id)).toEqual(["b"]);
    expect((await r.join("other-room", "b")).isHost).toBe(true);
  });

  it("sets a room's password from whoever creates it", async () => {
    const r = new RoomRegistry(pool);
    expect(await r.join("game-room", "a", "secret")).toEqual({ id: "a", isHost: true });
    expect(await r.join("game-room", "b")).toEqual({ error: "password-required" });
    expect(await r.join("game-room", "b", "wrong")).toEqual({ error: "password-incorrect" });
    expect(await r.join("game-room", "b", "secret")).toEqual({ id: "b", isHost: false });
  });

  it("a room created without a password stays open", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    expect(await r.join("game-room", "b")).toEqual({ id: "b", isHost: false });
  });

  it("a password supplied by the second joiner does not retroactively protect the room", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    expect(await r.join("game-room", "b", "whatever")).toEqual({ id: "b", isHost: false });
  });

  it("an existing member re-joining bypasses the password check", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a", "secret");
    expect(await r.join("game-room", "a")).toEqual({ id: "a", isHost: true });
  });

  it("a reconnecting host keeps host status under a new peer id, even with a viewer still present", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "host-old", undefined, "host-client");
    await r.join("game-room", "viewer-1", undefined, "viewer-client");
    await r.leave("host-old");
    expect(await r.join("game-room", "host-new", undefined, "host-client")).toEqual({
      id: "host-new",
      isHost: true,
    });
  });

  it("a reconnecting viewer does not accidentally become host", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "host-1", undefined, "host-client");
    await r.join("game-room", "viewer-old", undefined, "viewer-client");
    await r.leave("viewer-old");
    expect(await r.join("game-room", "viewer-new", undefined, "viewer-client")).toEqual({
      id: "viewer-new",
      isHost: false,
    });
  });

  it("without a clientId, falls back to an anonymous one-shot identity", async () => {
    const r = new RoomRegistry(pool);
    expect(await r.join("game-room", "a")).toEqual({ id: "a", isHost: true });
    expect(await r.join("game-room", "b")).toEqual({ id: "b", isHost: false });
  });

  it("presenter status survives across RoomRegistry instances (e.g. a signaling process restart)", async () => {
    const r1 = new RoomRegistry(pool);
    await r1.join("game-room", "host-old", undefined, "host-client");
    await r1.leave("host-old");

    const r2 = new RoomRegistry(pool); // fresh instance, same pool -- simulates a server restart
    expect(await r2.join("game-room", "host-new", undefined, "host-client")).toEqual({
      id: "host-new",
      isHost: true,
    });
  });

  it("grants an extra presenter in an existing room only when asPresenter is true", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a", undefined, "host-client");
    expect(await r.join("game-room", "b", undefined, "second-client", false)).toEqual({ id: "b", isHost: false });
    expect(await r.join("game-room", "c", undefined, "third-client", true)).toEqual({ id: "c", isHost: true });
  });

  it("never grants a viewer session a room_presenters row", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a", undefined, "host-client");
    await r.join("game-room", "b", undefined, "viewer-client"); // no asPresenter
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM room_presenters");
    expect(rows[0].n).toBe(1);
  });
});
```

- [ ] **Step 2: Run it, verify it fails**

Run: `cd signaling && npx vitest run test/rooms.test.ts`
Expected: FAIL — `RoomRegistry` constructor doesn't accept a `Pool` / methods aren't awaited-compatible (TS error or runtime mismatch against the current sync implementation).

- [ ] **Step 3: Rewrite `rooms.ts`**

```typescript
// signaling/src/rooms.ts
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";

export interface PeerInfo {
  id: string;
  isHost: boolean;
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
  ): Promise<PeerInfo | JoinRejected> {
    const roomLive = this.live.get(slug);
    const existingPeer = roomLive?.get(peerId);
    if (existingPeer) return { id: peerId, isHost: existingPeer.isHost };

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
    live.set(peerId, { id: peerId, sessionId, isHost });
    this.index.set(peerId, slug);
    // A join means the room isn't empty anymore -- clear any pending TTL.
    await this.pool.query("UPDATE rooms SET empty_since = NULL WHERE id = $1", [room.id]);

    return { id: peerId, isHost };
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
```

- [ ] **Step 4: Run the tests, verify they pass**

Run: `cd signaling && npx vitest run test/rooms.test.ts`
Expected: PASS (19 tests).

- [ ] **Step 5: Commit**

```bash
git add signaling/src/rooms.ts signaling/test/rooms.test.ts
git commit -m "feat(signaling): rewrite RoomRegistry as async and Postgres-backed"
```

---

## Task 4: `app.ts`/`server.ts` — wire the pool, async handlers, reaper boot

**Files:**
- Modify: `signaling/src/app.ts`
- Modify: `signaling/src/server.ts`
- Test: `signaling/test/integration.test.ts` (full rewrite)

**Interfaces:**
- Consumes: `RoomRegistry` (Task 3), `createPool`/`migrate` (Task 1), `startReaper` (Task 2).
- Produces: `AppConfig` gains `pool: Pool` (required). `createApp(cfg: AppConfig): { httpServer: HttpServer; io: IOServer }` keeps its existing shape otherwise — no later task depends on new exports from this file.

- [ ] **Step 1: Replace the test file with the DB-backed version (still targeting the old `createApp` signature, so it fails)**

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
  it("assigns host to the first joiner and viewer to the next", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    const aj = await once<any>(a, "room-joined");
    expect(aj.isHost).toBe(true);
    expect(aj.peers).toEqual([]);

    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    const bj = await once<any>(b, "room-joined");
    expect(bj.isHost).toBe(false);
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

  it("notifies existing peers when a new peer joins", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    await once(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    const evt = await once<any>(a, "peer-joined");
    expect(evt.id).toBe(b.id);
    expect(evt.isHost).toBe(false);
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
    expect(bj.isHost).toBe(false);
  });

  it("does not add a rejected joiner to the room's peer list", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "locked-room-2", password: "hunter2" });
    const aj = await once<any>(a, "room-joined");

    const b = await connect();
    b.emit("join-room", { slug: "locked-room-2" });
    await once(b, "error-msg");

    // A fresh peer joining right after must still see only "a" -- the
    // rejected attempt from b must not have been counted as a member.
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
    expect(bj.isHost).toBe(true);
    expect(bj.peers).toEqual([]);
    expect((await left).id).toBe(bId);

    // empty room-one out, then a fresh joiner must own it and see nobody
    a.emit("join-room", { slug: "room-three" });
    await once(a, "room-joined");
    const c = await connect();
    c.emit("join-room", { slug: "room-one" });
    const cj = await once<any>(c, "room-joined");
    expect(cj.isHost).toBe(true);
    expect(cj.peers).toEqual([]);
  });

  it("a host reconnecting with a new socket keeps host status if a viewer is still around", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room", clientId: "host-client" });
    await once(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "game-room", clientId: "viewer-client" });
    await once(b, "room-joined");
    await once(a, "peer-joined");

    a.disconnect(); // simulates the host's network dropping
    await once(b, "peer-left");

    const aReconnected = await connect(); // new socket, same clientId
    aReconnected.emit("join-room", { slug: "game-room", clientId: "host-client" });
    const aj = await once<any>(aReconnected, "room-joined");
    expect(aj.isHost).toBe(true);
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
    expect(bj.isHost).toBe(false);
    expect(bj.peers.map((p: any) => p.id)).toEqual([aj.selfId]);
    await new Promise((r) => setTimeout(r, 50));
    expect(reannounced).toBe(false);
  });

  it("a session's presenter status survives a signaling process restart (new createApp, same pool)", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room", clientId: "host-client" });
    await once(a, "room-joined");
    a.disconnect();
    await new Promise((r) => setTimeout(r, 50));
    await new Promise<void>((r) => httpServer.close(() => r()));

    // A fresh createApp() against the same pool simulates a signaling
    // container restart -- nothing about the process surviving matters,
    // only that the DB persisted the presenter grant.
    ({ httpServer } = createApp({ turnSecret: "s", turnHost: "turn.example", turnTtlSeconds: 100, pool }));
    await new Promise<void>((r) => httpServer.listen(0, r));
    url = `http://localhost:${(httpServer.address() as AddressInfo).port}`;

    const aReconnected = await connect();
    aReconnected.emit("join-room", { slug: "game-room", clientId: "host-client" });
    const aj = await once<any>(aReconnected, "room-joined");
    expect(aj.isHost).toBe(true);
  });

  it("a leaving room is removed only once the reaper's TTL has actually elapsed", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room", clientId: "host-client" });
    await once(a, "room-joined");
    a.disconnect();
    await new Promise((r) => setTimeout(r, 50));

    // Backdate empty_since past the 5-minute TTL, as if the room had really
    // been empty that long, then run the exact deletion query the reaper
    // uses (see src/reaper.ts) once, directly -- no need to wait 5 real
    // minutes or start a live reaper interval to prove this contract.
    await pool.query("UPDATE rooms SET empty_since = now() - interval '6 minutes' WHERE slug = $1", ["game-room"]);
    await pool.query(
      "DELETE FROM rooms WHERE empty_since IS NOT NULL AND empty_since < now() - interval '5 minutes'",
    );

    const b = await connect();
    b.emit("join-room", { slug: "game-room", clientId: "host-client" }); // same clientId as before
    const bj = await once<any>(b, "room-joined");
    expect(bj.isHost).toBe(true); // new room, first joiner -- not "reconnected" to the old one
    expect(bj.peers).toEqual([]);
  });

  it("a second connection joining an existing room with asPresenter becomes a presenter too", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room", clientId: "host-client" });
    const aj = await once<any>(a, "room-joined");
    expect(aj.isHost).toBe(true);

    const b = await connect();
    b.emit("join-room", { slug: "game-room", clientId: "second-presenter", asPresenter: true });
    const bj = await once<any>(b, "room-joined");
    expect(bj.isHost).toBe(true);

    const { rows } = await pool.query("SELECT count(*)::int AS n FROM room_presenters");
    expect(rows[0].n).toBe(2);
  });

  it("a plain web viewer (no asPresenter) joining an existing room never becomes a presenter", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room", clientId: "host-client" });
    await once(a, "room-joined");

    const b = await connect();
    b.emit("join-room", { slug: "game-room", clientId: "viewer-client" }); // no asPresenter, like web/
    const bj = await once<any>(b, "room-joined");
    expect(bj.isHost).toBe(false);
  });
});
```

- [ ] **Step 2: Run it, verify it fails**

Run: `cd signaling && npx vitest run test/integration.test.ts`
Expected: FAIL — `createApp` doesn't accept/require `pool` yet (TS error), or the new presenter/TTL-specific tests fail against the old in-memory `app.ts`.

- [ ] **Step 3: Update `app.ts`**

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
      async (payload: { slug?: unknown; password?: unknown; clientId?: unknown; asPresenter?: unknown } = {}) => {
        const slug = payload?.slug;
        if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
          socket.emit("error-msg", { code: "bad-slug", message: "código de sala inválido" });
          return;
        }
        const password = typeof payload?.password === "string" ? payload.password : undefined;
        const clientId = typeof payload?.clientId === "string" ? payload.clientId : undefined;
        const asPresenter = payload?.asPresenter === true;
        // A socket already in another room is moved: tear the old membership down
        // first so it is not left behind as a phantom peer (which would keep the
        // room alive and poison host election).
        const prev = await rooms.roomOf(socket.id);
        if (prev !== undefined && prev !== slug) {
          await rooms.leave(socket.id);
          void socket.leave(prev);
          socket.to(prev).emit("peer-left", { id: socket.id });
        }
        // A same-slug re-join (client reconnect) must still get a fresh
        // room-joined, but must not re-announce the peer to the room.
        const isNewMember = (await rooms.roomOf(socket.id)) !== slug;
        const result = await rooms.join(slug, socket.id, password, clientId, asPresenter);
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
          isHost: self.isHost,
          peers: (await rooms.peers(slug)).filter((p) => p.id !== socket.id),
          iceServers: buildIceServers(cfg.turnHost, cfg.turnSecret, cfg.turnTtlSeconds, Date.now()),
        });
        if (isNewMember) socket.to(slug).emit("peer-joined", { id: socket.id, isHost: self.isHost });
      },
    );

    socket.on("signal", async (payload: { to?: unknown; data?: unknown } = {}) => {
      const to = payload?.to;
      if (typeof to !== "string" || !(await rooms.sameRoom(socket.id, to))) return;
      io.to(to).emit("signal", { from: socket.id, data: payload.data });
    });

    socket.on("disconnect", async () => {
      const left = await rooms.leave(socket.id);
      if (left) socket.to(left.slug).emit("peer-left", { id: socket.id });
    });
  });

  return { httpServer, io };
}
```

- [ ] **Step 4: Update `server.ts`**

```typescript
// signaling/src/server.ts
import { createApp } from "./app.js";
import { createPool, migrate } from "./db.js";
import { startReaper } from "./reaper.js";

const port = Number(process.env.PORT ?? 8080);
if (!Number.isFinite(port)) throw new Error("PORT must be a number");

const turnTtlSeconds = Number(process.env.TURN_TTL_SECONDS ?? 43200);
if (!Number.isFinite(turnTtlSeconds)) throw new Error("TURN_TTL_SECONDS must be a number");

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL must be set");

const pool = createPool(databaseUrl);
await migrate(pool);
startReaper(pool);

const { httpServer } = createApp({
  turnSecret: process.env.TURN_SECRET ?? "",
  turnHost: process.env.TURN_HOST ?? "localhost",
  turnTtlSeconds,
  pool,
});

httpServer.listen(port, () => {
  console.log(`signaling listening on :${port}`);
});
```

- [ ] **Step 5: Run the full signaling test suite, verify it passes**

Run: `cd signaling && npm test`
Expected: PASS (all files — `db.test.ts`, `reaper.test.ts`, `rooms.test.ts`, `integration.test.ts`, `turn.test.ts`).

Also run: `cd signaling && npm run build` (verifies `tsc -p tsconfig.json` is clean, including `server.ts`'s top-level `await`, valid under `module: "nodenext"`/`target: "es2022"`).

- [ ] **Step 6: Commit**

```bash
git add signaling/src/app.ts signaling/src/server.ts signaling/test/integration.test.ts
git commit -m "feat(signaling): wire Postgres-backed rooms into app.ts/server.ts, boot the reaper"
```

---

## Task 5: Production `docker-compose.yml` + `.env.example`

**Files:**
- Modify: `docker-compose.yml`
- Modify: `.env.example`

**Interfaces:**
- Consumes: nothing from earlier tasks (pure infra config).
- Produces: the `signaling` service's `DATABASE_URL` env var, matching what Task 4's `server.ts` reads.

- [ ] **Step 1: Update `docker-compose.yml`**

```yaml
services:
  caddy:
    build: { context: ., dockerfile: caddy/Dockerfile }
    ports: ["80:80", "443:443"]
    environment:
      DOMAIN: ${DOMAIN}
    volumes:
      - caddy_data:/data
      - caddy_config:/config
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      # A sibling directory, outside the repo checkout, so `rsync --delete`
      # from a deploy never touches it -- the installer is uploaded here
      # directly and survives redeploys.
      - ../vsbl-downloads:/srv-downloads:ro
    depends_on: [signaling]
    restart: unless-stopped

  signaling:
    build: ./signaling
    expose: ["8080"]
    environment:
      TURN_SECRET: ${TURN_SECRET}
      TURN_HOST: ${DOMAIN}
      TURN_TTL_SECONDS: "43200"
      DATABASE_URL: postgresql://vsbl:${POSTGRES_PASSWORD}@postgres:5432/vsbl
    depends_on: [postgres]
    restart: unless-stopped

  postgres:
    image: postgres:17-alpine
    environment:
      POSTGRES_DB: vsbl
      POSTGRES_USER: vsbl
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
    volumes:
      - postgres_data:/var/lib/postgresql/data
    restart: unless-stopped

  coturn:
    image: coturn/coturn:4.6-alpine
    network_mode: host
    volumes:
      - ./coturn/turnserver.conf:/etc/coturn/turnserver.conf:ro
    command: >
      -c /etc/coturn/turnserver.conf
      --static-auth-secret=${TURN_SECRET}
    restart: unless-stopped

volumes:
  caddy_data:
  caddy_config:
  postgres_data:
```

- [ ] **Step 2: Update `.env.example`**

```
# Public FQDN served by Caddy and advertised to WebRTC clients as the TURN host.
DOMAIN=vmi3248034.contaboserver.net

# Shared secret for ephemeral TURN credentials. Generate with: openssl rand -hex 32
TURN_SECRET=change-me-openssl-rand-hex-32

# Postgres password for the signaling service's device-session/room database.
# Generate with: openssl rand -hex 32
POSTGRES_PASSWORD=change-me-openssl-rand-hex-32
```

- [ ] **Step 3: Validate the compose file parses and interpolates correctly**

Run (from repo root, using dummy values so nothing real is required):
```bash
DOMAIN=example.test TURN_SECRET=x POSTGRES_PASSWORD=x docker compose config >/dev/null && echo OK
```
Expected: `OK`, no YAML/interpolation errors.

- [ ] **Step 4: Commit**

```bash
git add docker-compose.yml .env.example
git commit -m "feat(infra): add Postgres service to production docker-compose.yml"
```

---

## Task 6: `web/src/client-id.ts` — persisted browser client id

**Files:**
- Create: `web/src/client-id.ts`
- Test: `web/test/client-id.test.ts`

**Interfaces:**
- Produces: `resolveClientId(): string` — Task 8's `web/src/main.ts` calls this once per `enterRoom()`.

- [ ] **Step 1: Write the failing test**

```typescript
// web/test/client-id.test.ts
import { describe, it, expect, beforeEach } from "vitest";
import { resolveClientId } from "../src/client-id.js";

// web/'s vitest environment is plain "node" (see vitest.config.ts) -- no
// jsdom/localStorage global. resolveClientId only ever calls getItem/
// setItem, so a minimal Map-backed stub is enough; not worth adding a DOM
// dependency just for this.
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

describe("resolveClientId", () => {
  it("generates and stores a new id when none exists", () => {
    expect(localStorage.getItem("vsbl-client-id")).toBeNull();
    const id = resolveClientId();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(localStorage.getItem("vsbl-client-id")).toBe(id);
  });

  it("returns the same id on a later call (e.g. a page reload)", () => {
    const first = resolveClientId();
    expect(resolveClientId()).toBe(first);
  });

  it("keeps a pre-existing id from localStorage instead of generating a new one", () => {
    localStorage.setItem("vsbl-client-id", "existing-id-123");
    expect(resolveClientId()).toBe("existing-id-123");
  });
});
```

- [ ] **Step 2: Run it, verify it fails**

Run: `cd web && npx vitest run test/client-id.test.ts`
Expected: FAIL — `Cannot find module '../src/client-id.js'`.

- [ ] **Step 3: Write `client-id.ts`**

```typescript
// web/src/client-id.ts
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
```

- [ ] **Step 4: Run the test, verify it passes**

Run: `cd web && npx vitest run test/client-id.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add web/src/client-id.ts web/test/client-id.test.ts
git commit -m "feat(web): persist the client id in localStorage instead of regenerating it per page load"
```

---

## Task 7: `web/src/signaling.ts` — caller-supplied `clientId` + `asPresenter`

**Files:**
- Modify: `web/src/signaling.ts`

**Interfaces:**
- Consumes: nothing new.
- Produces: `class Signaling` — constructor `(url: string, clientId: string)`; `joinRoom(slug: string, password?: string, asPresenter?: boolean): void`. Task 8's `web/src/main.ts` and Task 11's `desktop/renderer/services/session.ts` both import this class directly (`desktop/renderer/services/session.ts:2`).

This file has no dedicated test (it's a thin socket.io wrapper, exercised indirectly through `signaling/test/integration.test.ts` and `desktop/test/App.test.tsx`'s mocks) — verified here via the whole-workspace typecheck/test run in Step 3.

- [ ] **Step 1: Rewrite `signaling.ts`**

```typescript
// web/src/signaling.ts
import { io, type Socket } from "socket.io-client";
import type { RoomJoined, PeerJoined, PeerLeft, SignalMsg, ErrorMsg } from "./protocol.js";

type Handlers = {
  "room-joined": (m: RoomJoined) => void;
  "peer-joined": (m: PeerJoined) => void;
  "peer-left": (m: PeerLeft) => void;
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

  /** asPresenter is only ever sent (as `true`) by the desktop app joining a
   * room it didn't create (spec 2 §6.5) -- web/src/main.ts never passes it,
   * so a plain viewer's join-room payload is unchanged from before. */
  joinRoom(slug: string, password?: string, asPresenter?: boolean): void {
    this.socket.emit("join-room", {
      slug,
      clientId: this.clientId,
      ...(password !== undefined ? { password } : {}),
      ...(asPresenter ? { asPresenter: true } : {}),
    });
  }
  signal(to: string, data: unknown): void { this.socket.emit("signal", { to, data }); }
}
```

- [ ] **Step 2: Confirm the workspace still typechecks (callers aren't updated until Tasks 8/11 — expect exactly those two call sites to now fail)**

Run: `cd web && npx tsc --noEmit -p tsconfig.json`
Expected: FAIL — `web/src/main.ts:27`'s `new Signaling(location.origin)` is missing the required `clientId` argument. This is expected; Task 8 fixes it.

- [ ] **Step 3: Commit**

```bash
git add web/src/signaling.ts
git commit -m "feat(web): Signaling takes a caller-supplied clientId and an asPresenter join flag"
```

---

## Task 8: `web/src/main.ts` — wire `resolveClientId` + multi-host `hostIds`

**Files:**
- Modify: `web/src/main.ts`

**Interfaces:**
- Consumes: `resolveClientId()` (Task 6), `Signaling`'s new constructor (Task 7).
- Produces: nothing new for later tasks — this is a leaf file (the multi-presenter web-side behavior described in spec §6.5's last paragraph).

No dedicated test file exists for `main.ts` in this codebase (it's DOM/socket orchestration, verified manually — same as the original reconnection fix earlier in this project). Verify via the whole-workspace test/typecheck run in Step 3, plus the manual multi-presenter check in this plan's closing "Manual Verification" section.

- [ ] **Step 1: Add the `resolveClientId` import and use it in `enterRoom()`**

Modify `web/src/main.ts:1-10` (imports):

```typescript
import { genSlug, parseRoom, buildRTCConfiguration } from "./ice.js";
import { resolveClientId } from "./client-id.js";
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
```

Modify `web/src/main.ts:27`:

```typescript
  const signaling = new Signaling(location.origin, resolveClientId());
```

- [ ] **Step 2: Replace `hostId` with a `hostIds` set (spec §6.5: "de 'o host' pra 'os apresentadores'")**

Modify `web/src/main.ts:43` (was `let hostId: string | null = null;`):

```typescript
  // isHost per peer currently in the room (excludes self) -- enough to
  // derive "how many viewers" without any extra server support.
  const peerRoles = new Map<string, boolean>();
  // Every presenter's peer id currently in the room -- a Set, not a single
  // id, because a room can now have more than one (spec 2 §6.5: joining an
  // existing room by link grants an extra presenter). Lets a viewer's
  // empty-state message say whether *any* presenter is even there to ask,
  // and lets manual retry renegotiate with all of them, not just one.
  const hostIds = new Set<string>();
```

Modify `web/src/main.ts:52-57` (was `syncHostId`):

```typescript
  const syncHostIds = (): void => {
    hostIds.clear();
    for (const [id, isHost] of peerRoles) {
      if (isHost) hostIds.add(id);
    }
  };
```

Modify `web/src/main.ts:63-76` (was `updateEmptyState`):

```typescript
  const updateEmptyState = (): void => {
    if (selfIsHost || streaming) {
      setEmptyState(app, null);
      return;
    }
    setEmptyState(
      app,
      hostIds.size > 0
        ? "Ninguém está transmitindo no momento. Peça para o host compartilhar a tela."
        : "O host não está conectado à sala. Assim que ele entrar, a transmissão aparece aqui automaticamente.",
      hostIds.size > 0 ? () => { for (const id of hostIds) reconnect(id); } : undefined,
    );
  };
```

Modify every remaining call site of the old function name: replace each literal occurrence of `syncHostId();` with `syncHostIds();` — three occurrences, inside the `room-joined` handler (was line 210), the `peer-joined` handler (was line 234), and the `peer-left` handler (was line 259). No other change on those lines.

Modify `web/src/main.ts:257` (inside the `peer-left` handler, was `if (m.id === hostId) streaming = false;`):

```typescript
    if (hostIds.has(m.id)) streaming = false;
```

- [ ] **Step 3: Run the whole-workspace check**

Run: `cd web && npx tsc --noEmit -p tsconfig.json && npm test`
Expected: PASS — typecheck clean (Task 7's dangling error from Step 2 is now fixed), all existing `web/` tests green.

- [ ] **Step 4: Commit**

```bash
git add web/src/main.ts
git commit -m "feat(web): support more than one presenter per room (hostId -> hostIds)"
```

---

## Task 9: Desktop main process — session-token + prefs IPC

**Files:**
- Modify: `desktop/main/index.js`
- Modify: `desktop/preload/index.js`
- Modify: `desktop/renderer/vsbl-desktop.d.ts`

**Interfaces:**
- Produces: IPC `session:get-token` (no args → `string`), `prefs:get` (no args → `DesktopPrefs`), `prefs:set` (`Partial<DesktopPrefs>` → `DesktopPrefs`). Bridged as `window.vsblDesktop.getSessionToken(): Promise<string>`, `.getPrefs(): Promise<DesktopPrefs>`, `.setPrefs(patch: DesktopPrefs): Promise<DesktopPrefs>`. Also produces the `readPrefsSync()` main-process helper, reused directly (not via IPC) by Task 12's `createWindow()`. Task 11 consumes `getSessionToken`/`getPrefs`/`setPrefs` from the renderer side.

`desktop/main/index.js` is plain JS with no test framework wired (this repo's existing pattern — see `desktop/tsconfig.json`, which covers only `renderer/`). Verification here is a syntax check plus a manual check folded into this plan's closing "Manual Verification" section — the same approach spec 1 used for Electron-only glue code.

- [ ] **Step 1: Add the `crypto` require and the token/prefs IPC handlers**

Modify `desktop/main/index.js:1-2` (add `crypto` to the requires):

```javascript
const { app, BrowserWindow, ipcMain, desktopCapturer, Menu, clipboard, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
```

Insert after `desktop/main/index.js:149` (`ipcMain.on('audio:stop', ...)` ends) and before `desktop/main/index.js:151` (`ipcMain.handle('save:file', ...)`):

```javascript
const SESSION_FILE = path.join(app.getPath('userData'), 'session.json');
const PREFS_FILE = path.join(app.getPath('userData'), 'prefs.json');

ipcMain.handle('session:get-token', () => {
  try {
    const { token } = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf-8'));
    if (typeof token === 'string' && token) return token;
  } catch {
    // File doesn't exist yet, or is corrupted -- generate a fresh one.
  }
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(SESSION_FILE, JSON.stringify({ token }));
  return token;
});

function readPrefsSync() {
  try {
    return JSON.parse(fs.readFileSync(PREFS_FILE, 'utf-8'));
  } catch {
    return {};
  }
}

ipcMain.handle('prefs:get', () => readPrefsSync());

ipcMain.handle('prefs:set', (_event, patch) => {
  const next = { ...readPrefsSync(), ...patch };
  fs.writeFileSync(PREFS_FILE, JSON.stringify(next));
  return next;
});
```

- [ ] **Step 2: Bridge both in preload**

Modify `desktop/preload/index.js` — add inside the `contextBridge.exposeInMainWorld('vsblDesktop', { ... })` object, after `checkPlatformSupported`:

```javascript
  getSessionToken: () => ipcRenderer.invoke('session:get-token'),
  getPrefs: () => ipcRenderer.invoke('prefs:get'),
  setPrefs: (patch) => ipcRenderer.invoke('prefs:set', patch),
```

- [ ] **Step 3: Add ambient types**

Modify `desktop/renderer/vsbl-desktop.d.ts` — add a new top-level interface next to `PlatformCheckResult`:

```typescript
  interface DesktopPrefs {
    qualityId?: string;
    fps?: number;
    excludePid?: number | null;
    alwaysOnTop?: boolean;
  }
```

And inside `Window.vsblDesktop`, after `checkPlatformSupported(): Promise<PlatformCheckResult>;`:

```typescript
      getSessionToken(): Promise<string>;
      getPrefs(): Promise<DesktopPrefs>;
      setPrefs(patch: DesktopPrefs): Promise<DesktopPrefs>;
```

- [ ] **Step 4: Syntax-check the main process file and typecheck the renderer**

Run: `cd desktop && node --check main/index.js && node --check preload/index.js && npx tsc --noEmit -p tsconfig.json`
Expected: no errors (the renderer typecheck exercises the new `vsbl-desktop.d.ts` types even though nothing calls them yet — Task 11 does).

- [ ] **Step 5: Commit**

```bash
git add desktop/main/index.js desktop/preload/index.js desktop/renderer/vsbl-desktop.d.ts
git commit -m "feat(desktop): add session-token and prefs IPC (main + preload + types)"
```

---

## Task 10: Desktop main process — close-confirm + global stop hotkey

**Files:**
- Modify: `desktop/main/index.js`
- Modify: `desktop/preload/index.js`
- Modify: `desktop/renderer/vsbl-desktop.d.ts`

**Interfaces:**
- Produces: one-way IPC `share:phase-changed` (renderer → main, `string` phase), bridged as `window.vsblDesktop.notifyPhaseChanged(phase: string): void`. Event `hotkey:stop` (main → renderer), bridged as `window.vsblDesktop.onStopHotkey(cb: () => void): () => void`. Task 11 consumes both.

Same testing caveat as Task 9 — plain JS main process, syntax-check + manual verification only.

- [ ] **Step 1: Track `currentPhase`, register/unregister the hotkey, and guard window close**

Modify `desktop/main/index.js:1` (add `dialog`, `globalShortcut` to the electron require):

```javascript
const { app, BrowserWindow, ipcMain, desktopCapturer, Menu, clipboard, screen, dialog, globalShortcut } = require('electron');
```

Insert after the `let currentWindowMode = 'setup';` / `let savedSetupBounds = null;` block (`desktop/main/index.js:57-58`), before `function applyWindowMode(...)`:

```javascript
const STOP_HOTKEY = 'Control+Alt+Shift+P';
let currentPhase = 'setup';

ipcMain.on('share:phase-changed', (event, phase) => {
  currentPhase = phase;
  const isSharing = phase === 'live' || phase === 'switching';
  if (isSharing && !globalShortcut.isRegistered(STOP_HOTKEY)) {
    globalShortcut.register(STOP_HOTKEY, () => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win) win.webContents.send('hotkey:stop');
    });
  } else if (!isSharing && globalShortcut.isRegistered(STOP_HOTKEY)) {
    globalShortcut.unregister(STOP_HOTKEY);
  }
});
```

Modify `createWindow()` (`desktop/main/index.js:94-129`) to add the close guard right after the `win.loadFile(...)` line:

```javascript
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // Spec 2 §6.2: a close during an active share (or mid-switch, since the
  // old source is still live until the switch completes) would otherwise
  // silently cut off every viewer with no warning.
  win.on('close', (event) => {
    if (currentPhase !== 'live' && currentPhase !== 'switching') return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question',
      buttons: ['Cancelar', 'Fechar mesmo assim'],
      defaultId: 0,
      cancelId: 0,
      message: 'Um compartilhamento está ativo',
      detail: 'Fechar a janela agora encerra a transmissão para quem estiver assistindo.',
    });
    if (choice !== 1) event.preventDefault();
  });
```

Add near the bottom, after `app.on('window-all-closed', () => app.quit());` (`desktop/main/index.js:770`):

```javascript
app.on('will-quit', () => globalShortcut.unregisterAll());
```

- [ ] **Step 2: Bridge both in preload**

Modify `desktop/preload/index.js` — add after the `setPrefs` line from Task 9:

```javascript
  notifyPhaseChanged: (phase) => ipcRenderer.send('share:phase-changed', phase),
  onStopHotkey: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('hotkey:stop', listener);
    return () => ipcRenderer.removeListener('hotkey:stop', listener);
  },
```

- [ ] **Step 3: Add ambient types**

Modify `desktop/renderer/vsbl-desktop.d.ts` — add after `setPrefs(patch: DesktopPrefs): Promise<DesktopPrefs>;`:

```typescript
      notifyPhaseChanged(phase: string): void;
      onStopHotkey(cb: () => void): () => void;
```

- [ ] **Step 4: Syntax-check and typecheck**

Run: `cd desktop && node --check main/index.js && node --check preload/index.js && npx tsc --noEmit -p tsconfig.json`
Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add desktop/main/index.js desktop/preload/index.js desktop/renderer/vsbl-desktop.d.ts
git commit -m "feat(desktop): confirm before closing mid-share, add global stop hotkey"
```

---

## Task 11: Desktop renderer — wire clientId/prefs at boot, persist prefs, hotkey/phase IPC

**Files:**
- Modify: `desktop/renderer/state/store.ts`
- Modify: `desktop/renderer/services/session.ts`
- Modify: `desktop/renderer/main.tsx`
- Modify: `desktop/renderer/app/App.tsx`
- Modify: `desktop/test/App.test.tsx`

**Interfaces:**
- Consumes: `getSessionToken`/`getPrefs`/`setPrefs`/`notifyPhaseChanged`/`onStopHotkey` (Tasks 9–10); `Signaling`'s new constructor (Task 7).
- Produces: `AppState.alwaysOnTop: boolean` (Task 12's `LivePanel.tsx` reads/writes it). `createSession(store: Store, clientId: string): SessionApi` (was `createSession(store: Store)`) — `SessionApi.joinRoom(slug: string, password?: string, asPresenter?: boolean): Promise<RoomReadyInfo>` gains its third param, defaulting to `true` (Task 13's `App.tsx` change calls it with an explicit slug).

- [ ] **Step 1: Add `alwaysOnTop` to `AppState`**

Modify `desktop/renderer/state/store.ts` — in the `AppState` interface, after `audio: AudioState;`:

```typescript
  audio: AudioState;
  alwaysOnTop: boolean;
  error: string | null;
```

And in `DEFAULT_STATE`, after `audio: { status: "unavailable", reason: "no-app-selected" },`:

```typescript
  audio: { status: "unavailable", reason: "no-app-selected" },
  alwaysOnTop: false,
  error: null,
```

- [ ] **Step 2: Thread `clientId` and `asPresenter` through `services/session.ts`**

Modify `desktop/renderer/services/session.ts:26-44` (the `SessionApi` interface doc/signature for `joinRoom`):

```typescript
export interface SessionApi {
  /** Generates a local slug (idempotent) and reflects its name/color into
   * the store, without connecting to anything -- spec §4.3: the room name
   * shows in the setup view before "Ir ao vivo" is clicked. */
  ensureLocalRoom(): string;
  /** Connects and joins an explicit slug (creating the room if it's new),
   * resolving once room-joined confirms. Rejects after JOIN_TIMEOUT_MS or
   * on error-msg -- spec §4.4 step 2. asPresenter defaults to true: the
   * desktop app has no viewer mode, so every room it joins -- whether it
   * created the room or is joining one by link (spec 2 §6.5) -- it joins
   * to present. Exposed mainly for the --verify-e2e harness (Task 21) and
   * the "Entrar com um link" UI (Task 13); the "Ir ao vivo"-from-scratch
   * flow uses connect() below instead. */
  joinRoom(slug: string, password?: string, asPresenter?: boolean): Promise<RoomReadyInfo>;
  /** connect() is joinRoom() under ensureLocalRoom()'s locally-generated
   * slug -- what the real "Ir ao vivo" flow (Task 19) calls. */
  connect(password?: string): Promise<RoomReadyInfo>;
  offerStreamToAllPeers(stream: MediaStream): void;
  replaceVideoTrack(track: MediaStreamTrack): Promise<void>;
  stopSharing(): void;
  leaveRoom(): void;
}
```

Modify `desktop/renderer/services/session.ts:46` (function signature):

```typescript
export function createSession(store: Store, clientId: string): SessionApi {
```

Modify `desktop/renderer/services/session.ts:157` (was `function joinRoom(slug: string, password?: string): Promise<RoomReadyInfo> {`):

```typescript
  function joinRoom(slug: string, password?: string, asPresenter = true): Promise<RoomReadyInfo> {
```

Modify `desktop/renderer/services/session.ts:163` (was `signaling = new Signaling(SIGNALING_URL);`):

```typescript
    signaling = new Signaling(SIGNALING_URL, clientId);
```

Modify `desktop/renderer/services/session.ts:239` (was `s.onConnect(() => s.joinRoom(slug, currentPassword));`):

```typescript
      s.onConnect(() => s.joinRoom(slug, currentPassword, asPresenter));
```

- [ ] **Step 3: Resolve the token and saved prefs before the first render**

Modify `desktop/renderer/main.tsx` (full file):

```typescript
import { createRoot } from "react-dom/client";
import "./app.css";
import { createStore, DEFAULT_STATE } from "./state/store.js";
import { createSession } from "./services/session.js";
import { createCapture } from "./services/capture.js";
import { App } from "./app/App.js";
import { setupHarness } from "./harness/index.js";

// Wrapped in an async function rather than a top-level await: esbuild's
// --format=iife build (desktop/package.json's build:renderer script) does
// not support top-level await.
async function main(): Promise<void> {
  const [clientId, prefs] = await Promise.all([
    window.vsblDesktop.getSessionToken(),
    window.vsblDesktop.getPrefs(),
  ]);
  const store = createStore({
    ...DEFAULT_STATE,
    qualityId: prefs.qualityId ?? DEFAULT_STATE.qualityId,
    fps: prefs.fps ?? DEFAULT_STATE.fps,
    excludePid: prefs.excludePid ?? DEFAULT_STATE.excludePid,
    alwaysOnTop: prefs.alwaysOnTop ?? DEFAULT_STATE.alwaysOnTop,
  });
  const session = createSession(store, clientId);
  const capture = createCapture(store);

  setupHarness(store, session, capture);

  const root = document.getElementById("root");
  if (!root) throw new Error("#root not found");
  createRoot(root).render(<App store={store} session={session} capture={capture} />);
}

void main();
```

- [ ] **Step 4: Send `share:phase-changed`, listen for the stop hotkey, and persist prefs from `App.tsx`**

Modify `desktop/renderer/app/App.tsx` — insert after `handleToggleExpand`'s `useCallback` block (i.e. after the line `}, [store]);` that closes it, before `if (state.phase === "switching")`):

```typescript
  // Spec 2 §6.1/§6.2/§6.3: keep the main process's close-confirm/hotkey
  // guard and the persisted prefs file in sync with the live store.
  useEffect(() => {
    window.vsblDesktop.notifyPhaseChanged(state.phase);
  }, [state.phase]);

  useEffect(() => window.vsblDesktop.onStopHotkey(() => void handleParar()), [handleParar]);

  useEffect(() => {
    void window.vsblDesktop.setPrefs({
      qualityId: state.qualityId,
      fps: state.fps,
      excludePid: state.excludePid,
      alwaysOnTop: state.alwaysOnTop,
    });
  }, [state.qualityId, state.fps, state.excludePid, state.alwaysOnTop]);
```

- [ ] **Step 5: Update `App.test.tsx`'s mock and add coverage for the three new effects**

Modify `desktop/test/App.test.tsx:35-44` (the `beforeEach` mock):

```typescript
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
```

Add three new tests, inside `describe("App", ...)`, after the existing "Parar stops capture..." test:

```typescript
  it("notifies the main process of every phase change", async () => {
    const store = createStore();
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);
    expect(window.vsblDesktop.notifyPhaseChanged).toHaveBeenCalledWith("setup");

    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.click(screen.getByText("Ir ao vivo"));

    await waitFor(() => expect(window.vsblDesktop.notifyPhaseChanged).toHaveBeenLastCalledWith("live"));
  });

  it("stops sharing when the main process reports the global stop hotkey", async () => {
    let hotkeyCb: (() => void) | null = null;
    (window as any).vsblDesktop.onStopHotkey = vi.fn((cb: () => void) => {
      hotkeyCb = cb;
      return () => {};
    });
    const store = createStore();
    store.patch({ phase: "live", mode: "compact" });
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    expect(hotkeyCb).not.toBeNull();
    hotkeyCb!();
    await waitFor(() => expect(store.getSnapshot().phase).toBe("setup"));
    expect(capture.stopShare).toHaveBeenCalledTimes(1);
    expect(session.stopSharing).toHaveBeenCalledTimes(1);
  });

  it("persists quality/fps/excludePid/alwaysOnTop to prefs.json whenever any of them change", async () => {
    const store = createStore();
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);
    (window.vsblDesktop.setPrefs as ReturnType<typeof vi.fn>).mockClear();

    store.patch({ fps: 60 });
    await waitFor(() =>
      expect(window.vsblDesktop.setPrefs).toHaveBeenLastCalledWith({
        qualityId: store.getSnapshot().qualityId,
        fps: 60,
        excludePid: store.getSnapshot().excludePid,
        alwaysOnTop: store.getSnapshot().alwaysOnTop,
      }),
    );
  });
```

- [ ] **Step 6: Run the desktop test suite and typecheck**

Run: `cd desktop && npm test && npx tsc --noEmit -p tsconfig.json`
Expected: PASS — all files green, including the 3 new `App.test.tsx` cases; typecheck clean (confirms `session.ts`'s new `clientId` param and `SessionApi.joinRoom`'s new 3rd param don't break `fakeSession()`'s existing 2-arg mock in `App.test.tsx`, since it's optional).

- [ ] **Step 7: Commit**

```bash
git add desktop/renderer/state/store.ts desktop/renderer/services/session.ts desktop/renderer/main.tsx desktop/renderer/app/App.tsx desktop/test/App.test.tsx
git commit -m "feat(desktop): resolve session token + saved prefs at boot, persist prefs, wire close-confirm/hotkey IPC"
```

---

## Task 12: Desktop — always-on-top toggle (main + preload + `LivePanel`)

**Files:**
- Modify: `desktop/main/index.js`
- Modify: `desktop/preload/index.js`
- Modify: `desktop/renderer/vsbl-desktop.d.ts`
- Modify: `desktop/renderer/views/LivePanel.tsx`
- Modify: `desktop/test/LivePanel.test.tsx`

**Interfaces:**
- Consumes: `AppState.alwaysOnTop` (Task 11).
- Produces: IPC `window:set-always-on-top` (`boolean` → `boolean`), bridged as `window.vsblDesktop.setAlwaysOnTop(value: boolean): Promise<boolean>`. Leaf feature — nothing later depends on it.

- [ ] **Step 1: Add the IPC handler and apply the saved pref at window creation**

Modify `desktop/main/index.js` — insert the handler right after the `ipcMain.handle('window:set-mode', ...)` block (`desktop/main/index.js:88-92`):

```javascript
ipcMain.handle('window:set-always-on-top', (event, value) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win) win.setAlwaysOnTop(!!value);
  return !!value;
});
```

Modify `createWindow()` (`desktop/main/index.js:94-100`, the start of the function) to read prefs before constructing the window, and pass `alwaysOnTop` into the `BrowserWindow` constructor options:

```javascript
function createWindow() {
  // Removes the default File/Edit/View/Window/Help menu bar -- this app has
  // no use for it (no text editing, no window-menu commands) and it just
  // adds visual clutter above the picker/sharing UI.
  Menu.setApplicationMenu(null);

  const prefs = readPrefsSync();

  const win = new BrowserWindow({
    width: 1000,
    height: 640,
    minWidth: 860,
    minHeight: 560,
    show: !isHarnessMode,
    alwaysOnTop: prefs.alwaysOnTop === true,
```

(The rest of the `BrowserWindow` options block — `icon`, `webPreferences` — stays as-is.)

- [ ] **Step 2: Bridge in preload**

Modify `desktop/preload/index.js` — add after the `onStopHotkey` block from Task 10:

```javascript
  setAlwaysOnTop: (value) => ipcRenderer.invoke('window:set-always-on-top', value),
```

- [ ] **Step 3: Add ambient type**

Modify `desktop/renderer/vsbl-desktop.d.ts` — add after `onStopHotkey(cb: () => void): () => void;`:

```typescript
      setAlwaysOnTop(value: boolean): Promise<boolean>;
```

- [ ] **Step 4: Write the failing test**

Modify `desktop/test/LivePanel.test.tsx:8-15` (the `beforeEach` mock, add `setAlwaysOnTop`):

```typescript
beforeEach(() => {
  // AudioMeter's rAF loop subscribes to this (final-review fix #5); LivePanel
  // renders AudioMeter unconditionally, so any render needs the bridge mocked.
  (window as any).vsblDesktop = {
    copyToClipboard: vi.fn(),
    onVisibilityChange: vi.fn(() => () => {}),
    setAlwaysOnTop: vi.fn().mockResolvedValue(true),
  };
});
```

Modify `desktop/test/LivePanel.test.tsx:3` (add `waitFor` to the RTL import):

```typescript
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
```

Add a new test, inside `describe("LivePanel", ...)`, after the "toggles mute..." test:

```typescript
  it("toggles always-on-top through the main process and the store", async () => {
    const store = createStore();
    store.patch({ mode: "compact" });
    render(<LivePanel store={store} capture={fakeCapture()} onTrocarTela={() => {}} onParar={() => {}} onToggleExpand={() => {}} />);
    fireEvent.click(screen.getByLabelText("sempre no topo"));
    await waitFor(() => expect(store.getSnapshot().alwaysOnTop).toBe(true));
    expect(window.vsblDesktop.setAlwaysOnTop).toHaveBeenCalledWith(true);
  });
```

- [ ] **Step 5: Run it, verify it fails**

Run: `cd desktop && npx vitest run test/LivePanel.test.tsx`
Expected: FAIL — no element with label "sempre no topo" exists yet.

- [ ] **Step 6: Add the toggle button to `LivePanel.tsx`**

Modify `desktop/renderer/views/LivePanel.tsx:2` (add `useCallback` to the React import):

```typescript
import { useCallback, useEffect, useRef } from "react";
```

Modify `desktop/renderer/views/LivePanel.tsx` — insert after the `videoRef`/`expanded` declarations and the existing `useEffect` (before `const viewerCount = ...`):

```typescript
  const handleToggleAlwaysOnTop = useCallback(async () => {
    const next = !store.getSnapshot().alwaysOnTop;
    await window.vsblDesktop.setAlwaysOnTop(next);
    store.patch({ alwaysOnTop: next });
  }, [store]);
```

Modify the `.live-panel__actions` block (`desktop/renderer/views/LivePanel.tsx:63-78`) to add the toggle button between "Parar" and the expand toggle:

```tsx
        <div className="live-panel__actions">
          <button type="button" id="switch-source-btn" onClick={onTrocarTela}>
            Trocar tela
          </button>
          <button type="button" id="stop-share-btn" onClick={onParar}>
            Parar
          </button>
          <button
            type="button"
            id="always-on-top-btn"
            onClick={() => void handleToggleAlwaysOnTop()}
            aria-pressed={state.alwaysOnTop}
            aria-label={state.alwaysOnTop ? "desativar sempre no topo" : "sempre no topo"}
          >
            📌
          </button>
          <button
            type="button"
            id="toggle-expand-btn"
            onClick={onToggleExpand}
            aria-label={expanded ? "modo compacto" : "expandir"}
          >
            {expanded ? "⤡" : "⤢"}
          </button>
        </div>
```

- [ ] **Step 7: Run the tests, verify they pass**

Run: `cd desktop && npx vitest run test/LivePanel.test.tsx`
Expected: PASS (existing tests + the new one). Also run `node --check desktop/main/index.js` and `cd desktop && npx tsc --noEmit -p tsconfig.json` to confirm the main-process/type changes are clean.

- [ ] **Step 8: Commit**

```bash
git add desktop/main/index.js desktop/preload/index.js desktop/renderer/vsbl-desktop.d.ts desktop/renderer/views/LivePanel.tsx desktop/test/LivePanel.test.tsx
git commit -m "feat(desktop): add always-on-top toggle, persisted in prefs.json"
```

---

## Task 13: Desktop — join-by-link ("Entrar com um link") in `SetupView`/`App`

**Files:**
- Modify: `desktop/renderer/views/SetupView.tsx`
- Modify: `desktop/renderer/app/App.tsx`
- Modify: `desktop/test/SetupView.test.tsx`
- Modify: `desktop/test/App.test.tsx`

**Interfaces:**
- Consumes: `SessionApi.joinRoom` (Task 11), `parseRoom` (`web/src/ice.ts`, unchanged).
- Produces: nothing later depends on — this is the plan's final feature task, closing out spec §6.5 and acceptance criterion 9.

- [ ] **Step 1: Write the failing `SetupView` tests**

Modify `desktop/test/SetupView.test.tsx` — add these tests inside `describe("SetupView", ...)`, after the existing "shows no Cancelar button..." test:

```typescript
  it("shows entry-mode tabs by default, but not when reused for 'trocar tela' (onCancel set)", () => {
    const store = createStore();
    const { rerender } = render(<SetupView store={store} onGoLive={() => {}} />);
    expect(screen.getByText("Entrar com um link")).toBeInTheDocument();

    rerender(<SetupView store={store} onGoLive={() => {}} onCancel={() => {}} submitLabel="Confirmar" />);
    expect(screen.queryByText("Entrar com um link")).not.toBeInTheDocument();
  });

  it("extracts the slug from a pasted room URL and calls onGoLive with it", async () => {
    const store = createStore();
    const onGoLive = vi.fn();
    render(<SetupView store={store} onGoLive={onGoLive} />);
    fireEvent.click(screen.getByText("Entrar com um link"));

    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.change(screen.getByLabelText(/link ou código/i), {
      target: { value: "https://vmi3248034.contaboserver.net/room/abcdefghijkl" },
    });
    fireEvent.click(screen.getByText("Ir ao vivo"));
    expect(onGoLive).toHaveBeenCalledWith(undefined, "abcdefghijkl");
  });

  it("treats a bare pasted slug (no URL) the same as a full link", async () => {
    const store = createStore();
    const onGoLive = vi.fn();
    render(<SetupView store={store} onGoLive={onGoLive} />);
    fireEvent.click(screen.getByText("Entrar com um link"));

    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.change(screen.getByLabelText(/link ou código/i), { target: { value: "abcdefghijkl" } });
    fireEvent.click(screen.getByText("Ir ao vivo"));
    expect(onGoLive).toHaveBeenCalledWith(undefined, "abcdefghijkl");
  });

  it("disables 'Ir ao vivo' in join mode until a link/slug is entered, even with a source selected", async () => {
    const store = createStore();
    render(<SetupView store={store} onGoLive={() => {}} />);
    fireEvent.click(screen.getByText("Entrar com um link"));
    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    expect(screen.getByText("Ir ao vivo")).toBeDisabled();
  });
```

- [ ] **Step 2: Run it, verify it fails**

Run: `cd desktop && npx vitest run test/SetupView.test.tsx`
Expected: FAIL — no "Entrar com um link" element exists yet.

- [ ] **Step 3: Rewrite `SetupView.tsx`**

```tsx
// desktop/renderer/views/SetupView.tsx
import { useEffect, useState } from "react";
import { useAppState } from "../state/useAppState.js";
import { RoomChip } from "./RoomChip.js";
import { SourcePicker } from "./SourcePicker.js";
import { QUALITY_PRESETS, DEFAULT_QUALITY_ID, FPS_OPTIONS, DEFAULT_FPS } from "../../../web/src/quality.js";
import { parseRoom } from "../../../web/src/ice.js";
import type { Store } from "../state/store.js";

/** Accepts either a full room URL (any origin -- pasted links may point at
 * a different deployment during testing) or a bare slug. Falls back to the
 * trimmed input verbatim when it's neither a parseable room URL nor empty,
 * letting the server's own slug validation (signaling/src/app.ts) be the
 * single source of truth for what's actually a valid slug. */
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
  onGoLive,
  onCancel,
  submitLabel = "Ir ao vivo",
}: {
  store: Store;
  onGoLive: (password?: string, joinSlug?: string) => void;
  onCancel?: () => void;
  submitLabel?: string;
}): JSX.Element {
  const state = useAppState(store);
  const [password, setPassword] = useState("");
  const [commsApps, setCommsApps] = useState<CommsApp[]>([]);
  // "Entrar com um link" only makes sense for the very first setup screen --
  // reusing SetupView for "trocar tela" (onCancel set) is about picking a
  // new source in the SAME room already joined, not a chance to join a
  // different one (spec 2 §6.5).
  const [entryMode, setEntryMode] = useState<"create" | "join">("create");
  const [joinInput, setJoinInput] = useState("");

  useEffect(() => {
    void window.vsblDesktop.listCommsApps().then(setCommsApps);
  }, []);

  // A room stays open across "Parar compartilhamento" (spec §4.4) -- its
  // password was already fixed at creation, so the field is locked once a
  // slug/URL already exists from a previous "Ir ao vivo" in this run.
  const roomAlreadyOpen = state.url !== null;
  const isJoinMode = !onCancel && entryMode === "join";

  const handleSubmit = (): void => {
    if (isJoinMode) {
      const slug = parseRoomInput(joinInput);
      if (!slug) return;
      onGoLive(password || undefined, slug);
      return;
    }
    onGoLive(roomAlreadyOpen ? undefined : password || undefined);
  };

  return (
    <div className="setup-view">
      <section className="setup-view__sources">
        <SourcePicker store={store} />
      </section>
      <aside className="setup-view__panel">
        {!onCancel && (
          <div className="setup-view__mode-tabs" role="tablist">
            <button
              type="button"
              id="entry-mode-create"
              role="tab"
              aria-selected={entryMode === "create"}
              onClick={() => setEntryMode("create")}
            >
              Criar sala
            </button>
            <button
              type="button"
              id="entry-mode-join"
              role="tab"
              aria-selected={entryMode === "join"}
              onClick={() => setEntryMode("join")}
            >
              Entrar com um link
            </button>
          </div>
        )}

        {isJoinMode ? (
          <label className="setup-view__field">
            Link ou código da sala
            <input
              id="join-link-input"
              type="text"
              value={joinInput}
              onChange={(e) => setJoinInput(e.target.value)}
              placeholder="https://.../room/abcdefghijkl"
            />
          </label>
        ) : (
          <div className="setup-view__room">
            <RoomChip roomName={state.roomName} url={state.url} onCopy={() => window.vsblDesktop.copyToClipboard(state.url ?? "")} />
          </div>
        )}

        <label className="setup-view__password">
          senha {isJoinMode ? "(se a sala pedir)" : "(opcional)"}
          <input
            id="room-password"
            type="password"
            value={!isJoinMode && roomAlreadyOpen ? "" : password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={!isJoinMode && roomAlreadyOpen}
            placeholder={!isJoinMode && roomAlreadyOpen ? "definida na criação da sala" : ""}
          />
        </label>

        <label className="setup-view__field">
          Excluir o áudio deste app do compartilhamento
          <select
            id="exclude-select"
            value={state.excludePid ?? ""}
            onChange={(e) => store.patch({ excludePid: e.target.value ? Number(e.target.value) : null })}
          >
            <option value="">Nenhum</option>
            {commsApps.map((app) => (
              <option key={app.pid} value={app.pid}>
                {app.exeName}
              </option>
            ))}
          </select>
        </label>

        <div className="setup-view__quality-row">
          <label className="setup-view__field">
            Qualidade
            <select id="quality-select" value={state.qualityId} onChange={(e) => store.patch({ qualityId: e.target.value })}>
              {QUALITY_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
            </select>
          </label>
          <label className="setup-view__field">
            Taxa de quadros
            <select id="fps-select" value={state.fps} onChange={(e) => store.patch({ fps: Number(e.target.value) })}>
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
            <button type="button" id="cancel-btn" className="setup-view__cancel" onClick={onCancel}>
              Cancelar
            </button>
          )}
          <button
            type="button"
            id="go-live-btn"
            className="setup-view__go-live"
            disabled={!state.selectedSourceId || state.phase === "starting" || (isJoinMode && !joinInput.trim())}
            onClick={handleSubmit}
          >
            {submitLabel}
          </button>
        </div>
      </aside>
    </div>
  );
}
```

- [ ] **Step 4: Run the `SetupView` tests, verify they pass**

Run: `cd desktop && npx vitest run test/SetupView.test.tsx`
Expected: PASS (all tests, including the 4 new ones).

- [ ] **Step 5: Write the failing `App` join-flow test**

Modify `desktop/test/App.test.tsx` — add this test after the three new ones from Task 11 (inside `describe("App", ...)`):

```typescript
  it("joins an existing room by link instead of creating a new one, in join mode", async () => {
    const store = createStore();
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Entrar com um link"));
    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.change(screen.getByLabelText(/link ou código/i), { target: { value: "abcdefghijkl" } });
    fireEvent.click(screen.getByText("Ir ao vivo"));

    await waitFor(() => expect(store.getSnapshot().phase).toBe("live"));
    expect(session.joinRoom).toHaveBeenCalledWith("abcdefghijkl", undefined);
    expect(session.connect).not.toHaveBeenCalled();
  });
```

- [ ] **Step 6: Run it, verify it fails**

Run: `cd desktop && npx vitest run test/App.test.tsx`
Expected: FAIL — `handleSetupSubmit` doesn't accept/forward a `joinSlug` yet, so `session.joinRoom` is never called (only `session.connect`).

- [ ] **Step 7: Wire `App.tsx`'s `handleSetupSubmit` to the join-by-link path**

Modify `desktop/renderer/app/App.tsx:28-84` (the whole `handleSetupSubmit` callback):

```typescript
  const handleSetupSubmit = useCallback(
    async (password?: string, joinSlug?: string) => {
      const snapshot = store.getSnapshot();
      if (!snapshot.selectedSourceId) return;

      if (snapshot.phase === "switching") {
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
        store.patch({ phase: "live" });
        return;
      }

      // Spec §4.4: "Ir ao vivo" is one transaction -- a room-open failure
      // never starts capture, and a capture failure never leaves a room
      // open that this action itself created.
      const hadRoomBefore = snapshot.url !== null;
      store.patch({ phase: "starting", error: null });
      if (!hadRoomBefore) {
        try {
          if (joinSlug) {
            await session.joinRoom(joinSlug, password);
          } else {
            await session.connect(password);
          }
        } catch {
          store.patch({
            phase: "setup",
            error: joinSlug ? "Não foi possível entrar nessa sala." : "Não foi possível abrir a sala.",
          });
          return;
        }
      }
      try {
        const s = store.getSnapshot();
        const stream = await capture.startShare({
          sourceId: s.selectedSourceId!,
          excludePid: s.excludePid,
          qualityId: s.qualityId,
          fps: s.fps,
        });
        session.offerStreamToAllPeers(stream);
        window.vsblDesktop.reportShareStarted({ hasAudio: stream.getAudioTracks().length > 0 });
        await window.vsblDesktop.setWindowMode("compact");
        store.patch({ phase: "live", mode: "compact" });
      } catch (err) {
        if (!hadRoomBefore) session.leaveRoom();
        const message = `Falha ao iniciar o compartilhamento: ${(err as Error).message}`;
        window.vsblDesktop.reportShareFailed(message);
        store.patch({ phase: "setup", error: message });
      }
    },
    [store, session, capture],
  );
```

Modify `desktop/renderer/app/App.tsx:118-139` (the two `<SetupView onGoLive=...>` call sites), to forward the new `joinSlug` argument:

```typescript
  if (state.phase === "switching") {
    return (
      <SetupView
        store={store}
        onGoLive={(p, joinSlug) => void handleSetupSubmit(p, joinSlug)}
        onCancel={() => void handleCancelSwitch()}
        submitLabel="Confirmar"
      />
    );
  }
  if (state.phase === "live" || state.phase === "stopping") {
    return (
      <LivePanel
        store={store}
        capture={capture}
        onTrocarTela={() => void handleTrocarTela()}
        onParar={() => void handleParar()}
        onToggleExpand={() => void handleToggleExpand()}
      />
    );
  }
  return <SetupView store={store} onGoLive={(p, joinSlug) => void handleSetupSubmit(p, joinSlug)} />;
```

- [ ] **Step 8: Run the full desktop suite, verify everything passes**

Run: `cd desktop && npm test && npx tsc --noEmit -p tsconfig.json`
Expected: PASS — every file, including the new `App.test.tsx` join-flow test.

- [ ] **Step 9: Commit**

```bash
git add desktop/renderer/views/SetupView.tsx desktop/renderer/app/App.tsx desktop/test/SetupView.test.tsx desktop/test/App.test.tsx
git commit -m "feat(desktop): join an existing room by link as an additional presenter"
```

---

## Manual Verification (Windows)

The following spec §9 acceptance criteria involve real OS behavior (window chrome, global hotkeys, multi-process interop) that this plan's automated tests cannot exercise, and must be checked by hand on Windows before calling spec 2 done — same approach used for spec 1's Electron-only items.

1. **Criterion 1** — close and reopen the packaged app; confirm `userData/session.json` keeps the same `token` across the restart (open the file, note the value, restart, re-open, compare).
2. **Criteria 2/3** — start sharing, stop the `signaling` container (`docker compose restart signaling` on the VPS, or locally against a dev signaling instance), restart it, and confirm the app auto-reconnects as host without a manual restart. Then: leave a room empty for under 5 minutes and rejoin — same slug should still be there with the same presenter role. (Task 4's integration tests already cover this at the protocol level with a real Postgres; this step confirms it end-to-end through the real app.)
3. **Criterion 4** — leave a room empty for 5+ real minutes (or use the VPS's `signaling` logs to confirm the reaper's `DELETE` ran), then try the same slug again — it should behave as a brand-new room.
4. **Criterion 5** — change quality/fps/excluded app/always-on-top, close and reopen the app, confirm all four come back as last set.
5. **Criterion 6** — start sharing, try to close the window: confirm the confirm dialog appears and "Cancelar" keeps the window open. Then stop sharing and close the window: confirm no dialog appears.
6. **Criterion 7** — start sharing, press `Ctrl+Alt+Shift+P` while the app is *not* focused: confirm sharing stops. Confirm the same key combo does nothing when not sharing.
7. **Criterion 8** — on the VPS (or a local `docker compose up -d --build` with a throwaway `.env`), confirm `postgres` comes up healthy and `signaling`'s logs show the migration applying with no manual step.
8. **Criterion 9** — open two desktop app instances (e.g. two Windows user sessions, or one packaged + one `npm start` in a second `userData` dir), share from the first, copy its room link, paste it into the second app's "Entrar com um link" and go live there too. Confirm a browser viewer on that room sees both video tiles simultaneously.
9. **Criterion 10** — with one of the two apps above sharing, open the room link in a plain browser tab: confirm it joins as a viewer only (no share controls, no presenter behavior) — `web/` never sends `asPresenter` (Task 8), so this should already hold, but confirm it visually.
