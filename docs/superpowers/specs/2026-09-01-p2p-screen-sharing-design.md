# SPEC-001 (Design): P2P Low-Latency Screen Sharing — MVP Vertical Slice

> Refinamento implementável de [`spec.md`](../../../spec.md) (SPEC-001).
> Escopo desta iteração: **Approach A — fatia vertical fim-a-fim, mesh-ready.**
> Data: 2026-09-01

---

## 1. Objetivo desta fatia

Provar a aposta arquitetural central da SPEC-001 **end-to-end, na VPS real**:

- Sinalização e NAT traversal rodam na VPS (EUA); **toda a mídia trafega direto entre peers no Brasil**.
- Um **host** compartilha tela + áudio do sistema; um ou mais **viewers** assistem no navegador, sem instalar nada.
- Deploy reproduzível via Docker Compose.

O que **não** entra nesta fatia (adiado, ver §13): forçar codec VP9/H.264, bitrate adaptativo, indicador de saúde (jitter/perda), reconexão automática com ICE-restart, canal de microfone isolado, tuning mobile, TURN sobre TLS na porta 443.

## 2. Contexto e decisões herdadas (resumo do WHY)

- VPS nos EUA: RTT alto para o Brasil (~130–180 ms). Um SFU centralizaria a mídia e adicionaria ~300 ms ida-e-volta.
- **Decisão:** P2P Mesh com a VPS atuando **exclusivamente no plano de controle** (Signaling + STUN/TURN). O RTT dos EUA afeta apenas o handshake SDP/ICE (~0,5 s no início da sessão). A mídia flui BR↔BR (latência local 10–40 ms).
- Topologia **mesh**: o host mantém **um `RTCPeerConnection` por viewer**. Testamos com 2 participantes; o modelo de sala já suporta N sem reescrita. Teto prático = `N × bitrate` no upload do host (documentado em §13).

## 3. Realidade da VPS (levantamento em 2026-09-01)

| Item | Estado |
|---|---|
| Host | Contabo, Ubuntu 24.04, IP público **<IP_DA_VPS>**, FQDN **vmi3248034.contaboserver.net** (único domínio; sem controle de DNS para subdomínios) |
| Docker | 29.4.1 + Compose v5.1.3; usuário `<usuario>` no grupo `docker` → **funciona sem sudo** |
| sudo | `<usuario>` está no grupo `sudo`, com senha (disponível para os passos de deploy) |
| Borda atual | **nginx** de sistema em `:80/:443`, cert Let's Encrypt válido até **2026-11-18**, faz proxy para o app `minha-vps` (frontend `:3001`, backend `:3000`) |
| Decisão do dono | `minha-vps` **pode ser desligado** (não está funcional, sem plano de retomada agora). nginx: **backup da config + `stop`/`disable`** |
| Também rodando | `frps` (túnel FRP) em `:7000`; fail2ban com jails `sshd` e `nginx-botsearch`; containers `postgres`/`redis`/`worker` |
| Firewall de host | **Ausente** (`ufw` não instalado; nftables só tem tabelas geridas pelo Docker). Filtragem de entrada = **painel da Contabo** (ação do dono, ver §12) |
| Recursos | ~9,5 GB RAM livres, ~155 GB disco livre |

**Preservado intocado:** jail `sshd` do fail2ban, túnel `frps`, containers `postgres`/`redis`. A jail `nginx-botsearch` ficará ociosa após desativar o nginx (inofensivo — ver §13).

## 4. Arquitetura

### 4.1 Topologia

