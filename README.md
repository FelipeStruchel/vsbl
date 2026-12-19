# vsbl

Compartilhamento de tela entre amigos, com latência de chamada e não de transmissão ao vivo. Um
apresentador mostra a tela e o áudio do computador; quem tiver o link assiste no navegador, sem
instalar nada. O nome é "visible" sem as vogais.

O vídeo e o áudio vão direto de uma máquina para a outra (WebRTC P2P). O servidor só apresenta as
pontas e, quando a rede não deixa a conexão direta acontecer, repassa os pacotes por um TURN. Ele nunca
decodifica nem grava nada.

> Em uso pelo autor e amigos. Hoje existem três clientes: o app web (apresentador e espectador), o app
> Windows em Electron que está em produção, e um motor nativo em Rust que vai substituir o Electron.

## O que tem de interessante

- **Mídia fora do servidor.** A VPS cuida de sinalização, credenciais e relay de emergência. Com P2P
  direto, a banda de vídeo não passa por ela.
- **Áudio do sistema sem eco da chamada.** No Windows, o app captura o áudio de tudo **menos** do app de
  chamada (Discord, Teams e afins), com o modo de loopback por processo do WASAPI. Quem assiste ouve o
  jogo ou o vídeo, e não ouve a própria voz de volta.
- **Salas que sobrevivem a quedas.** Cada aparelho tem um token de sessão; ao reconectar, o servidor
  devolve o mesmo lugar na sala dentro de um período de tolerância, e uma sala vazia espera cinco
  minutos antes de sumir. Para retomar o lugar de alguém é preciso o `resumeToken` que só o servidor
  emite, então conhecer o `clientId` de outra pessoa não basta.
- **Várias pessoas compartilhando ao mesmo tempo.** Não existe papel fixo de host: compartilhar é um
  estado que qualquer participante liga e desliga, e quem assiste vê um grid com todos.
- **Credenciais de TURN que expiram.** O servidor de sinalização gera usuário e senha temporários
  (HMAC do segredo compartilhado com o coturn, válidos por 12 horas), no padrão de credenciais REST do
  TURN. Nenhuma senha de TURN fica no cliente.
- **Cada sala tem uma cor.** A identidade visual nasce de uma paleta de cinco cores; o nome e a cor da
  sala saem de um hash do link, então a mesma sala sempre parece a mesma em qualquer cliente.

## Arquitetura

```mermaid
flowchart LR
    E[proxy reverso<br/>TLS, fora deste repo]
    subgraph VPS["VPS (Docker Compose)"]
        C[site<br/>app web, /download]
        S[signaling<br/>Node + Socket.IO]
        P[(Postgres<br/>sessões e salas)]
        T[coturn<br/>STUN/TURN]
        C -- /socket.io --> S
        S --> P
    end

    H[Apresentador<br/>navegador, Electron ou motor Rust]
    V1[Espectador<br/>navegador]
    V2[Espectador<br/>navegador]

    E --> C
    H -- sinalização --> E
    V1 -- sinalização --> E
    V2 -- sinalização --> E
    H == "vídeo + áudio (WebRTC P2P)" ==> V1
    H == "vídeo + áudio (WebRTC P2P)" ==> V2
    H -. "relay só se o P2P falhar" .-> T
```

O apresentador abre uma conexão WebRTC por espectador (malha a partir de quem compartilha). Para os
grupos pequenos a que o projeto se destina, isso dispensa um servidor de mídia (SFU) e mantém a latência
no mínimo.

| Pasta | O que é |
| --- | --- |
| `web/` | App do navegador, apresentador e espectador. React 19, Vite e TypeScript, testes em Vitest. A camada de sinalização e WebRTC (`signaling.ts`, `rtc.ts`, `protocol.ts`) é o contrato de referência para todos os clientes. |
| `signaling/` | Servidor de sinalização em Node 24 com Socket.IO. Salas, senhas de sala, sessões por aparelho, período de tolerância na queda, limpeza de salas vazias e emissão das credenciais de TURN. Postgres 17 com `pg` puro e migrações SQL aplicadas no boot. |
| `desktop/` | App Windows em Electron e React. Reaproveita a camada WebRTC do `web/` por import relativo e soma um addon nativo em C++ para o áudio por processo. Instalador NSIS com atualização automática servida pela própria VPS. |
| `desktop-rs/` | Motor nativo em Rust, sem Chromium: captura (Windows Graphics Capture e WASAPI), encoder H.264 por hardware com fallback em software, Opus, WebRTC via libwebrtc e cliente Socket.IO. Tudo que é exclusivo do Windows fica atrás de `#[cfg(windows)]`, então compila e testa no Linux. |
| `site/`, `coturn/`, `docker-compose.yml` | A infraestrutura inteira em quatro serviços; o TLS fica com um proxy reverso à parte. |
| `tools/baseline/` | Bancada de medição de latência e consumo (ver abaixo). |
| `docs/` | Specs de design, planos de implementação, decisões e medições brutas. |

## Por que um motor nativo

O app Electron funciona, mas carrega um Chromium inteiro para capturar uma tela: instalador de 72 MB,
cerca de 595 MB de memória e 54% a 70% de um núcleo durante o compartilhamento. O objetivo do
`desktop-rs/` é trocar isso por um binário nativo, com prioridades na ordem: latência, previsibilidade
(p95 e p99 baixos, sem picos), tamanho e só então CPU e memória.

O caminho foi decidido por medição, não por gosto:

1. **Bancada própria.** Uma página pinta uma faixa de 32 bandas com o horário atual; o espectador real
   (o `web/` no Chrome) lê a faixa em cada frame com `requestVideoFrameCallback` e calcula a latência de
   vidro a vidro no mesmo relógio. O harness também mede CPU e memória de todos os processos e consegue
   degradar a rede (perda e atraso) para comparar motores sob estresse.
