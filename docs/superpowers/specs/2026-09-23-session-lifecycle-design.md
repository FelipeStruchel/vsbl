# Design: Sessão de dispositivo, salas persistidas e ciclo de vida do desktop (spec 2)

> Data: 2026-09-23
> Escopo: substitui o `clientId` efêmero (gerado do zero a cada abertura do app) por uma
> sessão de dispositivo persistida e validada num banco real; a sala sobrevive 5 minutos
> vazia em vez de morrer na hora; e um conjunto pequeno de itens de ciclo de vida do
> Electron (lembrar preferências, confirmar fechamento, atalho global, sempre-no-topo).
> Produzido via brainstorming, decisões confirmadas em conversa antes deste documento.

---

## 1. Objetivo e escopo

### 1.1 Problema

O fix de reconexão (2026-09-22) resolveu "o servidor reelege outro host quando a sala
esvazia" trocando a eleição por ordem de chegada por comparação de `clientId`. Mas esse
`clientId` é gerado com `crypto.randomUUID()` toda vez que o app abre (`web/src/signaling.ts`),
guardado só em memória — fecha o app, perde a identidade. Isso deixa duas lacunas:

- **Nenhuma sala sobrevive a um reinício do app.** Cada abertura gera um `clientId` novo,
  então mesmo reabrindo rápido, se a sala ainda existir (alguém ficou nela), o app novo
  não é reconhecido como o mesmo host de antes.
- **Sala esvazia = morre na hora** (`signaling/src/rooms.ts`, `leave()`). Se host e
  viewers caírem juntos por uma instabilidade de rede breve, a sala é destruída e recriada
  do zero no próximo join — reabrindo exatamente o tipo de corrida que o `clientId` foi
  feito pra fechar, só que agora entre quem reconectar primeiro.

Fora isso, o app desktop não lembra nada entre execuções (qualidade, fps, app excluído do
áudio voltam ao padrão toda vez), fechar a janela durante um compartilhamento ativo não
avisa ninguém, e não existe atalho pra parar de compartilhar sem estar com o app em foco.

### 1.2 Por que um banco agora

