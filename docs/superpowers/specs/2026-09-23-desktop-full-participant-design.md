# Design: App desktop como participante completo da sala (spec 3)

> Data: 2026-09-23
> Escopo: o app desktop deixa de ser host-only e passa a poder ver todo mundo que está
> transmitindo numa sala, além de compartilhar quando quiser — sem distinção fixa de
> "host". Absorve o item "multi-apresentador permanente" do roadmap. Inclui username por
> pessoa e abertura de link de sala direto no app (deep link). Produzido via brainstorming,
> decisões confirmadas em conversa antes deste documento.

---

## 1. Objetivo e escopo

### 1.1 Problema

Hoje o vsbl tem uma divisão rígida: o app desktop compartilha, o navegador assiste. Mesmo
depois da spec 2 (multi-apresentador mínimo via "Entrar com um link"), continuar
apresentador ainda é uma decisão tomada só no momento de entrar na sala (`asPresenter` no
`join-room`) — ninguém troca de papel depois de já estar conectado, e o desktop nunca
consegue *assistir* quem mais está transmitindo. Isso trava duas coisas que o roadmap já
tinha anotado como próximo passo: o app desktop virar "tipo Discord" de verdade (visão de
longo prazo, ver `docs/ROADMAP.md`, "Norte"), e o "multi-apresentador permanente" (virar
apresentador sem precisar reentrar com link).

### 1.2 O que muda de fundo