```
        vmi3248034.contaboserver.net (Contabo, EUA) — PLANO DE CONTROLE APENAS
        +----------------------------------------------------------+
        |  docker compose (usuário: <usuario>, rootless)             |
        |                                                          |
        |  caddy      :80/:443   TLS automático, serve web/, WS    |
        |  signaling  :8080 (interno ao compose)  Socket.io        |
        |  coturn     network_mode: host                           |
        |               :3478 udp+tcp (STUN/TURN)                  |
        |               :49152-49251 udp (relay)                   |
        +----------------------------------------------------------+
             |  wss://  handshake SDP/ICE (~0,5 s, RTT até EUA)
             |  https:// fetch de credenciais TURN efêmeras
     +-------+--------+                              +----------------+
     | Host (Brasil)  | ====== mídia P2P direta ==== | Viewer (Brasil)|
     | getDisplayMedia|   (srflx via STUN, ou        | <video>        |
     +----------------+    relay via TURN)           +----------------+
```

### 4.2 Componentes

| Serviço | Imagem base | Rede | Papel |
|---|---|---|---|
| `caddy` | `caddy:2-alpine` (multi-stage: build do web com `node:22-alpine`) | bridge, publica `:80`/`:443` | TLS automático (ACME) para o FQDN; serve `web/dist` na **raiz do domínio**; `reverse_proxy /socket.io/* → signaling:8080` com upgrade WebSocket |
| `signaling` | `node:22-alpine` | bridge, **sem publicar porta** (`expose: 8080`) | Servidor Socket.io: ciclo de vida de salas + relay SDP/ICE + emissão de credenciais TURN efêmeras |
| `coturn` | `coturn/coturn:4.6-alpine` | **`network_mode: host`** | STUN + TURN (UDP/TCP em `:3478`), faixa de relay `49152–49251/udp` |

- **nginx → Caddy.** Como `minha-vps` fica desligado, o Caddy assume `:80/:443` e a app de screen-share é servida na **raiz** (`https://vmi3248034.contaboserver.net/`, sala em `/room/<slug>`). Sem prefixo de path, sem ajuste de `base` no Vite/router.
- **VPS = plano de controle.** O RTT dos EUA atinge só o handshake. A mídia é sempre direta BR↔BR (ou via relay TURN na própria VPS quando P2P falha — aí sim passa pelos EUA, situação a evitar e detectável em `chrome://webrtc-internals`).

### 4.3 Fluxo de dados (handshake → mídia)

1. Navegador carrega `https://vmi3248034.contaboserver.net/` → app estática servida pelo Caddy.
2. Usuário cria sala → cliente gera `slug`, navega para `/room/<slug>`, abre Socket.io em `wss://<host>/` (path `/socket.io/`).
3. `join-room {slug}` → servidor: primeiro socket da sala = **host**; demais = **viewers**. Responde `room-joined {selfId, isHost, peers[], iceServers}`; emite `peer-joined {id,isHost}` aos demais.
4. `iceServers` já vem com **credenciais TURN efêmeras** (HMAC, TTL 12 h).
5. **Host** (tem a stream de `getDisplayMedia`): para cada viewer (existente + cada `peer-joined`), cria `RTCPeerConnection`, `addTrack` de cada track da stream ativa, `createOffer`, envia `signal {to: viewerId, data:{sdp}}`.
6. Servidor faz relay do `signal` **somente para `to`**, e somente se `to` está na mesma sala.
7. **Viewer**: ao receber `signal` com offer → `setRemoteDescription`, `createAnswer`, devolve `signal {to: hostId, data:{sdp}}`; no evento `track` → `videoEl.srcObject = event.streams[0]`.
8. Ambos os lados fazem trickle ICE: `onicecandidate` → `signal {to, data:{candidate}}`.
9. Mídia flui P2P (par de candidatos `srflx`/`host`), ou via `relay` se necessário.
10. `disconnect` → servidor emite `peer-left {id}`; peers fecham aquele `RTCPeerConnection` e removem o tile.

## 5. Plano de Sinalização (Node + TypeScript + Socket.io)

### 5.1 Máquina de estado de sala (`signaling/src/rooms.ts`)

Módulo **puro**, sem dependência de transporte, testável isoladamente.

