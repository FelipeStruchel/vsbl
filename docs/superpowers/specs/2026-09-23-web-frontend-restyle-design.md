# Spec — Restyle do `web/` (React + identidade visual + responsivo)

## 1. Objetivo e escopo

### 1.1 Problema

`web/` hoje é o único front-end que nunca recebeu a identidade visual criada na spec 1
(cores por sala, Rubik, tally light) além do favicon — continua com o CSS original do MVP
(`#0d0f12`, azul genérico, sem `tokens.css`). A UI é DOM manual (`ui.ts`, template strings +
`querySelector`), o que já era sustentável quando a sala era estática, mas a spec 3 tornou
presença e compartilhamento dinâmicos a qualquer momento — cada novo estado (alguém começa
a compartilhar, para, entra, sai) é mais um ponto de mutação manual do DOM pra manter em
sincronia. A spec 3 também deixou uma peça de propósito fora do escopo dela: um jeito de
quem entrou só assistindo virar apresentador no meio da sessão — a UI de hoje não tem onde
esse botão morar.

Não existe, além disso, nenhuma consideração de layout pra tela pequena — `web/` nunca foi
pensado pra mobile, e mobile é como a maioria de quem só assiste (não compartilha) abre um
link de sala.

### 1.2 O que muda de fundo

- Framework: DOM manual vira React 19 (mesma versão do desktop, ver §3).
- Layout da sala ao vivo: grid linear (`display: grid` simples, cresce pra baixo) vira grid
  tela cheia com barra de controles flutuante — ver §4.4.
- Landing e telas de entrada ganham a identidade visual completa (tokens, Rubik, cores de
  sala).
- Responsivo é considerado desde o design, não encaixado depois — uso primário continua
  sendo desktop, mas mobile (viewer-only) precisa funcionar bem, não só "não quebrar".
- A peça que a spec 3 deixou de fora — virar apresentador em sala já em andamento — entra
  aqui.

### 1.3 Dentro desta spec

- Migração de `web/` de TypeScript+DOM manual pra React 19, mantendo Vite como build tool.
- Restyle completo: landing, gate de entrada (username/senha), gate de compartilhar
  (qualidade/fps), sala ao vivo (grid + controles + participantes) — todos usando
  `tokens.css` e a mesma linguagem visual do desktop (specs 1 e 3).
- Botão "Compartilhar" pra quem já está na sala como espectador, abrindo o mesmo gate de
  qualidade/fps que hoje só existe pra quem cria a sala.
- Responsividade com um breakpoint fixo (§5.1): abaixo dele, mobile é estritamente
  viewer-only — sem "criar sala" na landing, sem botão de compartilhar na sala.
- Correção do `docs/ROADMAP.md`: spec 3 sai de "em andamento" (estava desatualizado — já
  está toda mergeada) e esta entra no lugar.

### 1.4 Fora desta spec

Qualquer mudança em `signaling/` ou no protocolo (`start-sharing`/`stop-sharing` já
prontos desde a spec 3). Compartilhar tela em mobile (viewer-only é definitivo, não um
adiamento — ver §5.2). Otimização de grid pra muitas streams simultâneas (YAGNI já
decidido na spec 3). Contas de usuário reais. Qualquer mudança visual no app desktop (já
recebeu a identidade nas specs 1 e 3 — esta spec só traz `web/` pro mesmo nível). PWA,
instalável, service worker.

---

## 2. Decisões