A pergunta "vale a pena um banco pra isso" foi discutida e a resposta é sim, mas comedida:
não é conta de usuário (sem e-mail, sem senha) — é uma **sessão de dispositivo**: um token
opaco que o app guarda localmente e o servidor valida contra uma tabela real. O ganho
imediato é trocar a gambiarra do `clientId` em memória por algo que sobrevive a reinício
do app e a reinício do próprio servidor de sinalização. O ganho declarado a mais: o schema
já nasce pronto pra múltiplos apresentadores por sala (ver `docs/ROADMAP.md`, "Depois da
spec 2"), e a peça de infra (Postgres na VPS) fica disponível pra outras coisas no futuro.

### 1.3 Dentro desta spec

- Três tabelas no Postgres (`sessions`, `rooms`, `room_presenters`) substituindo o
  `RoomRegistry` em memória.
- Sala vazia expira em 5 minutos (hoje: instantâneo) via um reaper simples.
- `Signaling` (web e desktop) passa a receber um `clientId` persistido em vez de gerar um
  novo a cada instância.
- Desktop: `userData/session.json` (token) e `userData/prefs.json` (qualidade/fps/app
  excluído/sempre-no-topo), lidos e escritos via IPC.
- Confirmar antes de fechar a janela durante um compartilhamento ativo.
- Atalho global pra parar de compartilhar.
- Toggle de sempre-no-topo.
- **Multi-apresentador, versão mínima (entrar por link):** o app desktop ganha a opção de
  entrar numa sala já existente (colando o link) em vez de sempre gerar uma nova — e, ao
  entrar assim, pede e recebe o papel de apresentador também, não só de espectador. Isso
  permite duas ou mais pessoas compartilhando tela ao mesmo tempo na mesma sala *hoje*,
  cada uma abrindo o app e entrando com o mesmo link. Ver seção 6.5 pro detalhe do
  protocolo e da UI.

### 1.4 Fora desta spec

Conta de usuário de verdade (e-mail/senha/reset), sincronia entre máquinas, qualquer
mudança no `web/`'s visual, remapeamento do atalho global pela UI. **Multi-apresentador
de verdade** (alguém que já está na sala como espectador virar apresentador na hora, sem
precisar reentrar com um link) também fica de fora — essa versão mínima é deliberadamente
temporária: o mecanismo permanente depende do app desktop ganhar modo de espectador (fora
de escopo, patch futuro no roadmap), e nesse meio tempo o único jeito de virar
apresentador é entrar de novo com o link. No `web/`, a versão permanente (qualquer viewer
já conectado vira apresentador sem reentrar) é bem mais barata de fazer — reaproveita quase
todo o código de host que já existe — mas continua fora desta spec; fica candidata a uma
spec pequena própria, não bloqueada por nada aqui.

---

## 2. Decisões

| Decisão | Escolha | Motivo |
|---|---|---|
| Persistência de identidade | Token opaco local + banco, sem conta | Suficiente pro problema real (reconexão robusta), evita o custo de um sistema de conta agora |
| Banco | Postgres, serviço novo no `docker-compose.yml` | Infra reaproveitável, relacional de verdade, já cabe na VPS |
| Escopo de sobrevivência do token | Só mesma máquina/instalação | Reinstalar ou trocar de máquina gera identidade nova — aceito |
| TTL de sala vazia | 5 minutos | Só pra cobrir queda simultânea de todo mundo; filosofia continua "fecha se não tem ninguém" |
| Schema de apresentador | Tabela de junção `room_presenters` (sala ↔ sessão) | Multi-host entra depois sem migração destrutiva |
| Migração de schema | SQL idempotente rodado no boot do `signaling` (`CREATE TABLE IF NOT EXISTS`) | 3 tabelas não justificam uma ferramenta de migração |
| Driver | `pg` cru, queries parametrizadas à mão | Consistente com o resto do projeto (sem ORM em lugar nenhum) |

---

## 3. Schema (Postgres)

```sql
-- signaling/migrations/001_init.sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS sessions (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash   TEXT NOT NULL UNIQUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS rooms (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug          TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  empty_since   TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS room_presenters (
  room_id    UUID NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, session_id)
);

CREATE INDEX IF NOT EXISTS rooms_empty_since_idx ON rooms (empty_since) WHERE empty_since IS NOT NULL;
```

- `sessions.token_hash`: SHA-256 do token que o cliente guarda — o token cru nunca é
  persistido, só o hash (o mesmo raciocínio de nunca guardar senha em texto puro; aqui o
  "segredo" é o próprio token, então trata-se do mesmo jeito).
- `rooms.password_hash`: mesma senha de sala que já existe hoje (`RoomRegistry`), só que
  agora durável. Hash em vez de texto puro pela mesma razão.
- `room_presenters`: hoje sempre 1 linha por sala (quem criou = quem apresenta). O
  `PRIMARY KEY (room_id, session_id)` já impede duplicata e já é a forma final —
  multi-host não muda o schema, só passa a inserir mais de uma linha.
- Viewers **não** entram em nenhuma tabela — continuam só `socket.id`, exatamente como
  hoje. Só apresentadores precisam de identidade que sobrevive à conexão.

---

## 4. Camada de dados (`signaling/`)

### 4.1 Novos arquivos

- `signaling/migrations/001_init.sql` — DDL acima.
- `signaling/src/db.ts` — pool de conexão (`pg.Pool`) e uma função `migrate(pool)` que
  roda o SQL do migrations/ no boot (idempotente, `CREATE TABLE IF NOT EXISTS` já cobre
  reruns).
- `signaling/src/reaper.ts` — `startReaper(pool, intervalMs = 60_000)`: a cada tick,
  `DELETE FROM rooms WHERE empty_since IS NOT NULL AND empty_since < now() - interval '5 minutes'`.
  Retorna uma função de parada (pro `afterEach` dos testes limpar o timer).

### 4.2 `signaling/src/rooms.ts` — reescrito, DB-backed

A interface pública muda de síncrona pra assíncrona (queries no Postgres não são
síncronas), mas o formato dos métodos continua o mesmo — `join`/`leave`/`peers`/`roomOf`/
`sameRoom`, agora todos `async`. Identidade: `clientId` recebido do cliente vira a base do
`token_hash` (SHA-256 local antes de gravar/comparar — o hash acontece no servidor, o
cliente manda o token em texto, nunca o hash pronto). Toda chamada de `join()` faz upsert
da sessão antes de checar o papel — primeira vez que aquele hash aparece, cria a linha;
nas seguintes, só atualiza `last_seen_at`:

```sql
INSERT INTO sessions (token_hash) VALUES ($1)
ON CONFLICT (token_hash) DO UPDATE SET last_seen_at = now()
RETURNING id;
```

Sem `clientId` (compatibilidade com os testes de integração que conectam direto via
socket.io cru), cai pro mesmo comportamento de hoje: usa o `peerId` (`socket.id`) como
identidade, criando uma sessão "anônima" de uso único — nunca reaproveitada, já que
`socket.id` muda a cada reconexão, exatamente equivalente ao fallback que já existe.

`isHost` deixa de ser `identity === room.hostClientId` e passa a ser "essa sessão tem uma
linha em `room_presenters` pra essa sala" — uma sala nova insere a primeira sessão como
apresentador. Numa sala existente, o padrão continua o mesmo de hoje (sessão nova = vira
viewer) **a menos que** o `join-room` venha com `asPresenter: true` — nesse caso, insere
mais uma linha em `room_presenters` em vez de negar (seção 6.5 explica quem manda essa
flag e por quê).

`leave(peerId)`: em vez de deletar a sala na hora quando o último peer sai, atualiza
`empty_since = now()` (ou deixa como está se ainda tem gente). O reaper cuida da exclusão
de verdade depois de 5 minutos. `peers(slug)` continua devolvendo a lista de quem está
conectado *agora* (isso é estado de conexão ao vivo, não persiste no banco — o banco só
guarda quem é apresentador, não quem está online neste segundo; isso continua em memória,
igual hoje, só a parte de identidade/papel migra pro banco).

### 4.3 `signaling/src/app.ts` — ajustes

- `createApp(cfg)` ganha `cfg.pool: Pool` (ou constrói a partir de `cfg.databaseUrl`).
- `join-room`/`signal`/`disconnect` viram handlers `async` (socket.io aceita listener
  assíncrono sem problema).
- No `join-room`, o `clientId` do payload (já existe desde o fix de reconexão) passa a ser
  obrigatório *na prática* pros dois apps reais — continua opcional no protocolo pra não
  quebrar os testes de integração que conectam sem ele.
- Chama `startReaper(pool)` uma vez, no boot, ao lado de `httpServer.listen(...)`.

### 4.4 Config e infra

```yaml
# docker-compose.yml -- novo serviço
  postgres:
    image: postgres:17-alpine
    environment:
      POSTGRES_DB: vsbl
      POSTGRES_USER: vsbl
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
    volumes:
      - postgres_data:/var/lib/postgresql/data
    restart: unless-stopped

  signaling:
    # ...existing keys unchanged...
    environment:
      # ...existing TURN_* unchanged...
      DATABASE_URL: postgresql://vsbl:${POSTGRES_PASSWORD}@postgres:5432/vsbl
    depends_on: [postgres]
```

`volumes:` ganha `postgres_data:`. `.env.example` ganha `POSTGRES_PASSWORD=change-me-openssl-rand-hex-32`.
`signaling/package.json` ganha `pg` (dependencies) e `@types/pg` (devDependencies).
`signaling/src/server.ts` lê `DATABASE_URL`, cria o pool, chama `migrate(pool)` antes de
`httpServer.listen(...)`.

---

## 5. `Signaling` e a sessão persistida (web + desktop)

### 5.1 `web/src/signaling.ts`

`Signaling` deixa de gerar `clientId` sozinha (`private clientId = crypto.randomUUID();`
some) e passa a recebê-lo pronto:

```typescript
constructor(url: string, private clientId: string) {
  this.socket = io(url, { path: "/socket.io/", autoConnect: false });
}
```

Isso desacopla a classe compartilhada de *onde* o token mora — cada plataforma decide.

### 5.2 Web (`web/src/main.ts`)

```typescript
function resolveClientId(): string {
  const KEY = "vsbl-client-id";
  let id = localStorage.getItem(KEY);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(KEY, id);
  }
  return id;
}
```
Chamado uma vez em `enterRoom()`, antes de construir `new Signaling(location.origin, clientId)`.
Cobre tanto o viewer quanto o host-pelo-navegador — o viewer não *precisa* disso (não entra
em `room_presenters`), mas não custa nada ter, e mantém `Signaling` com uma única forma de
uso nos dois papéis.

### 5.3 Desktop — IPC novo

`desktop/main/index.js`:
```javascript
const SESSION_FILE = path.join(app.getPath('userData'), 'session.json');

ipcMain.handle('session:get-token', () => {
  try {
    const { token } = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf-8'));
    if (typeof token === 'string' && token) return token;
  } catch { /* arquivo não existe ainda ou está corrompido -- gera um novo */ }
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(SESSION_FILE, JSON.stringify({ token }));
  return token;
});
```

`desktop/preload/index.js` ganha `getSessionToken: () => ipcRenderer.invoke('session:get-token')`.

`desktop/renderer/services/session.ts`: `createSession(store)` passa a ser precedido por
uma resolução assíncrona do token — `main.tsx` faz:
```typescript
const clientId = await window.vsblDesktop.getSessionToken();
const store = createStore();
const session = createSession(store, clientId);
```
`createSession` passa esse `clientId` direto pro `new Signaling(SIGNALING_URL, clientId)`
interno. Leitura de um arquivo local pelo processo principal é praticamente instantânea —
não precisa de tela de carregamento, só o `await` antes do primeiro `createRoot(...).render(...)`.

---

## 6. Ciclo de vida do desktop

### 6.1 Preferências (`userData/prefs.json`)

Mesmo padrão IPC do token: `prefs:get` (lê, devolve `{}` se não existir ainda) e
`prefs:set` (mescla e grava). Guarda `qualityId`, `fps`, `excludePid`, `alwaysOnTop`. Lido
uma vez no início (`App.tsx`, junto da resolução do token) pra inicializar o `store` com
os valores salvos em vez do `DEFAULT_STATE` fixo; gravado toda vez que um desses campos
muda no store (um `useEffect` observando essas quatro chaves).

### 6.2 Confirmar antes de fechar

`App.tsx` manda `ipcRenderer.send('share:phase-changed', phase)` toda vez que `phase`
muda (reaproveita o padrão de IPC one-way que já existe pra outras coisas). Processo
principal guarda `let currentPhase = 'setup'` e, no handler de fechar a janela, se
`currentPhase === 'live' || currentPhase === 'switching'` (trocar de fonte ainda conta
como compartilhamento ativo — a fonte antiga continua no ar até a troca terminar), previne
o fechamento e mostra
`dialog.showMessageBoxSync({ type: 'question', buttons: ['Cancelar', 'Fechar mesmo assim'], ... })`
— só fecha de verdade se a resposta for a segunda opção.

### 6.3 Atalho global pra parar

`globalShortcut.register('Control+Alt+Shift+P', () => win.webContents.send('hotkey:stop'))`,
registrado quando `currentPhase` entra em `'live'`/`'switching'` e desregistrado
(`globalShortcut.unregister`) quando sai desses dois — fica ativo só durante um
compartilhamento, não o tempo todo. No
renderer, `App.tsx` escuta `window.vsblDesktop.onStopHotkey(...)` e chama o mesmo
`handleParar` que o botão já chama.

### 6.4 Sempre-no-topo

Toggle no `LivePanel` (perto dos botões de ação), chama `window.vsblDesktop.setAlwaysOnTop(bool)`
→ `win.setAlwaysOnTop(bool)` no principal. Estado guardado em `prefs.json` (seção 6.1),
reaplicado (`win.setAlwaysOnTop(prefs.alwaysOnTop)`) na criação da janela.

### 6.5 Multi-apresentador mínimo: entrar numa sala existente pelo link

**Protocolo:** `Signaling.joinRoom`/`SessionApi.joinRoom` ganham um terceiro parâmetro,
`asPresenter?: boolean`. O app desktop manda sempre `true` (ele não tem modo de
espectador — toda entrada dele na sala é pra apresentar, seja criando ou entrando numa já
existente). O `web/` nunca manda essa flag — o fluxo de viewer continua exatamente como
hoje, sem pedir papel nenhum. No servidor, `rooms.ts` (seção 4.2) só concede apresentador
extra numa sala existente quando a flag vier `true`; sem ela, cai no comportamento atual
(vira viewer).

**UI (`SetupView.tsx`):** um segundo modo na tela de configuração, ao lado de "Criar sala"
(padrão, comportamento de hoje) — "Entrar com um link", com um campo de texto pra colar o
link inteiro ou só o código da sala, e o campo de senha reaproveitado se a sala pedir. Cola
um link inteiro → extrai o slug com o mesmo `parseRoom()` que o `web/` já usa
(`web/src/ice.ts`); cola só o código → usa direto. Ao clicar "Ir ao vivo" nesse modo, em
vez de `session.connect(password)` (que sempre gera sala nova via `ensureLocalRoom()`),
chama `session.joinRoom(slugColado, senha)` — método que já existe hoje só pro harness de
teste, passa a ser usado pela UI real também.

**`web/src/main.ts` — de "o host" pra "os apresentadores":** hoje `hostId: string | null`
guarda só o primeiro host encontrado; com multi-apresentador isso vira um `Set<string>`
(`hostIds`). A mensagem de estado vazio ("o host não está conectado" / "ninguém está
transmitindo") passa a checar se o conjunto está vazio em vez de um id específico, e o
botão manual de "tentar novamente" tenta renegociar com todos os apresentadores atuais, não
só um. Cada apresentador continua oferecendo a própria stream de forma independente (o
`PeerHub`/`offerStreamToAllPeers` de cada um já faz isso sozinho, sem mudança) — o viewer
só passa a poder ter mais de uma tile ao mesmo tempo, o que `ensureTile(tiles, peerId)`
já suporta hoje sem alteração, por ser indexado por peer.

---

## 7. Testes

- **`signaling/src/rooms.ts` e `db.ts`**: testes de integração contra um Postgres real —
  `docker-compose.test.yml` (ou um serviço `postgres` adicional só em teste) sobe um
  Postgres efêmero, os testes existentes em `signaling/test/integration.test.ts` continuam
  no mesmo formato (socket.io cru), estendidos pros novos casos: sessão sobrevive a
  reconexão com o mesmo `clientId`, sala vazia não morre antes de 5 minutos, reaper
  remove depois. Nada de mock da camada de dados — esconderia bug de query real.
- **Reaper**: teste isolado com `vi.useFakeTimers()`, mesmo padrão do `RetryScheduler`
  já testado na spec 1.
- **`resolveClientId()` (web)**: unitário, com `localStorage` mockado (jsdom já cobre).
- **Itens de Electron (fechar/atalho/sempre-no-topo)**: manuais no Windows, mesmo padrão
  da spec 1 — são IPC/API do SO finos demais pra valer simular.
- **Multi-apresentador via link**: integração no `signaling` (duas conexões socket.io cru
  entrando na mesma sala, a segunda com `asPresenter: true`, confirma que as duas aparecem
  em `room_presenters`), mais um teste manual no Windows com dois apps desktop reais
  entrando na mesma sala pra confirmar que o viewer recebe as duas streams como tiles
  separadas.

---

## 8. Riscos

| Risco | Mitigação |
|---|---|
| `rooms.ts` virar assíncrono quebra alguma suposição síncrona em `app.ts` | Cobrir com os testes de integração existentes antes de mexer — eles já exercitam a sequência completa de eventos |
| Token de 32 bytes em `userData/session.json` sem criptografia em disco | Aceito para este escopo (mesma superfície de risco que qualquer cookie de sessão local) — sem sincronia entre máquinas, vazamento exige acesso à própria máquina do usuário |
| Postgres é um serviço a mais pra manter no ar na VPS | Sem backup automatizado nesta spec — dado é recriável (perder tudo = usuários recriam sessão/sala, sem dado importante permanente) |
| Reaper rodando em todo boot do `signaling` (container reinicia com frequência em deploy) | Idempotente por natureza (`DELETE WHERE ... < now() - 5min`), não acumula nem duplica trabalho |

---

## 9. Critérios de aceite

1. Fechar e reabrir o app desktop mantém a mesma identidade de sessão (`userData/session.json`
   não é regerado à toa).
2. Reconectar com o mesmo `clientId` numa sala existente mantém o papel de apresentador,
   mesmo depois de reiniciar o processo do `signaling`.
3. Sala esvaziada por até 5 minutos, com o mesmo apresentador voltando dentro desse prazo,
   não perde o papel de apresentador nem gera sala nova.
4. Sala esvaziada por mais de 5 minutos é removida (verificável: nova tentativa de entrar
   no mesmo slug cria sala do zero, quem entrar primeiro vira apresentador).
5. Qualidade/fps/app excluído/sempre-no-topo voltam preenchidos como da última vez, ao
   reabrir o app.
6. Fechar a janela durante um compartilhamento ativo pede confirmação; fechar fora de um
   compartilhamento não pede nada.
7. O atalho global para o compartilhamento quando pressionado durante um compartilhamento
   ativo, e não interfere em nada fora desse estado.
8. `docker compose up -d --build` sobe o Postgres e o `signaling` aplica o schema sozinho,
   sem passo manual.
9. Dois apps desktop entrando na mesma sala (o segundo colando o link do primeiro) resultam
   em dois apresentadores — o viewer no navegador vê as duas tiles ao mesmo tempo.
10. Um navegador comum visitando o link de uma sala continua entrando só como espectador,
    nunca como apresentador (a flag `asPresenter` nunca é mandada pelo `web/`).

---

## 10. Fora de escopo

Conta de usuário com e-mail/senha, sincronia entre máquinas, remapeamento do atalho pela
UI, restyle do `web/`, backup automatizado do Postgres, e **multi-apresentador
permanente/efêmero** (viewer já conectado virar apresentador sem reentrar com link) — tanto
a versão desktop (bloqueada até o app ganhar modo de espectador) quanto a versão web (mais
barata, mas ainda não desenhada) ficam de fora; só a versão "entrar por link" da seção 6.5
está dentro.