- Estado: `Map<slug, Map<socketId, { isHost: boolean }>>`.
- `join(slug, socketId)`: se a sala não existe ou está vazia → esse peer é **host**; senão **viewer**. Idempotente por `socketId`.
- `leave(socketId)`: remove de qualquer sala; se a sala fica vazia, descarta a entrada (sem estado fantasma).
- `peers(slug)`, `roomOf(socketId)`, `isInSameRoom(a, b)`.
- **Sem migração de host** no MVP: se o host sai, viewers recebem `peer-left` do host e a UI mostra "host desconectado".

### 5.2 Eventos

| Evento | Direção | Payload |
|---|---|---|
| `join-room` | client → server | `{ slug: string }` |
| `room-joined` | server → client | `{ selfId, isHost, peers: {id,isHost}[], iceServers: RTCIceServer[] }` |
| `peer-joined` | server → demais da sala | `{ id, isHost }` |
| `signal` | client → server → `to` | `{ to: string, data: { sdp } \| { candidate } }` (`data` é blob opaco) |
| `peer-left` | server → demais da sala | `{ id }` |
| `error` | server → client | `{ code, message }` (slug inválido, etc.) |

### 5.3 Regras de relay e segurança

- `signal` só é entregue a `to` **se `roomOf(from) === roomOf(to)`** — bloqueia injeção cross-room.
- O servidor **não interpreta** o conteúdo de `data` (SDP/ICE são opacos).
- Slug: gerado no cliente, `[a-z0-9-]{8,}` (ex.: 3 palavras ou base32 de 8+ chars). É o único controle de acesso à sala no MVP (coerente com "Ephemeral Rooms" da SPEC-001). Rate-limit de criação: adiado (§13).
- `.env` com segredos fora do git (`.gitignore`).

## 6. NAT Traversal (coturn)

### 6.1 Rede e portas

- **`network_mode: host`** — evita que o Docker publique uma faixa de ~16 mil regras iptables para o relay; o coturn faz bind direto nas portas do host.
- Portas: `3478/udp` + `3478/tcp` (STUN + TURN), faixa de relay **`49152–49251/udp`** (100 portas — folga larga para sessões relay simultâneas de grupos pequenos, e estreita o bastante para uma regra única de firewall).
- **TURNS (`:5349` TLS): adiado para a Fase 2** (ver §6.4). Motivo: `turn:...?transport=tcp` em `:3478` já derrota firewalls que bloqueiam UDP, cobrindo a grande maioria dos casos de CGNAT — sem custo de gestão de certificado dentro do coturn.

### 6.2 `coturn/turnserver.conf` — pontos obrigatórios

Com `network_mode: host`, o coturn lê as interfaces da VPS diretamente. Para não anunciar IPs internos nem escolher candidatos ICE errados no relay, declarar **explicitamente**:

```ini
listening-ip=0.0.0.0
external-ip=<IP_DA_VPS>
realm=vmi3248034.contaboserver.net

listening-port=3478
min-port=49152
max-port=49251

use-auth-secret
# static-auth-secret NÃO fica no arquivo (versionado); é injetado em runtime
# via --static-auth-secret=${TURN_SECRET} no command: do serviço (Compose lê do .env)

fingerprint
no-cli
no-tlsv1
no-tlsv1_1
# TLS/DTLS desligados nesta fase (sem cert no coturn); habilitar na Fase 2
no-tls
no-dtls
```

`listening-ip`, `external-ip` e `realm` ficam **literais no `.conf`** (não são segredo, o alvo é fixo). Só o `static-auth-secret` entra por argumento de linha de comando, a partir do `.env`.

### 6.3 Ephemeral TURN credentials (`signaling/src/turn.ts`)

Padrão "TURN REST API" (`use-auth-secret` do coturn), módulo **puro e determinístico** (recebe `now`):

```
username   = String(Math.floor(now/1000) + ttlSeconds)      # ex.: TTL 12h
credential = base64( HMAC_SHA1(TURN_SECRET, username) )
```