| Decisão | Escolha | Motivo |
|---|---|---|
| Framework de UI | React 19 (mesma versão do desktop) | Reaproveita padrões de componente já validados na spec 3 (Grid, LivePanel); consistência entre os dois front-ends |
| Build tool | Continua Vite (não esbuild) | Divisão de stack por subprojeto já é convenção do repo (ver CLAUDE.md); sem motivo pra unificar com o desktop |
| Gerenciamento de estado | Store manual (`createStore`/`subscribe`), sem lib externa | Mesmo padrão já provado em `desktop/renderer/state/store.ts`; projeto evita dependências desnecessárias (sem ORM, sem ceremônia — mesmo espírito) |
| Módulos compartilhados (`signaling`, `rtc`, `ice`, `protocol`, `quality`, `brand`) | Inalterados, continuam framework-agnostic | Nada fora de `web/` importa `ui.ts`/`main.ts`/`styles.css` — só esses três são substituídos (confirmado varrendo os imports do desktop) |
| Layout da sala ao vivo | Grid tela cheia + barra de controles flutuante, sem coluna lateral fixa | Mais simples de fazer responsivo de verdade; a prioridade é mobile funcionar bem, não espelhar 1:1 o painel de duas colunas do desktop |
| Lista de participantes | Chip com ícone de pessoa + contagem (canto superior direito), abre painel ao clicar | Alternativa inicial (aba lateral com texto rotacionado) testada no companion visual e descartada — difícil de ler; ícone é reconhecível à primeira vista |
| Compartilhar em mobile | Não existe — nenhum caminho de UI leva ao gate de qualidade/fps abaixo do breakpoint | `getDisplayMedia` não funciona de forma confiável em navegador mobile, mesmo em apps grandes; oferecer o botão convidaria a um fluxo quebrado |
| "Criar sala" na landing mobile | Escondido abaixo do breakpoint | Mesma razão acima — criar sala sem conseguir compartilhar depois não serve pra nada |
| Gate de qualidade/fps | Um componente só, reaproveitado tanto por "criar sala" quanto pelo botão "Compartilhar" em sala já em andamento | Evita duplicar a lógica de pedir permissão de captura em dois lugares |
| Breakpoint mobile/desktop | `640px` | Cobre celular em pé (a maioria dos casos reais de "só assistir pelo link") sem tratar tablet como mobile |
| Botão "Abrir no app" (deep link) | Mantido, só restilizado | Lógica já funciona desde a spec 3 (`dbd1409`); esta spec não mexe em comportamento, só em casca visual |

---

## 3. Arquitetura

### 3.1 O que sai, o que fica

Saem (substituídos por React): `web/src/ui.ts`, `web/src/main.ts`, `web/src/styles.css`.

Ficam sem mudança de API (só passam a ser consumidos por componentes/hooks React em vez de
por `main.ts` imperativo): `signaling.ts`, `rtc.ts`, `ice.ts`, `protocol.ts`, `quality.ts`,
`client-id.ts`, `username.ts`, `host.ts`, `viewer.ts`, `brand/room-identity.ts`,
`brand/tokens.css`. Isso preserva a garantia que o `CLAUDE.md` já documenta — `desktop/`
importa esses módulos por caminho relativo, e nenhum deles muda de forma aqui.

### 3.2 Estrutura de diretórios (novo)

```
web/src/
  app/App.tsx              — roteamento raiz (landing vs. sala), lê location.pathname
  state/store.ts            — createStore/subscribe, mesmo formato do desktop
  services/session.ts       — extrai a lógica hoje inline em main.ts's enterRoom() pra
                               uma API própria (join/leave/startSharing/stopSharing),
                               parametrizada por callbacks pro store — mesmo papel que
                               desktop/renderer/services/session.ts cumpre lá, adaptado
                               pra não depender de IPC/Electron
  views/Landing.tsx
  views/RoomGate.tsx         — username + senha (entrar na sala)
  views/ShareSetupGate.tsx   — qualidade/fps (reaproveitado por criar sala e por
                               "Compartilhar" em sala já em andamento)
  views/LiveRoom.tsx         — grid + barra de controles + chip de participantes
  views/Grid.tsx / GridTile.tsx
  views/ControlsBar.tsx
  views/ParticipantsPanel.tsx
  app.css                    — importa brand/tokens.css, um arquivo só por bloco de
                               componente (mesmo padrão de desktop/renderer/app.css,
                               não CSS modules)
  main.tsx                   — novo entry point, monta a árvore React em #app
```

`vite.config.ts` ganha `@vitejs/plugin-react`; `index.html` troca `main.ts` por `main.tsx`
e `styles.css` por `app.css`.

---

## 4. Telas e componentes

### 4.1 Landing (`/`)

Wordmark + tagline, criar sala (senha opcional) e entrar em sala (código), link de
download do instalador Windows — mesmo conteúdo de hoje, nova casca visual (tokens,
Rubik). Abaixo do breakpoint, "criar sala" não é renderizado — só "entrar em sala" e o
link de download continuam visíveis.

### 4.2 `RoomGate` — entrar na sala

