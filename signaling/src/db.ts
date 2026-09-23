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
