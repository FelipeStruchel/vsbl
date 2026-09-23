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

/** Wipes all rows between tests without dropping/recreating tables.
 * room_presenters was dropped by migration 002 (spec 3 retires the
 * presenter-permission table); CASCADE remains so rooms.owner_session_id's
 * FK to sessions never blocks a truncate ordering. */
export async function resetDb(p: Pool = getTestPool()): Promise<void> {
  await p.query("TRUNCATE sessions, rooms CASCADE");
}