Username (pré-preenchido de `username.ts`) + prompt de senha quando o servidor rejeita o
join. Tela cheia centralizada, mesma linguagem visual da landing — não é mais um painel
lateral sobre os tiles (não existe mais coluna lateral, ver §4.4). Sempre o primeiro passo
pra qualquer um que chega em `/room/:slug` — inclusive quem acabou de clicar "Criar sala"
na landing, mesmo comportamento de hoje (`renderRoomShell`'s `#gate`). Ao confirmar, entra
na sala como espectador (não começa a compartilhar automaticamente — isso é uma ação
separada, ver §4.3), cai direto no grid ao vivo — a menos que seja o dono recém-criando a
sala, caso em que `ShareSetupGate` abre em seguida (mesma sequência de hoje).

### 4.3 `ShareSetupGate` — qualidade/fps

Mesmo conteúdo de hoje (`renderHostSetup`): seletor de qualidade com aviso quando aplicável,
seletor de fps, botão de confirmar — sem campo de username (esse já foi resolvido pelo
`RoomGate` antes desta tela existir, pros dois pontos de entrada abaixo). Dois pontos de
entrada, mesmo componente:

1. **Criar sala**: landing → `RoomGate` (username) → `room-joined` confirma que é o dono e
   ainda não está compartilhando → `ShareSetupGate` abre automaticamente → `getDisplayMedia`
   → grid ao vivo, já compartilhando. Mesma sequência de hoje, só a casca visual muda.
2. **Compartilhar em sala já em andamento**: `LiveRoom` → botão "Compartilhar" na barra de
   controles → `ShareSetupGate` (mesmo componente, mesmas props) → `getDisplayMedia` →
   `start-sharing`, sem sair da sala nem recarregar a página.

Só alcançável em largura ≥640px — não existe caminho de UI pra essa tela no mobile.

### 4.4 `LiveRoom` — grid + controles + participantes

- **Grid tela cheia**: uma tile por peer compartilhando no momento (não por peer na sala —
  quem só assiste não ocupa tile). Populado/atualizado a partir dos eventos que a spec 3
  já entrega (`peer-sharing`/`peer-stopped-sharing`/`room-joined`); nenhuma mudança de
  protocolo aqui.
- **Barra de status** (topo, translúcida sobre o grid): dot tally-light + nome da sala.
  Sem contagem de espectadores aqui — isso vira parte do chip de participantes.
- **Chip de participantes** (canto superior direito): ícone de pessoa + contagem, clicável,
  abre `ParticipantsPanel` (username, status de conexão, indicador de quem está
  compartilhando) — substitui a antiga lista lateral fixa.
- **Barra de controles flutuante** (inferior, centralizada, pill):
  - Sempre: mudo, tela cheia.
  - Só pra quem está compartilhando: "Trocar fonte" (reabre o seletor de fonte sem
    derrubar viewers — mesmo comportamento de `PeerHub.replaceVideoTrack` que já existe),
    "Parar".
  - Só em ≥640px e só pra quem **não** está compartilhando: "Compartilhar" → abre
    `ShareSetupGate` (§4.3).
- **Empty state**: sem stream ativo (ninguém compartilhando ainda, ou parou) — mensagem
  centrada substituindo o grid, com botão de retry quando aplicável (mesmo comportamento
  de `setEmptyState` hoje).

---

## 5. Responsividade

### 5.1 Breakpoint

Um breakpoint fixo em `640px` (CSS media query, não JS) separa "mobile" de "desktop" em
todos os componentes acima. Abaixo dele: grid empilha em coluna única, barra de controles
flutuante perde o botão "Compartilhar", landing esconde "Criar sala".

### 5.2 Mobile é viewer-only — decisão definitiva, não um adiamento

Diferente de "fora de escopo por enquanto" (como paginação de grid, por exemplo), isso é
uma escolha de produto: compartilhar tela em navegador mobile não funciona de forma
confiável hoje, em nenhum app do tamanho que seja — oferecer a opção seria pior do que não
oferecer. Quem precisa compartilhar a partir de um dispositivo que só tem o navegador
mobile abre o link no desktop, ou usa o app.

---

## 6. Deep link ("Abrir no app")

Sem mudança de comportamento — a spec 3 já implementou a tentativa de `vsbl://` com
fallback visível (`dbd1409`). Esta spec só troca a casca visual do botão de fallback pra
seguir os tokens novos.

---

## 7. Testes

- **Vitest + `@testing-library/react` + `jest-dom`**, mesmo padrão de
  `desktop/test/setup.ts` — `afterEach(cleanup)` explícito (projeto não usa
  `test.globals`).
- **Componentes**: `Landing` (esconde "criar sala" abaixo do breakpoint), `ControlsBar`
  (mostra/esconde "Compartilhar"/"Trocar fonte"/"Parar" conforme `sharing` e largura),
  `ShareSetupGate` (testado uma vez, usado a partir dos dois pontos de entrada),
  `Grid`/`GridTile` (renderiza uma tile por peer compartilhando, remove ao parar),
  `ParticipantsPanel` (abre/fecha, lista reflete `peerInfo`).
- **`app/App.tsx` (composição)**: testado com um `SessionApi` falso (`vi.fn()` por método),
  mesmo padrão de `desktop/test/App.test.tsx` — confirma que cada ação da UI chama o método
  certo do service e que o estado resultante renderiza a view certa.
- **`services/session.ts`**: nem `main.ts` hoje, nem o `services/session.ts` do desktop têm
  um teste cobrindo o socket/WebRTC real — só os módulos puros que eles usam
  (`retry-scheduler`, `ice`, `client-id`) têm suíte própria. Esta spec vai um pouco além
  desse precedente: `Signaling` é uma classe exportada comum, então dá pra mockar sua
  construção (`vi.mock`) e disparar `room-joined`/`peer-joined`/`error-msg` manualmente,
  testando a orquestração real (reconexão durante compartilhamento, reenvio de senha,
  peer chegando depois de eu já estar transmitindo) sem precisar de um socket de verdade.
  `PeerHub`/`RTCPeerConnection` continuam fora do que vale a pena mockar aqui — esses
  cenários ficam para a verificação manual.
- **Módulos inalterados** (`signaling`, `rtc`, `ice`, `protocol`, `quality`, `brand`):
  suites existentes continuam passando sem alteração — não são tocados por esta spec.
- **Verificação manual** (não automatizável): fluxo completo num navegador desktop e num
  viewport/dispositivo mobile real — criar sala, outro peer entra e vê o stream, peer
  espectador clica "Compartilhar" e vira apresentador, "Trocar fonte" sem derrubar
  viewers, "Parar" mantém todo mundo na sala, sair da sala de verdade.

---

## 8. Riscos

| Risco | Mitigação |
|---|---|
| Migração de framework é uma reescrita grande da UI inteira — risco de regressão silenciosa em comportamento que hoje funciona (autoplay/gesture de áudio, fullscreen do container não do `<video>`, deep link) | Módulos de lógica (`host.ts`, `viewer.ts`, `session.ts` novo) mantêm a mesma superfície de comportamento — só a camada de renderização muda; checklist manual dos fluxos golden-path antes de dar como concluído (ver §7) |
| Breakpoint fixo (`640px`) não cobre todo dispositivo real | Estrutura de base já é responsiva por CSS Grid/flex — o breakpoint só liga/desliga a presença dos controles de compartilhar, não redesenha a estrutura inteira |
| Emulador de devtools não captura tudo que um dispositivo mobile real captura (teclado, gestos, rotação) | Testar em pelo menos um dispositivo mobile real antes de considerar o critério de aceite de responsividade cumprido, não só no emulador |
| Grid com várias streams numa tela pequena de celular fica ilegível | Aceito — mobile nunca aparece com muitas tiles simultâneas na prática hoje (é viewer-only, e otimização de grid pra dezenas de streams já é YAGNI conhecido desde a spec 3) |

---

## 9. Critérios de aceite

1. `web/` inteiro roda em React 19 + Vite; `ui.ts`/`main.ts`/`styles.css` removidos; os
   módulos compartilhados mantêm a mesma API pública (nada em `desktop/` quebra).
2. Landing, `RoomGate`, `ShareSetupGate` e `LiveRoom` usam `tokens.css` — cores por sala,
   Rubik, tally light — mesma linguagem visual do desktop.
3. Abaixo de 640px: "Criar sala" não aparece na landing; "Compartilhar" não aparece na
   barra de controles; nenhum caminho de UI mobile alcança `ShareSetupGate`.
4. Em qualquer largura ≥640px: clicar "Compartilhar" numa sala em que já se está (sem ter
   criado a sala) abre `ShareSetupGate` e, ao confirmar, começa a transmitir
   (`start-sharing`) sem sair da sala nem recarregar a página.
5. Grid ao vivo mostra uma tile por peer compartilhando, atualiza dinamicamente ao
   começar/parar, sem esperar reload.
6. Chip de participantes abre um painel com username, status de conexão e indicador de
   quem está compartilhando.
7. Barra de controles mostra "Trocar fonte" só pra quem está compartilhando no momento.
8. Suite Vitest de `web/` passa, incluindo os novos testes de componente.
9. `docs/ROADMAP.md` reflete a spec 3 como concluída e esta spec como o item em andamento.
10. Verificação manual completa (§7) feita num navegador desktop e num dispositivo mobile
    real, não só emulador.

---

## 10. Fora de escopo

Qualquer mudança em `signaling/` ou no protocolo (já pronto desde a spec 3). Compartilhar
tela em mobile — decisão definitiva, não adiamento (§5.2). Otimização de grid pra muitas
streams simultâneas (YAGNI já decidido na spec 3). Contas de usuário reais. Mudanças
visuais no app desktop (já recebeu identidade nas specs 1 e 3). PWA, instalável, service
worker.