- `buildIceServers(host, secret, now)` retorna:
  - `{ urls: "stun:<host>:3478" }`
  - `{ urls: ["turn:<host>:3478?transport=udp", "turn:<host>:3478?transport=tcp"], username, credential }`
- Entregue ao cliente dentro de `room-joined`. Teste unitário: vetor HMAC conhecido + aritmética de expiração.

### 6.4 Ciclo de vida de certificados (Fase 2, quando habilitar TURNS)

Ao desativar nginx/certbot, os certs em `/etc/letsencrypt` **deixam de renovar**. Portanto, **não** apontar o coturn para `/etc/letsencrypt`. Quando o TURNS `:5349` for habilitado, escolher uma das opções:

1. **Volume compartilhado `caddy_data`** montado read-only no container do coturn; `cert=`/`pkey=` apontam para o cert que o Caddy já gerencia e renova automaticamente para o FQDN exato. Após renovação, `docker compose restart coturn` (cron semanal) para recarregar.
2. **Post-renew hook no Caddy** que copia `fullchain`/`privkey` renovados para o diretório do coturn e dispara o restart.

Opção 1 é a preferida (menos partes móveis). Fica registrada aqui para não recair no `/etc/letsencrypt`.

## 7. Cliente Web (Vite + vanilla TypeScript)

### 7.1 Estrutura de módulos

```
web/src/
  main.ts        landing (criar/entrar) + roteamento path → view de sala
  signaling.ts   wrapper tipado do socket.io-client (eventos de §5.2)
  rtc.ts         gerenciador de conexões — um RTCPeerConnection por peer remoto
  host.ts        getDisplayMedia({ video:{ frameRate:60 }, audio:true }); publica tracks para cada viewer
  viewer.ts      ontrack → anexa stream a um tile <video>
  ui.ts          grid de tiles, botão fullscreen, slider de volume por peer, botão "reconectar" por tile
  ice.ts         (helper puro) parse de room, montagem de RTCConfiguration a partir do iceServers recebido
```

### 7.2 Fluxo Host

- `getDisplayMedia` é chamado **uma vez**. A `MediaStream` fica guardada em referência **de módulo**:

```typescript
let activeStream: MediaStream | null = null;
// ...após captura:
activeStream = await navigator.mediaDevices.getDisplayMedia({
  video: { frameRate: 60 }, audio: true,
});
```

- Ao disparar `peer-joined` (ou ao processar os `peers` já presentes), para cada viewer:

```typescript
const pc = createPeerConnection(viewerId);
activeStream?.getTracks().forEach(track => pc.addTrack(track, activeStream!));
const offer = await pc.createOffer();
await pc.setLocalDescription(offer);
signaling.emit("signal", { to: viewerId, data: { sdp: pc.localDescription } });
```

- Se `getDisplayMedia` for negado/cancelado: tela de erro com botão "tentar de novo". No MVP o papel de host exige uma stream (sem fallback para host-sem-vídeo).
- `track.onended` (usuário clica em "parar compartilhamento" do navegador) → host fecha todos os `RTCPeerConnection` e mostra tela "compartilhamento encerrado". Os viewers detectam via `connectionstatechange` (`disconnected`/`failed`) e exibem o botão "reconectar".

### 7.3 Fluxo Viewer

- Ao receber `signal` com offer → `setRemoteDescription`, `createAnswer`, `setLocalDescription`, devolve `signal {to: hostId, data:{sdp}}`.
- `pc.ontrack` → `tile.videoEl.srcObject = event.streams[0]`; elemento com `autoplay playsinline`.
- Trickle ICE nos dois sentidos.
- `pc.onconnectionstatechange === "failed"` → mostra botão "reconectar" no tile (recria o `RTCPeerConnection` para aquele peer). Sem retry automático no MVP.

### 7.4 UI e Autoplay Policy

