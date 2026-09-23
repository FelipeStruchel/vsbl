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
