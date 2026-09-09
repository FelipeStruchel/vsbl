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
docker compose up -d --build
set -a; source .env; set +a
./scripts/smoke.sh            # add DOMAIN=localhost CURL_OPTS="-fsS -k" for a local run
```

The three services are `caddy` (TLS edge + static web + `/socket.io` proxy),
`signaling` (Socket.IO relay + ephemeral TURN credentials), and `coturn`
(STUN/TURN, host network).

## Tests

```bash
cd signaling && npm test      # room registry, TURN minting, socket.io integration
cd web && npm test            # slug / ICE helpers
```

## Out of scope for the MVP

Codec forcing (VP9/H.264), adaptive bitrate, jitter/loss health UI, automatic
ICE-restart, separate mic channel, mobile tuning, TURN over TLS on `:5349`.
