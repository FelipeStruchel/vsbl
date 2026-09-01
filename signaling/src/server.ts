import { createApp } from "./app.js";

const port = Number(process.env.PORT ?? 8080);

const { httpServer } = createApp({
  turnSecret: process.env.TURN_SECRET ?? "",
  turnHost: process.env.TURN_HOST ?? "localhost",
  turnTtlSeconds: Number(process.env.TURN_TTL_SECONDS ?? 43200),
});

httpServer.listen(port, () => {
  console.log(`signaling listening on :${port}`);
});
