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
