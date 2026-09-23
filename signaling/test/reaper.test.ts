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