- **Gesto do usuário obrigatório.** Navegadores Chromium bloqueiam `play()` com áudio sem interação prévia no DOM. O viewer entra na sala por um **botão explícito "Entrar na sala"**; esse clique é a ativação que autoriza `videoEl.play()` com áudio para os tiles criados depois.
- Fallback: se `videoEl.play()` rejeitar, exibir overlay "clique para ativar o áudio" sobre o tile.
- Controles por tile: fullscreen, slider de volume individual. **Sem** medidor de jitter/perda nesta fase.
- **Áudio do sistema** só é capturado quando o host escolhe "Tela inteira" + "compartilhar áudio do sistema" (Chrome/Windows). Canal de microfone isolado: adiado.

## 8. Estrutura do repositório

```
vsbl/
  docker-compose.yml         caddy | signaling | coturn
  .env.example               DOMAIN, TURN_SECRET   (IP/realm ficam literais em coturn/turnserver.conf)
  .gitignore                 .env, node_modules, web/dist, backup/
  Caddyfile
  caddy/Dockerfile           stage1 node build (web) → stage2 caddy, COPY dist → /srv
  signaling/
    package.json  tsconfig.json  Dockerfile
    src/{index,rooms,turn}.ts
    test/{rooms,turn,integration}.test.ts
  web/
    package.json  vite.config.ts  index.html
    src/{main,signaling,rtc,host,viewer,ui,ice}.ts
    test/{ice}.test.ts
  coturn/turnserver.conf
  scripts/smoke.sh           checagens pós-deploy
  backup/                    snapshot da config nginx (gerado no deploy; gitignored)
  DEPLOY.md
  docs/superpowers/specs/2026-09-01-p2p-screen-sharing-design.md   (este arquivo)
```

## 9. Docker Compose (forma)

```yaml
services:
  caddy:
    build: { context: ., dockerfile: caddy/Dockerfile }
    ports: ["80:80", "443:443"]
    environment:
      DOMAIN: ${DOMAIN}
    volumes:
      - caddy_data:/data
      - caddy_config:/config
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
    depends_on: [signaling]
    restart: unless-stopped

  signaling:
    build: ./signaling
    expose: ["8080"]
    environment:
      TURN_SECRET: ${TURN_SECRET}
      TURN_HOST: ${DOMAIN}
      TURN_TTL_SECONDS: "43200"
    restart: unless-stopped

  coturn:
    image: coturn/coturn:4.6-alpine
    network_mode: host
    volumes:
      - ./coturn/turnserver.conf:/etc/coturn/turnserver.conf:ro
    command: >
      -c /etc/coturn/turnserver.conf
      --static-auth-secret=${TURN_SECRET}
    restart: unless-stopped

volumes:
  caddy_data:
  caddy_config:
```

`Caddyfile` (forma):

```
{$DOMAIN} {
  encode zstd gzip
  @ws path /socket.io/*
  reverse_proxy @ws signaling:8080
  root * /srv
  file_server
  try_files {path} /index.html
}
```

## 10. Estratégia de testes (TDD)

Escrever teste antes da implementação em cada unidade abaixo.

| Alvo | Tipo | Cobertura |
|---|---|---|
| `signaling/src/rooms.ts` | unitário | join designa host ao primeiro; viewers depois; dedupe por socketId; `leave` limpa sala vazia; `isInSameRoom` |
| `signaling/src/turn.ts` | unitário | `credential` bate com vetor HMAC-SHA1 conhecido para `now` fixo; `username`/expiração corretos; formato de `iceServers` |
| `signaling/src/index.ts` | integração | sobe servidor em porta efêmera; 2 `socket.io-client`: `join-room` → ambos veem o outro; `signal {to:B}` chega **só** em B; `disconnect` de A → B recebe `peer-left`; `signal` cross-room é descartado |
| `web/src/ice.ts` | unitário | `parseRoom("/room/abc")`; `buildRTCConfiguration(iceServers)` |
| `scripts/smoke.sh` | e2e infra | `curl -fsS https://$DOMAIN/` = 200; handshake `wss://$DOMAIN/socket.io/`; `turnutils_stunclient $DOMAIN`; `turnutils_uclient` com credencial emitida |

