# Deploy — vsbl on the Contabo VPS

Target: `vmi3248034.contaboserver.net` (<IP_DA_VPS>), user `<usuario>`, ssh alias
`minha-vps`. The stack runs rootless via Docker — only step 2 (and the nginx
restore in **Rollback**) needs `sudo`.

This is the exact cutover runbook (design spec §11 + §12).

> **Since the reverse-proxy split:** TLS and ports 80/443 are owned by a separate
> edge Caddy that serves every site on the VPS (its own private repo, compose and
> deploy). This stack no longer publishes 80/443: its `site` container serves the
> web build, `/download/` and the `/socket.io` proxy over plain HTTP and joins the
> external Docker network `caddy` as `vsbl-site`. The edge proxies the vsbl domain
> to `vsbl-site:80`. Step 2 below describes the original cutover, when Caddy still
> lived here; the ACME notes in step 5 now apply to the edge. The live
`./scripts/smoke.sh` run and the §14 acceptance walk happen here **on the VPS** —
that is Task 10, executed by a human after this task lands.

## 1. Open the Contabo panel firewall

Do this first, in the Contabo web panel (the deploy cannot do it for you). Spec §12:

| Port        | Proto | Purpose                                  |
|-------------|-------|-----------------------------------------|
| 80          | TCP   | ACME HTTP-01 + HTTP→HTTPS redirect       |
| 443         | TCP   | HTTPS + WSS signaling                    |
| 3478        | UDP   | STUN + TURN                              |
| 3478        | TCP   | TURN over TCP (UDP-block fallback)       |
| 5349        | TCP   | reserved for Phase-2 TURNS (may open now)|
| 49152–49251 | UDP   | coturn relay port range                  |

## 2. Free :80/:443 — back up and stop nginx

```bash
ssh minha-vps
sudo tar czf ~/nginx-backup-$(date +%F).tgz /etc/nginx
mkdir -p backup && sudo cp /etc/nginx/sites-enabled/minha-vps backup/ 2>/dev/null || true
sudo systemctl stop nginx && sudo systemctl disable nginx
```

`sshd` and its fail2ban jail, the `frps` tunnel, and the postgres/redis containers
already on the box are left untouched. The `nginx-botsearch` jail goes idle —
harmless (spec §13). See **Rollback** below to bring nginx back.

## 3. Copy the repo to the VPS

```bash
# from a workstation checkout of this repo
rsync -az --delete \
  --exclude node_modules --exclude .git --exclude .env --exclude .superpowers \
  ./ minha-vps:~/vsbl/
```

## 4. Configure `.env` on the VPS

```bash
ssh minha-vps
cd ~/vsbl
cp .env.example .env
sed -i "s/^TURN_SECRET=.*/TURN_SECRET=$(openssl rand -hex 32)/" .env
sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 32)/" .env
# DOMAIN is already vmi3248034.contaboserver.net. The public IP and realm are
# literal in coturn/turnserver.conf — nothing else to edit.
```

`.env` keys (from `.env.example`): `DOMAIN`, `TURN_SECRET`, `POSTGRES_PASSWORD` (added by
spec 2 — the `postgres` service and `signaling`'s `DATABASE_URL` both read it; an empty
value means the `postgres` container comes up with a blank password). Compose passes
`TURN_SECRET` to `signaling` and `coturn`, and `DOMAIN` as `signaling`'s
`TURN_HOST`.

## 5. Build and start

```bash
docker network inspect caddy >/dev/null 2>&1 || docker network create caddy
docker compose up -d --build
docker compose ps            # site, signaling, coturn, postgres all "running"
```

The edge Caddy (separate repo) must route the vsbl domain to `vsbl-site:80`; the
Let's Encrypt certificate is issued and renewed there.

`signaling` applies every `migrations/*.sql` file (in order) against `postgres` on every
boot — idempotent, so this is safe on every redeploy, not just the first one. If
`signaling` crash-loops with `ENOENT` reading `/app/migrations`, the image's Dockerfile
lost its `COPY migrations/ ./migrations/` step (only `dist/` is copied otherwise).

**Caddy ACME requirements** (edge Caddy): the FQDN must resolve publicly to this VPS, and inbound
`:80` **and** `:443` must be open (step 1). Caddy answers the ACME HTTP-01 challenge
on `:80` and serves TLS on `:443`; no public DNS or no open `:80` → no certificate.

