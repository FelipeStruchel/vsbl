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