O modelo de sala deixa de ser "1 host + N viewers" (ou "N presenters fixados no join + N
viewers", pós-spec-2) e vira **uma sala de participantes, onde qualquer um pode ligar ou
desligar sua própria transmissão a qualquer momento**, sem permissão nem papel fixo. Isso
tem uma consequência direta no schema da spec 2: `room_presenters` (tabela de permissão —
"quem pode apresentar") deixa de fazer sentido, porque não existe mais gate nenhum —
qualquer pessoa conectada à sala já pode compartilhar. O que sobrevive é uma noção bem mais
leve: **quem criou a sala** (`rooms.owner_session_id`), guardada só pra uso futuro (expulsar
alguém — fora de escopo aqui, mas a coluna já nasce pronta pra isso).

### 1.3 Dentro desta spec

- Sinal de compartilhar/parar em tempo real (`start-sharing`/`stop-sharing`), disparável por
  qualquer peer já conectado, a qualquer momento — não só no join.
- `room_presenters` sai do schema; `rooms` ganha `owner_session_id`; `isHost` vira `isOwner`
  em todo o protocolo (puramente informativo, sem gate).
- App desktop reestruturado: separa "estou na sala" de "estou transmitindo agora" (dois
  estados independentes), ganha um grid (modo expandido) mostrando todo mundo que está
  compartilhando, com o modo compacto de hoje preservado como opção deliberadamente mínima
  (não forçado a mostrar o grid).
- Username por sessão: campo editável, pré-preenchido com o que já foi salvo, mostrado nos
  tiles e na lista de participantes no lugar de identificadores genéricos.
- Deep link: o app registra o protocolo `vsbl://` (Electron), e a página de sala no `web/`
  tenta abrir o app quando o link é clicado, com fallback pra continuar no navegador.
- No `web/`: o fluxo de host que já existe hoje (criar sala pelo navegador, virar host)
  continua funcionando exatamente como funciona — só troca por baixo dos panos pro sinal
  novo de `start-sharing`/`stop-sharing` em vez de depender de `isHost`. O viewer do `web/`
  ganha um upgrade real: hoje já lida com múltiplos apresentadores fixados no join (spec 2),
  passa a lidar com apresentadores aparecendo/sumindo dinamicamente a qualquer momento. O
  que fica de fora é só a peça genuinamente nova: um botão pra quem entrou *só assistindo*
  virar apresentador no meio da sessão, sem nunca ter passado pelo fluxo de criar sala — a
  UI de hoje não tem lugar nenhum pra esse botão aparecer, e desenhar isso fica pro projeto
  de restyle, pra não refazer design duas vezes.

### 1.4 Fora desta spec

Expulsar alguém da sala (a coluna `owner_session_id` só prepara o terreno). Restyle visual
do `web/` (projeto separado, decidido antes desta spec — ver `docs/ROADMAP.md`). Grid com
otimização de layout além do básico (paginação/scroll pra dezenas de streams simultâneas —
YAGNI até virar problema real). Qualquer conta de usuário de verdade — username continua
por sessão de dispositivo, não por pessoa/e-mail. Deep link em outras plataformas além de
Windows (o app hoje só roda em Windows). Botão de "compartilhar" visível no `web/`.

---

## 2. Decisões

| Decisão | Escolha | Motivo |
|---|---|---|
| Papel de host/apresentador | Removido — vira sinal vivo `start-sharing`/`stop-sharing`, sem gate | Qualquer participante pode compartilhar quando quiser; não sobra nada pra "permitir" |
| `room_presenters` | Removida do schema (migração `DROP TABLE`) | Era uma tabela de permissão; sem gate, não tem o que guardar |
| Dono da sala | `rooms.owner_session_id`, fixado na criação, nunca muda | Prepara expulsar-alguém (fora de escopo agora) sem custar nada hoje |
| Estado do app: sala vs. transmissão | Dois estados independentes (`phase` = presença na sala; `sharing` = minha transmissão) | Hoje os dois estão fundidos em `phase`; sala não é mais sobre "estou compartilhando" |
| Modo compacto | Preservado como opção mínima de verdade (sem grid) — não obrigatório mostrar os outros | Diferencial real do vsbl sobre apps tipo Discord: dá pra só compartilhar, sem UI social |
| Estado inicial ao entrar na sala | `expanded` (vendo todo mundo) | Entrar na sala é, por padrão, uma ação social agora, não uma ação de compartilhar |
| Gatilho pro modo compacto | Começar a compartilhar já leva pro compacto (igual hoje) | Reaproveita o comportamento existente do spec 1, sem inventar descoberta de UI nova |
| Username | Por sessão (Postgres), editável a cada entrada, opcional com fallback fixo | Sessão já sobrevive a reconexão (spec 2); pedir de novo toda vez seria fricção |
| Fallback de username | String fixa "Anônimo" (sem geração de nickname único) | Feature simples — reaproveitar o gerador de nome de sala por hash inflaria escopo à toa |
| Deep link | Protocolo customizado `vsbl://` + fallback com botão na página web | Padrão já usado por Discord/Slack/Spotify; não existe equivalente limpo de App Links no Windows pra `https://` direto |
| Escopo no `web/` | Fluxo de host existente é rewired pro sinal novo (sem mudar UX); viewer ganha tiles dinâmicas; botão de "virar apresentador no meio da sessão" (não existe hoje) fica pro restyle | Evita desenhar essa UI nova duas vezes; o que já existe não precisa esperar |

---

## 3. Modelo de sala e protocolo

### 3.1 `signaling/src/rooms.ts` — simplificações

`join()` fica mais simples do que na spec 2: não existe mais `asPresenter` nem lógica de
"conceder apresentador". `isOwner` é só uma comparação — `sessionId === room.owner_session_id`
— calculada, nunca gravada numa tabela de junção. Assinatura:

```typescript
async join(slug: string, peerId: string, password?: string, clientId?: string, username?: string): Promise<PeerInfo | JoinRejected>
```

`PeerInfo` ganha dois campos novos e perde `isHost`:

```typescript
export interface PeerInfo {
  id: string;
  isOwner: boolean;
  sharing: boolean;   // está transmitindo agora? live, não persistido
  username: string;   // nunca vazio na saída -- "Anônimo" se não houver display_name
}
```

Estado vivo (`LivePeer`, em memória, igual hoje) ganha `sharing: boolean`, começando `false`
em todo join — ninguém começa transmitindo automaticamente, mesmo re-entrando.

Dois métodos novos, ambos síncronos-em-memória (mesma categoria de `peers()`/`roomOf()` —
não tocam o banco, é estado de conexão ao vivo):

```typescript
startSharing(peerId: string): PeerInfo[] // retorna a lista atualizada de peers da sala, pra broadcast
stopSharing(peerId: string): PeerInfo[]
```

`leave()` continua como está (spec 2), só que agora, se o peer que saiu estava com
`sharing: true`, quem chama `leave()` (o handler de `disconnect` em `app.ts`) precisa
avisar a sala que ele parou de transmitir também — não só que ele saiu.

### 3.2 `signaling/src/app.ts` — eventos novos

```typescript
socket.on("start-sharing", () => {
  const slug = rooms.roomOf(socket.id);
  if (!slug) return;
  const peers = rooms.startSharing(socket.id);
  socket.to(slug).emit("peer-sharing", { id: socket.id });
});

socket.on("stop-sharing", () => {
  const slug = rooms.roomOf(socket.id);
  if (!slug) return;
  rooms.stopSharing(socket.id);
  socket.to(slug).emit("peer-stopped-sharing", { id: socket.id });
});
```

No handler de `disconnect`, se o peer que saiu estava `sharing: true` no momento em que
`leave()` roda, emitir `peer-stopped-sharing` além do `peer-left` já existente — quem estava
vendo a tile dele precisa removê-la, não só tirá-lo da lista de participantes.

O payload de `room-joined` troca `isHost`/`peers: PeerInfo[]` (já existia) por peers agora
carregando `isOwner`/`sharing`/`username` cada um — isso é o que deixa um recém-chegado
saber, de cara, quem já está transmitindo (pra montar as tiles certas sem esperar um
`peer-sharing` que já aconteceu antes dele entrar).

`join-room` ganha `username?: string` no payload de entrada (envelope todo com try/catch,
seguindo o padrão já estabelecido na spec 2 pra proteger o processo de erro transitório de
banco).

### 3.3 Protocolo — resumo dos eventos

| Evento | Direção | Payload | Observação |
|---|---|---|---|
| `join-room` | cliente→servidor | `{ slug, password?, clientId?, username? }` | perde `asPresenter` (não existe mais papel no join) |
| `room-joined` | servidor→cliente | `{ selfId, isOwner, username, peers: PeerInfo[], iceServers }` | `peers[]` agora carrega `isOwner`/`sharing`/`username` por peer |
| `peer-joined` | servidor→sala | `{ id, isOwner, sharing, username }` | |
| `start-sharing` | cliente→servidor | — | novo |
| `stop-sharing` | cliente→servidor | — | novo |
| `peer-sharing` | servidor→sala | `{ id }` | novo |
| `peer-stopped-sharing` | servidor→sala | `{ id }` | novo — também emitido em `disconnect` se o peer estava compartilhando |
| `peer-left` | servidor→sala | `{ id }` | sem mudança |
| `signal` | bidirecional | `{ to, data }` / `{ from, data }` | sem mudança — já é agnóstico de papel |

### 3.4 `web/src/protocol.ts` — tipos

```typescript
export interface PeerInfo { id: string; isOwner: boolean; sharing: boolean; username: string }
export interface RoomJoined {
  selfId: string;
  isOwner: boolean;
  username: string;
  peers: PeerInfo[];
  iceServers: IceServer[];
}
export interface PeerSharing { id: string }
export interface PeerStoppedSharing { id: string }
```
(`PeerJoined` passa a ter a mesma forma de `PeerInfo`; `ErrorMsg`/`SignalMsg`/`PeerLeft`
continuam iguais.)

---

## 4. Schema (Postgres)

Nova migração, `signaling/migrations/002_room_owner_and_display_name.sql` (não edita a 001
já aplicada):

```sql
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS owner_session_id UUID REFERENCES sessions(id);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS display_name TEXT;
DROP TABLE IF EXISTS room_presenters;
```

- `owner_session_id` fica nullable no schema (uma sala criada antes desta migração fica sem
  dono até expirar pelo TTL de 5 minutos já existente — sem problema, dado recriável). Toda
  sala criada depois desta migração grava o dono no momento da criação, nunca muda depois
  (mesmo padrão de `password_hash`).
- `display_name`: texto livre, sem unicidade, trim + limite de 32 caracteres aplicado no
  servidor (mesmo espírito de `SLUG_RE` validando `slug` hoje). Nulo até a pessoa definir um
  pela primeira vez; nesse caso o servidor devolve `"Anônimo"` no lugar (nunca expõe `null`
  pro protocolo).
- `room_presenters` é removida por completo — nada mais grava nem lê dessa tabela.

---

## 5. Username

Fluxo: ao abrir a tela de entrada (`SetupView` no desktop; landing/prompt de entrada no
`web/`, quando existir), o campo de username vem pré-preenchido com `sessions.display_name`
(lido via IPC no desktop, igual ao token/prefs da spec 2; via requisição normal no `web/`,
que ainda não tem sessão persistida com username hoje — ver 5.1). O campo é **sempre
editável**, nunca "read-only reusando o salvo" — a pessoa pode trocar antes de cada entrada.
O valor enviado no `join-room` (editado ou não) é o que fica salvo pra próxima vez.

Sem valor nenhum (primeira vez, campo deixado em branco): servidor grava `null` e devolve
`"Anônimo"` no protocolo — sem geração de nickname único, tiles diferentes já se distinguem
pelo conteúdo do vídeo.

### 5.1 Desktop vs. web

No desktop, `session:get-token`/`session:get-username` (nova IPC, ou estendendo
`prefs:get`) devolve o username salvo antes do primeiro render, igual o token já faz hoje
(spec 2, `main.tsx`). No `web/`, o username aparece nos dois fluxos que já existem hoje
(criar sala e virar host; entrar como viewer) — um campo pequeno a mais na tela de entrada,
não um redesign. É intencionalmente pequeno o bastante pra não conflitar com "só o restyle
desenha a UI nova de verdade": um `<input>` a mais numa tela que já existe é diferente de
desenhar um botão/fluxo que não existe em lugar nenhum ainda (esse sim fica pro restyle, ver
§1.3/§1.4).

---

## 6. Estado e UI do desktop

### 6.1 `AppState` — separar presença de transmissão

```typescript
export type RoomPhase = "not-in-room" | "joining" | "in-room";
export type SharingPhase = "idle" | "starting" | "sharing" | "switching" | "stopping";
```

`AppState.phase` (hoje: `setup|starting|live|switching|stopping`, sobre "minha captura")
vira dois campos independentes: `roomPhase: RoomPhase` (presença na sala) e
`sharingPhase: SharingPhase` (minha transmissão, só relevante quando `roomPhase === "in-room"`).
Todo o resto de `AppState` (qualidade/fps/app excluído/sempre-no-topo, `url`/`slug`/
`roomName`, `viewers`, `audio`) fica como está — só `phase` se divide, nada mais muda de
forma. `mode: "setup" | "compact" | "expanded"` continua existindo, mas muda de sentido:

- **`setup`**: só durante escolha de fonte de captura (mesma tela de hoje) — deixa de ser
  "tela inicial"; a tela inicial agora é entrar/criar sala (`roomPhase === "not-in-room"`).
- **`compact`**: modo mínimo deliberado — meu próprio status (`sharingPhase`) + botão
  compartilhar/parar + toggle de expandir. **Nunca mostra o grid dos outros** — é o
  diferencial que o vsbl tem sobre apps tipo Discord (dá pra só compartilhar, sem UI
  social).
- **`expanded`**: grid de todo peer com `sharing: true` + lista de participantes
  (username, saúde de conexão) — é aqui que mora "assistir todo mundo".

### 6.2 Transições

- Entrar na sala (`roomPhase: "in-room"`) sem já estar compartilhando → cai em **`expanded`**
  por padrão (entrar é uma ação social).
- Apertar "compartilhar tela" (`sharingPhase` vai pra `"starting"` → `"sharing"`) → muda
  automaticamente pra **`compact`** — reaproveita exatamente o gatilho que já existe hoje
  no spec 1 (`"Ir ao vivo"` já leva pro compact), não precisa de mecanismo de descoberta
  novo.
- O toggle de expandir/recolher (já existe, `toggle-expand-btn`) continua funcionando a
  qualquer momento, independente de estar compartilhando ou não.
- "Parar de compartilhar" (`sharingPhase` volta pra `"idle"`) **não tira ninguém da sala** —
  só some minha própria tile do grid dos outros, eu continuo vendo todo mundo.
- "Sair da sala" vira uma ação separada e explícita (`roomPhase` volta pra
  `"not-in-room"`) — sempre implica parar de compartilhar primeiro, se estiver.

### 6.3 Entrada na sala

`SetupView` continua com os dois modos da spec 2 ("Criar sala" / "Entrar com um link"), só
que sem a semântica de "vira apresentador" — entrar numa sala nunca mais carrega papel
nenhum, `asPresenter` desaparece de `SessionApi.joinRoom`. O campo de username (5) aparece
nessa mesma tela, pré-preenchido e editável.

### 6.4 Itens de ciclo de vida da spec 2 — reconciliação

O confirmar-antes-de-fechar, o atalho global e o `share:phase-changed` da spec 2
(`desktop/main/index.js`'s `currentPhase`) hoje ligam em `phase === 'live' || 'switching'`.
Com a divisão desta spec, isso passa a ligar em **`sharingPhase === 'sharing' ||
'switching'`** — a pergunta que essas features sempre fizeram foi "tem uma transmissão
ativa agora", não "estou numa sala". Sempre-no-topo e prefs continuam do jeito que estão,
sem depender de fase nenhuma.

---

## 7. Deep link (`vsbl://`)

### 7.1 Desktop

`app.setAsDefaultProtocolClient('vsbl')` registrado no boot (Electron, Windows — grava no
registro do SO). Dois casos de entrada:

- **App fechado**: o SO lança `vsbl.exe vsbl://room/<slug>` — o slug chega via
  `process.argv`, lido em `app.whenReady()`.
- **App já aberto**: precisa de `app.requestSingleInstanceLock()` (não existe hoje em
  `desktop/main/index.js` — precisa ser adicionado) + o evento `second-instance`, que
  recebe o `argv` da nova invocação na instância já rodando, sem abrir uma segunda janela.

Em ambos os casos, o slug extraído leva direto pro fluxo de "Entrar com um link" (6.3),
pulando a tela de digitar/colar.

### 7.2 Web

Na página de sala (`/room/:slug`), tentativa de redirecionar pra `vsbl://room/:slug` ao
carregar, com um botão visível "Abrir no app" como fallback confiável (tentativa automática
de protocolo customizado é inconsistente entre navegadores — o botão nunca falha). Sem o
app instalado, nada acontece e a página segue como viewer normal no navegador.

---

## 8. Testes

- **`signaling/src/rooms.ts`**: `startSharing`/`stopSharing` testados como os outros métodos
  de estado vivo (síncronos, em memória) — sem mock, mas sem precisar de Postgres real
  tampouco (é puramente em memória, como `peers()`/`roomOf()` já são hoje). `isOwner`
  testado com Postgres real (depende de `owner_session_id`, que é persistido).
- **`signaling/test/integration.test.ts`**: cenário completo — peer entra, `start-sharing`,
  outro peer recém-chegado vê `sharing: true` na lista de `peers` do `room-joined` (prova
  que quem chega depois sabe quem já está transmitindo), `stop-sharing` propaga
  `peer-stopped-sharing`, desconectar enquanto compartilha também propaga
  `peer-stopped-sharing` (não só `peer-left`).
- **Username**: servidor grava `display_name`, devolve `"Anônimo"` quando vazio, trunca
  acima de 32 caracteres — testes de integração com Postgres real (mesmo padrão da spec 2).
- **Desktop**: `App.test.tsx`/`SetupView.test.tsx`/`LivePanel.test.tsx` estendidos pro grid
  aparecer só em `expanded`, `compact` nunca renderizar tiles de outros peers, transição
  automática pra `compact` ao começar a compartilhar, "Sair" vs "Parar" como ações
  distintas.
- **Deep link**: registro do protocolo e `second-instance` são API do SO fina demais pra
  valer simular — manual no Windows (mesmo padrão de todo item Electron-only das specs
  1/2), incluindo os dois casos (app fechado / app já aberto).

---

## 9. Riscos

| Risco | Mitigação |
|---|---|
| Grid com muitos streams simultâneos sobrecarrega banda/TURN da VPS | Fora de escopo otimizar agora (§1.4) — monitorar em uso real, já era questão aberta desde a spec 2 |
| `second-instance` não existir hoje em `desktop/main/index.js` é uma peça nova de infraestrutura, não só um handler a mais | Escopar como parte explícita do plano (não é "detalhe pequeno") |
| Migração remove `room_presenters` — mudança destrutiva de schema | Aceito: nenhuma outra tabela referencia `room_presenters`, e dado é recriável (mesmo raciocínio já usado nos riscos da spec 2) |
| Username sem validação de conteúdo pode virar vetor de UI quebrada (string gigante, HTML) | Trim + limite de 32 chars no servidor; renderização no client sempre via texto, nunca `innerHTML` |

---

## 10. Critérios de aceite

1. Duas ou mais instâncias do app desktop na mesma sala: cada uma pode ligar/desligar sua
   própria transmissão a qualquer momento, sem precisar reentrar.
2. Um peer que entra numa sala onde já tem gente transmitindo vê as tiles certas desde o
   primeiro `room-joined`, sem esperar eventos futuros.
3. Parar de compartilhar mantém a pessoa na sala, vendo os outros; sair da sala é uma ação
   separada.
4. Modo compacto nunca mostra tiles de outros peers, em nenhuma circunstância.
5. Entrar na sala sem compartilhar cai em modo expandido; começar a compartilhar leva pro
   compacto automaticamente.
6. Username aparece nos tiles e na lista de participantes; pré-preenchido e editável a cada
   entrada; fallback "Anônimo" quando vazio.
7. Clicar um link de sala com o app instalado oferece abrir no app (fechado ou já aberto);
   sem o app, cai no viewer do navegador normalmente.
8. `docker compose up -d --build` aplica a migração 002 sozinho, sem passo manual.
9. `room_presenters` não existe mais no banco depois da migração; nada no código a
   referencia.

---

## 11. Fora de escopo

Expulsar alguém da sala (só a coluna `owner_session_id` prepara o terreno). Restyle visual
do `web/` (projeto separado). Otimização de layout do grid pra muitos streams. Contas de
usuário reais — username continua por sessão de dispositivo. Deep link fora do Windows.
Botão de "virar apresentador" pra quem entrou como viewer no `web/`, sem nunca ter passado
pelo fluxo de host — o fluxo de host que já existe continua funcionando normalmente.
