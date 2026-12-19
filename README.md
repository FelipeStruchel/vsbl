# vsbl — P2P low-latency screen sharing

Signaling + STUN/TURN on a US VPS; **all media flows directly peer-to-peer**
between browsers in Brazil. Mesh from the host — one `RTCPeerConnection` per viewer.

- Design spec: `docs/superpowers/specs/2026-09-01-p2p-screen-sharing-design.md`
- Implementation plan: `docs/superpowers/plans/2026-09-01-p2p-screen-sharing-mvp.md`
- Deploy: `DEPLOY.md`

## Local dev

```bash
# terminal 1 — signaling on :8080
cd signaling && npm install && TURN_HOST=localhost TURN_SECRET=dev npm run dev

# terminal 2 — web on :5173 (proxies /socket.io -> :8080)
cd web && npm install && npm run dev
```

Open `http://localhost:5173`, **Criar sala**, **Entrar na sala**, share your screen,
then open the same `/room/<slug>` URL in a second window.

## Full stack (Docker)

```bash
cp .env.example .env          # set DOMAIN + TURN_SECRET (openssl rand -hex 32)
docker network create caddy   # once per host
docker compose -f docker-compose.yml -f docker-compose.local.yml up -d --build
# open http://localhost:8080
```

The services are `site` (static web + `/download/` + `/socket.io` proxy, plain
HTTP), `signaling` (Socket.IO relay + ephemeral TURN credentials), `postgres`,
and `coturn` (STUN/TURN, host network). TLS and ports 80/443 are not part of
this stack: in production a reverse proxy that serves every site on the host
owns them and reaches `site` as `vsbl-site:80` on the shared `caddy` Docker
network. `./scripts/smoke.sh` checks that public HTTPS deploy.

## Tests

```bash
cd signaling && npm test      # room registry, TURN minting, socket.io integration
cd web && npm test            # slug / ICE helpers
```

## Out of scope for the MVP

Codec forcing (VP9/H.264), adaptive bitrate, jitter/loss health UI, automatic
ICE-restart, separate mic channel, mobile tuning, TURN over TLS on `:5349`.
