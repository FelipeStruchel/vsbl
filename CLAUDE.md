# vsbl

Compartilhamento de tela P2P de baixa latência ("vsbl" = "visible", abreviação sem vogais).
Um host compartilha tela + áudio do sistema; um ou mais viewers assistem — hoje o host é o
app desktop (Windows) ou o navegador, o viewer é sempre navegador. Mídia trafega direto
entre peers (WebRTC); a VPS só faz sinalização e relay de TURN quando P2P direto falha.

Roadmap e ideias em andamento: `docs/ROADMAP.md`. Specs de design por feature:
`docs/superpowers/specs/`. Planos de implementação: `docs/superpowers/plans/`. Runbook de
deploy: `DEPLOY.md` (raiz do repo, não em `docs/`).

## Estrutura

```
web/          app do navegador (host + viewer) — Vite, TypeScript puro, Vitest
desktop/      app nativo Windows (host) — Electron, React 19, esbuild
signaling/    servidor de sinalização — Node, TypeScript, Socket.IO
coturn/       config do TURN/STUN (coturn)
site/         contêiner do site: Caddy em HTTP puro servindo o web build, /download/ e /socket.io
docs/         specs, planos, roadmap
DEPLOY.md     runbook de deploy (raiz do repo, não em docs/)
```

`desktop/` importa `web/src/{signaling,rtc,ice,protocol,quality,brand}.ts` por caminho
relativo, sem duplicar — qualquer mudança em `web/src/rtc.ts` (a classe `PeerHub`, usada
por sinalização de ambos os apps) afeta os dois apps. Confira os dois lados antes de mexer
lá.

## Stack por subprojeto

- **web**: Vite 8, TypeScript puro (sem framework), Vitest 4. `npm run dev` / `build` /
  `test`.
- **desktop**: Electron 33, React 19 (`"jsx": "react-jsx"`), esbuild 0.24 (bundle único,
  `--jsx=automatic`, CSS importada de dentro do JS/TS vira `main.css` separado), Vitest 4 +
  jsdom + `@testing-library/react` + `@testing-library/jest-dom` (via `test/setup.ts`,
  projeto não usa `test.globals` do vitest — precisa de `afterEach(cleanup)` explícito).
  `electron-builder` (NSIS) + `electron-updater` (provider genérico self-hosted, aponta
  pro `/download/` que a própria VPS já serve).
