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
