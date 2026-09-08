import { createApp } from "./app.js";

const port = Number(process.env.PORT ?? 8080);
if (!Number.isFinite(port)) throw new Error("PORT must be a number");

const turnTtlSeconds = Number(process.env.TURN_TTL_SECONDS ?? 43200);
if (!Number.isFinite(turnTtlSeconds)) throw new Error("TURN_TTL_SECONDS must be a number");

const { httpServer } = createApp({
  turnSecret: process.env.TURN_SECRET ?? "",
  turnHost: process.env.TURN_HOST ?? "localhost",
  turnTtlSeconds,
});

httpServer.listen(port, () => {
  console.log(`signaling listening on :${port}`);
});