- **signaling**: Node 24, TypeScript, Socket.IO 4.8, Vitest, `pg` (driver cru, sem ORM),
  Postgres 17 (`sessions`/`rooms` — sessão de dispositivo + salas persistidas, ver spec 2;
  `room_presenters` existiu na spec 2 mas foi removida na spec 3 — presença é role fixa
  não existe mais, "compartilhando" é um `sharing: boolean` por peer conectado, não
  persistido). Migrações são SQL idempotente em `migrations/*.sql`, aplicadas todas em
  ordem alfabética no boot (`db.ts`'s `migrate()`, sem ferramenta de migração) — um
  arquivo novo (`002_...`, `003_...`) é pego automaticamente, não precisa registrar em
  lugar nenhum.
- **infra**: Docker Compose (`site` + `signaling` + `coturn` + `postgres`), sem Kubernetes
  nem nada além disso. TLS e as portas 80/443 da VPS **não** são deste repo: um Caddy de
  borda (repo privado próprio da VPS, que serve todos os sites da máquina) fala com o
  `site` como `vsbl-site:80` pela rede Docker externa `caddy` (`docker network create
  caddy` uma vez por host). Rodar local: `docker-compose.local.yml` publica `8080:80`.

## Convenções e armadilhas já mapeadas

- **Git**: commits diretos em `master`, sem branch de feature, sem PR (sem remoto
  configurado pra dar push). Isso é intencional pro estágio atual do projeto, não um
  descuido — mas sempre `git status`/revisar antes de qualquer coisa destrutiva.
- **`node_modules/.bin/*` sem bit de execução**: instalação nesse ambiente historicamente
  vem sem `+x` em binários (não só `.bin/`, também `.node` e outros executáveis nativos
  espalhados pela árvore). Se `npm run typecheck`/`tsc`/`electron-builder` etc. falharem
  com "Permission denied", é isso — `chmod +x` resolve, não é bug de código.
- **`node_modules` não é multi-plataforma**: se o mesmo `node_modules` for usado tanto de
  dentro do WSL (Linux) quanto do Windows nativo (ex: `desktop/` compartilhado via
  `\\wsl$\...`), pacotes com binário nativo (esbuild, resvg-js, lightningcss, etc.) baixam
  a versão da plataforma de quem rodou `npm install` por último. Trocar de lado sem
  reinstalar quebra com erro claro do esbuild explicando exatamente isso — `rm -rf
  node_modules && npm install` do lado que vai rodar resolve, mas quebra o outro lado até
  reinstalar de novo lá.
- **Testes do `signaling/` exigem um Postgres real** (nunca mock da camada de dados —
  ver spec 2). `signaling/docker-compose.test.yml` sobe um `postgres:17-alpine` efêmero na
  porta `55433` (`docker compose -f signaling/docker-compose.test.yml up -d` antes de
  `npm test`) — porta separada da usada por outros projetos neste ambiente. Docker Desktop
  com integração WSL precisa estar ligado (`docker ps` funciona de dentro do WSL quando
  está). `signaling/vitest.config.ts` tem `fileParallelism: false` de propósito — os
  arquivos de teste que tocam o banco fazem `TRUNCATE` no `beforeEach` e rodar em paralelo
  causa corrida entre eles.
- **Empacotar o instalador Windows (`npm run dist` em `desktop/`) precisa rodar em Windows
  de verdade**, não WSL puro (o passo de assinatura/NSIS do `electron-builder` exige Wine
  no Linux). `desktop/node_modules/.bin/tsc` sem `+x` funciona via `node
  node_modules/typescript/bin/tsc --noEmit` como alternativa dentro do WSL.
  - **Via um terminal Windows real** (aberto pelo usuário, não via `cmd.exe`/`powershell.exe`
    chamado de dentro do WSL): `net use Z: \\wsl$\<distro>\home\...` (ou `pushd` no
    `cmd.exe`, que mapeia sozinho sem pedir credencial) — `npm run dist` direto por
    caminho UNC falha (`cmd.exe` não aceita UNC como diretório atual).
  - **Via Claude Code rodando dentro do WSL** (sem terminal Windows manual): o mapeamento
    UNC acima **falha sempre** quando `cmd.exe`/`powershell.exe` são invocados via
    interop do WSL (não é um terminal interativo real, não tem acesso ao redirector
    `\\wsl$`/`\\wsl.localhost`) — confirmado na prática, não só suspeita. O caminho que
    funciona: copiar o repo (exceto `node_modules`, `.git`, `.superpowers`, `release/`,
    `renderer/dist`) pra um caminho nativo do Windows via o passthrough `/mnt/c/...`
    (ex.: `/mnt/c/Users/<user>/vsbl-build/vsbl/`) — isso evita UNC completamente, já que
    `/mnt/c/` é passthrough direto (drvfs), não compartilhamento de rede. Dali, rodar
    `cmd.exe /c "cd /d C:\...\desktop && npm ci && npm run dist"` funciona normal. Passos
    importantes: (1) `desktop/` importa `web/src/*.ts` por caminho relativo — o bundler
    (`esbuild`) também precisa de `web/node_modules` instalado (rodar `npm ci` em
    `web/` também na cópia, não só em `desktop/`), senão falha resolvendo
    `socket.io-client`/`@fontsource/rubik`; (2) o addon nativo pré-compilado em
    `desktop/native/build/Release/vsbl_native.node` (se já existir no checkout local)
    é copiado junto e evita precisar do toolchain C++/MSVC só pra empacotar; (3) bump de
    versão (`npm version patch --no-git-tag-version`) deve rodar no checkout canônico do
    WSL primeiro (pra ficar no histórico do git), depois copiar `package.json`/
    `package-lock.json` atualizados pra cópia Windows antes do `npm ci` lá.
- **Identidade visual**: tokens compartilhados em `web/src/brand/tokens.css` (paleta "cada
  sala tem uma cor" — 5 cores fixas, nome de sala derivado por hash do slug em
  `web/src/brand/room-identity.ts`). Ícone gerado a partir de um SVG mestre
  (`web/src/brand/icon/vsbl-icon.svg`) via `desktop/scripts/build-icons.mjs` — regenerar
  e recommitar sempre que o SVG mudar, os `.ico`/`.png` finais também são versionados (sem
  step de build automático no deploy).
- **Deploy**: `DEPLOY.md` (raiz do repo) tem o runbook do cutover inicial (rsync +
  `docker compose up -d --build` + `scripts/smoke.sh`) — escrito antes da spec 2 adicionar
  Postgres ao stack, então não menciona `POSTGRES_PASSWORD`; se algum dia for preciso
  reconstruir a VPS do zero, adicionar `POSTGRES_PASSWORD=$(openssl rand -hex 32)` ao
  `.env` (mesmo padrão do `TURN_SECRET`) antes do `docker compose up -d --build`, senão o
  serviço `postgres` sobe com senha vazia. Alias SSH `minha-vps` já configurado; `~/vsbl`
  na VPS é uma cópia rsync simples, não um checkout git. Instalador desktop sobe separado,
  direto pra `~/vsbl-downloads/` na VPS (não faz parte do rsync do resto do repo) — ver
  `desktop/README.md` pro processo de release completo (bump de versão, os 3 arquivos que
  precisam subir juntos pro auto-update funcionar) e a entrada acima sobre empacotar via
  WSL pro fluxo de build em si.
- **Dockerfile multi-stage do `signaling/` só copia `dist/`** — qualquer diretório novo que
  o código leia em runtime (ex.: `migrations/`, lido por `db.ts` via caminho relativo a
  `__dirname`) precisa de um `COPY` explícito no estágio final também, senão o container
  crash-loopa com `ENOENT` só em produção — testes locais/CI nunca notam porque rodam
  contra a árvore fonte direto, nunca a imagem buildada. Já corrigido pro caso de
  `migrations/`; ao adicionar qualquer novo diretório lido em runtime, confira o
  `Dockerfile` também.