**If ACME is rate-limited** (spec §13): as a stopgap, mount the still-valid certbot
cert left from the old nginx setup and point Caddy at it explicitly instead of
letting Caddy manage TLS.

`Caddyfile` (stopgap only):

```
{$DOMAIN} {
	tls /etc/letsencrypt/live/vmi3248034.contaboserver.net/fullchain.pem /etc/letsencrypt/live/vmi3248034.contaboserver.net/privkey.pem
	# ...rest unchanged...
}
```

The edge's compose file — add to its `caddy` service:

```yaml
    volumes:
      - /etc/letsencrypt:/etc/letsencrypt:ro
```

Revert both once the ACME window reopens: with nginx/certbot disabled these certs
stop renewing, so the stopgap is temporary by design (spec §6.4 / §13). Do **not**
point coturn at `/etc/letsencrypt` — that is the §6.4 trap.

## 6. Smoke test

```bash
cd ~/vsbl
set -a; source .env; set +a       # exports DOMAIN + TURN_SECRET for step 4 of the script
./scripts/smoke.sh
```

Expected final line: `smoke: all checks passed`. `DOMAIN` defaults to
`vmi3248034.contaboserver.net`; `CURL_OPTS` defaults to `-fsS` (public CA cert — use
`-fsS -k` only against a local self-signed stack). The script only needs `docker`
and `curl` on the VPS — it runs throwaway `coturn/coturn:4.6-alpine` and
`node:24-alpine` containers on the host network for the STUN/TURN checks, so no
host-level Node.js install is required.

**Note:** since `DOMAIN` is this VPS's own hostname, running the script *on this
VPS* resolves `DOMAIN` to `127.0.1.1` via `/etc/hosts` for the STUN/TURN checks —
coturn correctly refuses to relay to a loopback peer, so check 4 only proves the
shared secret and allocation succeed, not a full two-peer relay. The real relay
path is exercised by two independent browsers in the acceptance walk below.

## 7. Acceptance walk — spec §14 (two browsers in Brazil)

Needs a second person / second network in Brazil. Record pass/fail for each item:

1. App reachable at `https://vmi3248034.contaboserver.net/`; **Criar sala** navigates
   to `/room/<slug>`.
2. Two browsers in Brazil join the same room; after the viewer clicks
   **Entrar na sala** it **sees the video and hears the audio** of the host (host
   sharing "Tela inteira" / "Entire screen" + "share system audio").
3. In `chrome://webrtc-internals`, the selected candidate pair is `typ host` or
   `typ srflx` — **not** `relay` — on a normal home network (media flows direct
   BR↔BR, the US VPS only relays signaling).
4. Forcing a UDP block on the viewer (restrictive network / firewall sim), the
   connection still establishes via `typ relay` on `:3478` (TURN-over-TCP fallback).
5. WebSocket drop — kill the viewer's Wi-Fi briefly: Socket.IO reconnects and the
   viewer's stream resumes (re-join + `RTCPeerConnection` re-created, no page reload).
6. `./scripts/smoke.sh` passes end to end.
7. The stack came up from `docker compose up -d --build` with no manual steps beyond
   `.env` (step 4) and the firewall (step 1).

Any failure → treat it as a bug: reproduce, fix in the owning module with a test,
`rsync` + `docker compose up -d --build`, re-verify.

## Rollback

```bash
cd ~/vsbl
docker compose down
sudo systemctl enable --now nginx   # only if the edge Caddy is also down
```

nginx config was only stopped/disabled, never modified, so it returns as-is. If you
applied the step-5 cert stopgap, first revert your manual edits to `Caddyfile` /
`docker-compose.yml` (or re-run the step-3 `rsync` from your workstation to restore
them) so the rollback leaves a clean tree.

## Hardening addendum — coturn relay denylist

`coturn/turnserver.conf` ships **with** a relay denylist baked in. Without it, on
this internet-facing VPS the shared-secret TURN server would otherwise relay
packets to any peer address a client asks for — including the VPS's own loopback,
private, and Docker networks:

```ini
# coturn/turnserver.conf
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
no-multicast-peers
```

The §14 acceptance criteria pass with or without it, but it ships enabled from the
start so the server is never exposed to real users without it.