2. **Dois motores testados lado a lado.** `webrtc-rs` (Rust puro) e `libwebrtc` (o motor do Chrome, via
   o crate da LiveKit), os dois recebendo H.264 já codificado pela GPU. Em rede limpa empataram no
   transporte (cerca de 10 ms depois da captura); sob 2% de perda e 40 ms de atraso também ficaram dentro
   do ruído. A escolha foi o libwebrtc, pelo controle de congestionamento já testado em campo.
3. **O ajuste que mais pesou.** O apresentador envia a extensão RTP `playout-delay` com mínimo e máximo
   zero (um patch de uma linha no `webrtc-sys`, versionado em `desktop-rs/vendor/`). O Chrome do espectador
   deixa de segurar cerca de 60 ms de buffer. O custo, medido e documentado, é perder mais frames quando a
   rede perde pacotes.

Resultado do motor sem interface contra o Electron 0.1.4, mesma máquina, mesmo espectador, 1080p:

| | Electron 0.1.4 | Motor Rust |
| --- | --- | --- |
| Latência p50 / p95 / p99 a 60 fps | 73-78 / 84-90 / 85-91 ms | 30-36 / 37-43 / 37-43 ms |
| CPU durante o compartilhamento | 54-70% de um núcleo | 11-19% de um núcleo |
| Memória | ~595 MB | ~90 MB |
| Tamanho | instalador de 72,5 MB | executável de 23 MB, sem DLLs |

São três rodadas por cenário, em rede local limpa e com conteúdo quase parado; as ressalvas, os dados
brutos e as rodadas com perda estão em
[`docs/superpowers/baselines/gate-a.md`](docs/superpowers/baselines/gate-a.md) e
[`docs/superpowers/specs/2026-11-19-transport-decision.md`](docs/superpowers/specs/2026-11-19-transport-decision.md).
O próximo passo (Spec B) é a interface em Slint, a exibição dos outros apresentadores e a migração do
Electron, num único lançamento.

## Rodar localmente

Sinalização e app web, sem Docker:

```bash
# terminal 1: Postgres de teste e sinalização na porta 8080
docker compose -f signaling/docker-compose.test.yml up -d
cd signaling && npm install
DATABASE_URL=postgresql://vsbl:vsbl@localhost:55433/vsbl_test TURN_HOST=localhost TURN_SECRET=dev npm run dev

# terminal 2: app web na porta 5173 (repassa /socket.io para a 8080)
cd web && npm install && npm run dev
```

Abra `http://localhost:5173`, crie uma sala, compartilhe a tela e abra o mesmo link numa segunda janela.

A pilha completa, igual à de produção:

```bash
cp .env.example .env          # DOMAIN, TURN_SECRET e POSTGRES_PASSWORD (openssl rand -hex 32)
docker network create caddy   # uma vez por máquina
docker compose -f docker-compose.yml -f docker-compose.local.yml up -d --build
# abra http://localhost:8080
```

Em produção não há TLS nem portas 80/443 nesta pilha: um proxy reverso que atende todos os sites da
máquina fica na frente e fala com o contêiner `site` como `vsbl-site:80` pela rede Docker `caddy`. O
`./scripts/smoke.sh` confere esse deploy público por HTTPS.

## Testes

```bash
cd signaling && npm test   # precisa do Postgres de teste acima: nada de mock na camada de dados
cd web && npm test
cd desktop && npm test
cd desktop-rs && cargo test --workspace
```

Os testes do servidor rodam contra um Postgres de verdade e em série, porque cada arquivo limpa as
tabelas antes de começar.

## Deploy

Não há registro de imagens nem pipeline: a VPS recebe uma cópia do repositório por `rsync` e reconstrói
com `docker compose up -d --build`. As migrações do banco rodam sozinhas no boot do servidor de
sinalização. O contêiner `site` (Caddy em HTTP puro) serve o app web já compilado e encaminha
`/socket.io` para a sinalização; o TLS e as portas 80/443 ficam com um proxy reverso separado, que
atende todos os sites da máquina e chega ao `site` pela rede Docker `caddy`. O coturn roda na rede do
host para alcançar a faixa de portas de relay.

O instalador do Windows fica numa pasta irmã fora da cópia do repositório, para que o `rsync --delete` de
um deploy nunca o apague, e o `site` serve essa pasta em `/download/`. É dali que o `electron-updater` do
app busca novas versões. O passo a passo completo está em [`DEPLOY.md`](DEPLOY.md) e em
[`desktop/README.md`](desktop/README.md).

## Como o projeto é construído

Cada funcionalidade começa como uma spec de design aprovada (`docs/superpowers/specs/`), vira um plano
de tarefas (`docs/superpowers/plans/`) e só então código. Decisões difíceis passam por um "gate" com
critérios escritos antes da medição. O [`docs/ROADMAP.md`](docs/ROADMAP.md) mostra o que está feito, o
que está em andamento e o que ficou de fora de propósito.

## Licença

[PolyForm Noncommercial 1.0.0](LICENSE.md). O código é aberto para ler, estudar, modificar e usar sem fins
comerciais. Uso comercial, inclusive vender o projeto ou um produto feito a partir dele, não é permitido
sem autorização do autor.

O `webrtc-sys` vendorizado em `desktop-rs/vendor/webrtc-sys/` é da LiveKit e segue sob a
[Apache 2.0](desktop-rs/vendor/webrtc-sys/LICENSE), com a mudança deste projeto marcada no próprio arquivo
alterado (`src/peer_connection_factory.cpp`).