**Validação manual (dono), critério de aceite — ver §14.** Orquestração de `RTCPeerConnection` + `getDisplayMedia` são APIs de navegador, cobertas pela validação manual (Playwright fica para depois).

## 11. Procedimento de deploy (`DEPLOY.md`)

1. **Painel Contabo:** abrir as portas de §12.
2. **Backup + desativar nginx:**
   ```bash
   sudo tar czf ~/nginx-backup-$(date +%F).tgz /etc/nginx
   cp /etc/nginx/sites-enabled/minha-vps ./backup/     # snapshot no repo
   sudo systemctl stop nginx && sudo systemctl disable nginx
   ```
3. **Enviar o repo** para `~/vsbl` na VPS via `rsync` sobre o alias ssh `minha-vps`.
4. **Configurar `.env`:**
   ```bash
   cp .env.example .env
   # DOMAIN=vmi3248034.contaboserver.net
   # TURN_SECRET=$(openssl rand -hex 32)
   ```
   (IP público e realm já estão literais em `coturn/turnserver.conf`.)
5. `docker compose up -d --build`
6. `./scripts/smoke.sh`
7. Validação manual em 2 navegadores no Brasil (§14).

**Rollback:** `docker compose down`; `sudo systemctl enable --now nginx` (config intacta).

## 12. Firewall — painel Contabo (ação do dono)

| Porta | Protocolo | Uso |
|---|---|---|
| 80 | TCP | ACME HTTP-01 + redirect |
| 443 | TCP | HTTPS + WSS (signaling) |
| 3478 | UDP | STUN + TURN |
| 3478 | TCP | TURN sobre TCP (fallback a bloqueio de UDP) |
| 5349 | TCP | reservado para TURNS na Fase 2 (pode abrir já) |
| 49152–49251 | UDP | faixa de relay do coturn |

## 13. Riscos e itens adiados

| Item | Encaminhamento |
|---|---|
| Caddy ACME com rate-limit | Fallback: montar o cert existente `/etc/letsencrypt` no Caddy até a próxima janela ACME |
| TURNS `:5349` fora do MVP | Fase 2 com volume `caddy_data` compartilhado no coturn (§6.4) |
| Jail `nginx-botsearch` ociosa | Inofensivo; criar jail para log do Caddy depois |
| Sem rate-limit na criação de sala | Adiado; slug suficientemente não-adivinhável para o MVP |
| Banda de upload do host (mesh, N viewers) | Teto = `N × bitrate`. Testar com 2; documentar limite observado |
| Credencial TURN expira em 12 h (sessão mais longa) | Aceitável no MVP; refresh de credencial é Fase 2 |
| Sem migração de host | Se o host cai, a sala precisa ser recriada. Aceitável no MVP |
| Features adiadas | forçar codec VP9/H.264, bitrate adaptativo, indicador de saúde, ICE-restart automático, mic isolado, tuning mobile, TURN em `:443` |

## 14. Critérios de aceite do MVP

1. App acessível em `https://vmi3248034.contaboserver.net/`; criar sala leva a `/room/<slug>`.
2. Dois navegadores no Brasil entram na mesma sala; após o viewer clicar **"Entrar na sala"**, ele **vê o vídeo e ouve o áudio** do host (host compartilhando "Tela inteira" + áudio do sistema).
3. Em `chrome://webrtc-internals`, o par de candidatos selecionado é `typ host` ou `typ srflx` (**não** `relay`) numa rede doméstica normal.
4. Forçando bloqueio de UDP (simulação de firewall), a conexão ainda estabelece via `typ relay` no `:3478`.
5. Queda do WebSocket: o Socket.io reconecta e o viewer volta a receber a stream (re-join + recriação do `RTCPeerConnection`; sem exigir reload).
6. `scripts/smoke.sh` passa inteiro.
7. Stack sobe com `docker compose up -d --build` sem passos manuais além do `.env` e do firewall.
