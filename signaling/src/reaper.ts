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
