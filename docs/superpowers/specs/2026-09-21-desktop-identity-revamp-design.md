# Design: Revamp de identidade e shell do app desktop (spec 1 de 4)

> Data: 2026-09-21
> Escopo: identidade visual ("cada sala tem uma cor"), novo shell do app desktop (janela em modos, fluxo "Ir ao vivo") e painel ao vivo (conexão, saúde por espectador, áudio).
> Pré-requisito: as mudanças de reconexão (`clientId` estável, `RetryScheduler`), de player e de auto-update feitas em 2026-09-21 devem estar commitadas antes de implementar; o estado de conexão do painel depende delas.

---

## 1. Objetivo e escopo

### 1.1 Problema

O app desktop de hoje (`desktop/renderer/`) tem estes problemas, todos confirmados no código:

- Toda a UI é uma coluna única de `max-width: 720px` centralizada; ao vivo, o preview é limitado a 400 px de altura. Em janela grande sobra canvas vazio, e em modo ao vivo a janela compete com o conteúdo compartilhado.
- Não há marca dentro do app (só o ícone do executável) e as paletas de desktop (`#1a1b1e` / `#5b8cff`) e web (`#0d0f12` / `#3a7afe`) já divergem, sem tokens compartilhados.
- O host não vê o estado da conexão: queda e reconexão do sinalizador só vão para `console.log`, e o `PeerHub` do desktop não recebe `onMetrics`, então nenhuma métrica é coletada.
- "Criar sala" e "Compartilhar" são passos independentes: é possível iniciar o compartilhamento sem sala, e nada chega a ninguém.
- O código do spike de áudio (`test:run`, `latency:run`) está misturado com a UI no mesmo `renderer.js`.

### 1.2 Decomposição em quatro specs

| # | Spec | Conteúdo |
|---|------|----------|
| 1 | **Esta spec** | Fundação de identidade, shell do desktop, painel ao vivo |
| 2 | Ciclo de vida e preferências | Lembrar qualidade/fps/app excluído, confirmar ao fechar ao vivo, atalho global para parar, sempre-no-topo |
| 3 | Link fixo da sala | Mesmo link a cada abertura; exige segredo de host no servidor, senão quem entrar primeiro com o host offline vira o host |
| 4 | Restyle do web | Landing, sala e player sobre a fundação desta spec |

Estacionado, fora das quatro: addon nativo em Rust, reescrita da captura, spike de host sem Chromium (scap) e o áudio quando nenhum app de comunicação é detectado (hoje o áudio nem inicia nesse caso).

### 1.3 Dentro desta spec

- Fundação de identidade em `web/src/brand/` (tokens, identidade da sala, fonte, ícone).
- Ícone novo (barras de cor) no app desktop, no instalador e como favicon do site.
- Corte de idiomas do Electron.
- Reescrita da UI do desktop em React, com três modos de janela.
- Fluxo "Ir ao vivo" transacional.
- Painel ao vivo com estado de conexão, saúde por espectador e medidor de áudio com mudo.
- Atualização dos harnesses `--verify-*` e novo `--screenshot` por modo.

---

## 2. Decisões

| Decisão | Escolha | Motivo |
|---|---|---|
| Personalidade | "Sala de amigos" | O recurso de excluir o áudio do Discord indica uso em call com amigos |
| Direção visual | "Cada sala tem uma cor": interface neutra, a cor vem da sala | Mais social e distintiva; a cor carrega a identidade |
| Ícone | Barras de cor (padrão de TV com as cinco cores das salas) | Liga o ícone ao sistema de identidade e se destaca numa aba cheia de ícones cinza |
| Modo ao vivo | Compacto e expansível | O host joga ou assiste na tela que compartilha |
| Nome da sala | Apelido derivado do link (hash) | Link continua aleatório e inadivinhável; sem mudança de servidor |
| Motor | Electron mantido | WebRTC, `desktopCapturer` e `MediaStreamTrackGenerator` vêm do Chromium |
| UI | React 19 com store externo (`useSyncExternalStore`) | UI é função de estado com várias fontes vivas; ecossistema e testes |
| Fonte | Rubik (OFL), servida localmente | CSP `'self'` do desktop bloqueia fontes remotas |

---

## 3. Fundação de identidade (`web/src/brand/`)

O desktop já importa `web/src/*.ts` por caminho relativo (`signaling`, `rtc`, `ice`); a marca segue o mesmo padrão. Tudo aqui é agnóstico de framework.

### 3.1 Tokens (`tokens.css`)

Variáveis CSS na raiz, sem seletor de tema (o app é escuro).

| Token | Valor | Uso |
|---|---|---|
| `--base` | `#111318` | Fundo |
| `--panel` | `#1a1d24` | Painéis |
| `--line` | `#2a2e38` | Bordas |
| `--text` | `#f1f2f6` | Texto |
| `--muted` | `#8f96a6` | Texto secundário |
| `--live` | `#ff5a7a` | Ponto "no ar" |
| `--reconnecting` | `#ffb02e` | Estado reconectando |
| `--room-manga` | `#ffb02e` | Cor de sala |
| `--room-framboesa` | `#ff5a8a` | Cor de sala |
| `--room-menta` | `#3ee6b0` | Cor de sala |
| `--room-ceu` | `#5bc0ff` | Cor de sala |
| `--room-uva` | `#9b6bff` | Cor de sala |
| `--radius-panel` | `14px` | Painéis |
| `--radius-btn` | `12px` | Botões |

`--accent` (botão primário, chip da sala) é definido em runtime como a cor da sala corrente; sem sala, `--room-manga`.

### 3.2 Identidade da sala (`room-identity.ts`)

Função pura `roomIdentity(slug: string): { name: string; color: RoomColor }`.

- Hash: FNV-1a de 32 bits sobre os bytes UTF-8 do slug.
- `colorIndex = hash % 5`, na ordem manga, framboesa, menta, céu, uva.
- `wordIndex = floor(hash / 5) % 24`, sobre a lista: pipoca, sofá, cinema, domingo, biscoito, pijama, cobertor, almofada, sorvete, brigadeiro, pastel, café, lanche, madrugada, sessão, maratona, pizza, controle, fone, tela, sinal, luz, trilha, clube.
- `name = "<cor>-<palavra>"`, por exemplo `menta-pipoca`. Host e espectadores calculam o mesmo resultado a partir do slug.
- O nome é só apelido: o endereço da sala continua sendo o slug aleatório de 12 caracteres, e colisões de nome entre salas diferentes são inofensivas.
- `peerColor(peerId): RoomColor` reaproveita o hash apenas para a cor (bolinha de cada espectador).

### 3.3 Tipografia

Rubik 500 e 600 (marca e títulos) via `@fontsource/rubik` (OFL), importada em `tokens.css` e resolvida pelo esbuild (`--loader:.woff2=file --loader:.woff=file`) e pelo Vite. Corpo em `system-ui`. O arquivo de licença da fonte acompanha os binários.

### 3.4 Ícone

Master em `web/src/brand/icon/vsbl-icon.svg` (viewBox 256, tile `#15181f` com raio 58):

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <defs><clipPath id="s"><rect x="46" y="62" width="164" height="120" rx="28"/></clipPath></defs>
  <rect width="256" height="256" rx="58" fill="#15181f"/>
  <g clip-path="url(#s)">
    <rect x="46"  y="62" width="33" height="120" fill="#ffb02e"/>
    <rect x="79"  y="62" width="33" height="120" fill="#ff5a8a"/>
    <rect x="112" y="62" width="33" height="120" fill="#3ee6b0"/>
    <rect x="145" y="62" width="33" height="120" fill="#5bc0ff"/>
    <rect x="178" y="62" width="33" height="120" fill="#9b6bff"/>
  </g>
  <rect x="102" y="196" width="52" height="14" rx="7" fill="#f1f2f6"/>
</svg>
```

Script versionado `desktop/scripts/build-icons.mjs` (dependências de desenvolvimento: `@resvg/resvg-js` e `png-to-ico`) gera:

- `desktop/build/icon.ico` com camadas 16, 24, 32, 48, 64, 128 e 256 (já referenciado por `win.icon`, `nsis.installerIcon`, `nsis.uninstallerIcon` e pelo `BrowserWindow`).
- `web/public/favicon.svg`, `web/public/favicon.ico` (16, 32, 48) e `web/public/apple-touch-icon.png` (180).

### 3.5 Web (apenas o necessário)

Criar `web/public/` com os arquivos acima e adicionar ao `<head>` de `web/index.html`: `<link rel="icon" href="/favicon.svg" type="image/svg+xml">`, `<link rel="icon" href="/favicon.ico" sizes="48x48">` e `<link rel="apple-touch-icon" href="/apple-touch-icon.png">`. O restyle completo é a spec 4.

### 3.6 Instalador

`build.electronLanguages: ["pt-BR", "en-US"]` em `desktop/package.json`. Medição atual: instalador de 78,1 MB, `locales` com 41 MB descompactados em 55 idiomas. A economia esperada no instalador é da ordem de 10 MB (estimativa, a confirmar medindo antes e depois).

---

## 4. Shell do desktop

### 4.1 Estrutura do renderer

```
desktop/renderer/
  index.html
  main.tsx                     entrada: monta <App/>
  app/App.tsx                  roteia por fase e modo
  views/SetupView.tsx          fontes (abas Telas/Janelas) + painel da sala
  views/SourcePicker.tsx
  views/LivePanel.tsx          compacto e expandido
  views/RoomChip.tsx, ViewerList.tsx, AudioMeter.tsx, StatusChip.tsx
  state/store.ts               store externo + seletores
  services/session.ts          sala + PeerHub (lógica hoje em signaling-entry.ts)
  services/capture.ts          startShare/stopShare/áudio nativo (movido de renderer.js, comportamento inalterado)
  lib/audio-level.ts           funções puras (testadas)
  lib/viewer-health.ts         função pura (testada)
  harness/                     spike e hooks --verify-* isolados
```

O bundle passa de `signaling-bundle.js` para `app.js` mais `app.css` (esbuild com `--jsx=automatic`, `--bundle`, loaders de fonte). `window.__vsblRtc`, `window.__activeShare`, `window.__picker` e `window.__vsblQuality` permanecem como shims finos para os harnesses.

Tabs de Telas/Janelas são implementadas à mão com `role="tablist"`. Radix não entra nesta spec (fica para a spec 2, quando houver diálogo de confirmação).

### 4.2 Modos de janela

Uma única `BrowserWindow`. O processo principal controla o tamanho.

| Modo | Tamanho | Redimensionável |
|---|---|---|
| `setup` | 1000×640, mínimo 860×560 | sim |
| `compact` | 380×230 | não |
| `expanded` | 960×620, mínimo 760×520 | sim |

- Contrato IPC: `vsblDesktop.setWindowMode(mode)` no preload, `ipcMain.handle('window:set-mode', ...)` no principal, que aplica `setMinimumSize`, `setResizable` e `setContentSize`, e devolve os bounds aplicados.
- Ao sair de `setup`, o principal guarda os bounds; ao voltar, restaura. O canto superior esquerdo é mantido nas transições e os bounds são ajustados à `workArea` do display.
- Estado de janela visível é relayado por IPC (`window:visibility` em `minimize`, `restore`, `hide`, `show`).

### 4.3 Views

Configuração:

```
+--------------------------------------------------------------+
| vsbl                                     sala menta-pipoca   |
+------------------------------------+-------------------------+
| [Telas] [Janelas]                  | Sala                    |
| +------+ +------+ +------+         |  menta-pipoca  [copiar] |
| |thumb | |thumb | |thumb |         |  senha (opcional)       |
| +------+ +------+ +------+         | Áudio                   |
| +------+ +------+                  |  excluir: [Discord   v] |
| |thumb | |thumb |                  | Qualidade               |
| +------+ +------+                  |  [1080p v]  [60 fps v]  |
|                                    |  [ Ir ao vivo ]         |
+------------------------------------+-------------------------+
```

Compacto ao vivo:

```
+----------------------------------+
| (o) no ar             3 pessoas  |
| sala menta-pipoca     [copiar]   |
| 24 ms · 60 fps      áudio [|||  ]|
| [Trocar tela] [Parar] [expandir] |
+----------------------------------+
```

Expandido:

```
+--------------------------------------+---------------------+
|                                      | (o) no ar           |
|          preview grande              | sala menta-pipoca   |
|          (o que os espectadores      | áudio [|||  ] [mudo]|
|           estão vendo)               | Espectadores        |
|                                      | o  24 ms  60 fps    |
|                                      | o  61 ms  58 fps    |
|                                      | [Trocar tela][Parar]|
+--------------------------------------+---------------------+
```

- Miniaturas do `desktopCapturer` passam de 300×200 para 480×270 (`sources:list` no principal). O prefixo do id da fonte (`screen:` ou `window:`) separa as abas. A lista continua sendo atualizada a cada 2 s, e a atualização é pulada fora da fase `setup`.
- O nome e a cor da sala aparecem já na configuração, calculados do slug gerado localmente (`genSlug()`) antes de qualquer conexão. "Nova sala" gera outro slug.
- Se já existe sala aberta nesta execução (após um "Parar"), o campo de senha aparece desabilitado com o aviso "definida na criação da sala", e "Nova sala" fica disponível.
- `--accent` reflete a cor da sala em todo o app.

### 4.4 "Ir ao vivo"

Fase do store: `setup`, `starting`, `live`, `switching`, `stopping`. O botão só habilita com uma fonte escolhida. Sequência:

1. Checagem de plataforma (`checkPlatformSupported`, existente).
2. `ensureRoom()`: se não há sala aberta, conecta o sinalizador e entra na sala com o slug e a senha da configuração, aguardando `room-joined` com timeout de 10 s. Falha: mensagem "Não foi possível abrir a sala" na configuração, nenhuma captura iniciada.
3. Captura: vídeo por `getUserMedia` (desktop) mais áudio nativo, com queda para só vídeo e aviso visível como hoje (`services/capture.ts` mantém o comportamento). Falha: sai da sala se ela foi aberta nesta ação, mostra o erro e volta à configuração.
4. Oferece a stream a todos os peers presentes (`offerStreamToAllPeers`, que já cobre quem entrou antes do compartilhamento).
5. `webContents.setBackgroundThrottling(false)`, `setWindowMode('compact')`, fase `live`.

"Parar": fecha as conexões de mídia (`stopSharing`), para a captura, restaura o throttling, volta à configuração com a mesma sala aberta (mesmo link, mesmo nome e cor). Espectadores que continuam na sala veem o estado vazio até o próximo "Ir ao vivo".

### 4.5 Trocar tela

Em modo ao vivo, "Trocar tela" abre só o painel de fontes (`switching`) e volta ao modo anterior ao confirmar ou cancelar. A troca reaproveita `performSwitchSource` e `replaceVideoTrack` (sem renegociar), como hoje.

### 4.6 Ciclo de vida da renderização

Enquanto ao vivo, o renderer não pode ser estrangulado pelo Chromium: com a janela coberta por um jogo ou minimizada, timers ficam sujeitos a throttling, e o heartbeat do socket.io e a coleta de métricas dependem de timers. Por isso `setBackgroundThrottling(false)` durante `live`. Como isso também desliga a Page Visibility API, o medidor de áudio e a coleta de métricas pausam explicitamente a partir dos eventos `minimize` e `hide` relayados pelo principal, e retomam em `restore` e `show`. O medidor é limitado a 30 fps.

---

## 5. Painel ao vivo: dados

### 5.1 Conexão

`Signaling` (`web/src/signaling.ts`) passa a expor `onDisconnect`, `onConnectError` e `onReconnectAttempt`, além de `onConnect` e `onReconnect` já existentes. O store deriva `connection`:

| Estado | Condição | Indicador |
|---|---|---|
| `online` | socket conectado e sala confirmada | ponto `--live` pulsando, "no ar" |
| `reconnecting` | socket desconectado, tentativas em andamento | ponto `--reconnecting`, "reconectando" |
| `offline` | `navigator.onLine === false` | ponto `--muted`, "sem rede" |

### 5.2 Saúde por espectador

- `PeerHub.readMetrics` passa a ler também `outbound-rtp` de vídeo (`framesPerSecond` e `qualityLimitationReason`), além do RTT do par de candidatos já lido. `ConnectionMetrics` ganha `limitation: "none" | "bandwidth" | "cpu" | "other" | null`. O viewer web continua lendo `inbound-rtp`.
- O desktop passa a fornecer `onMetrics` ao `PeerHub`, alimentando o store por peer.
- `viewerHealth({ state, rttMs, fps, targetFps, limitation })` devolve `connecting`, `good`, `weak` ou `bad`, primeira regra que casar:
  - `connecting`: `state` é `new` ou `connecting`.
  - `bad`: `state` é `disconnected`, `failed` ou `closed`, ou `rttMs > 250`, ou `fps < 0.5 × targetFps`.
  - `weak`: `rttMs > 100`, ou `fps < 0.8 × targetFps`, ou `limitation` é `bandwidth` ou `cpu`.
  - `good`: caso contrário.
  - Métrica ainda não medida (`null`) não degrada o resultado.
- Compacto: contagem de espectadores e o pior caso (`bad` > `weak` > `connecting` > `good`). Expandido: uma linha por espectador com bolinha (`peerColor`), ping, fps e saúde. O peer id muda a cada reconexão, então a cor da bolinha muda junto (aceito).

### 5.3 Áudio

- `computeLevel(samples: Float32Array): { rms, peak }` sobre o PCM entrelaçado que chega em `onAudioEvent`. `fraction = clamp((20·log10(max(rms, 1e-6)) + 60) / 60, 0, 1)`; o medidor acende `ceil(fraction × 5)` de 5 segmentos, com queda suave de 300 ms.
- O nível vive numa ref mutável, fora do estado do React; o medidor lê a ref em `requestAnimationFrame`.
- Mudo é `audioTrack.enabled = false`: os espectadores recebem silêncio e a captura continua. Estados no painel: `ligado`, `mudo`, `sem áudio` (com o motivo: captura falhou ou nenhum app de comunicação selecionado).

### 5.4 Store

Um módulo (`state/store.ts`) com estado imutável e assinantes, lido por `useSyncExternalStore` com seletores. Produtores: `services/session.ts` (sinalizador e `PeerHub`), `services/capture.ts` e o relay de visibilidade da janela. Campos: `phase`, `mode`, `slug`, `password`, `sources`, `selectedSourceId`, `excludePid`, `qualityId`, `fps`, `connection`, `viewers` (mapa `peerId → { state, metrics, health }`), `audio` (`on` | `muted` | `unavailable` e motivo), `error`.

---

## 6. Testes e verificação

- **Unitários (vitest, rodam em Linux):** `room-identity` (em `web/test/`, junto do código: determinismo, nome combinando com a cor, distribuição razoável), `viewerHealth` (cada limiar), `audio-level` (RMS, pico, mapeamento em segmentos, silêncio) e derivações do store (conexão, contagem, pior caso), estes três em `desktop/test/`. Vitest é adicionado ao `desktop/`, com poucos testes de renderização das três views a partir de estados fixos (jsdom e testing-library).
- **Harnesses `--verify-*` (rodam no Windows):** atualizados para o fluxo novo. A senha passa a ser um campo da configuração e "Ir ao vivo" substitui "Criar sala" mais "Compartilhar", então `#create-room-btn` deixa de existir. A UI expõe `window.__vsblUi.settled()` para aguardar o render. Cobrem também as falhas de "Ir ao vivo" (sala não abre, captura falha).
- **Verificação visual:** o harness `--screenshot` gera um PNG de cada modo (configuração, compacto, expandido) em `.superpowers/shots/` dentro do repo, para leitura direta. Esta máquina de desenvolvimento não tem navegador para captura própria.
- **Manual no Windows:** derrubar a rede e ver o painel passar a "reconectando" e voltar a "no ar"; conectar um espectador no navegador e ver saúde, medidor e mudo (silêncio no espectador); ícone na barra de tarefas, janela, instalador, desinstalador e aba do navegador.

---

## 7. Riscos

| Risco | Mitigação |
|---|---|
| Throttling do Chromium com a janela coberta por um jogo pode atrasar o heartbeat do socket.io e contribuir para quedas de sinalização (hipótese, não medida) | `setBackgroundThrottling(false)` ao vivo; validar no Windows com a janela coberta por 10 minutos ou mais |
| Render assíncrono do React quebra harnesses que leem o DOM logo após um clique | `window.__vsblUi.settled()` e uso nos harnesses; validar no Windows |
| `setContentSize` com DPI escalado no Windows pode dar tamanho diferente do esperado | Dimensionar em pixels de conteúdo e conferir em 100% e 150% |
| `qualityLimitationReason` ausente em alguma versão do Chromium | Tratar `null` como sem sinal (já previsto em `viewerHealth`); Electron 33 (Chromium 130) expõe o campo |
| Fonte e corte de idiomas podem alterar o tamanho do bundle e do instalador | Registrar tamanhos antes e depois no plano |
| As mudanças do dia (reconexão, player, auto-update) ainda não estão commitadas | Commitar antes de iniciar o plano de implementação |

---

## 8. Critérios de aceite

1. Os três modos de janela funcionam, com as transições `setup` → `compact` → `expanded` → `setup`, restaurando os bounds da configuração.
2. "Ir ao vivo" é transacional: falha ao abrir a sala não inicia captura, e falha de captura não deixa sala aberta por essa ação. Não existe mais compartilhamento sem sala.
3. O painel mostra `reconectando` ao derrubar a rede e volta a `no ar` ao restabelecer, com o espectador retomando a stream.
4. Saúde por espectador, medidor e mudo funcionam com um espectador real no navegador; mudo entrega silêncio.
5. O ícone de barras de cor aparece na barra de tarefas, na janela, no instalador, no desinstalador e como favicon do site.
6. O instalador reduz de tamanho com `electronLanguages` (valor antes e depois registrado).
7. Testes unitários passam; harnesses atualizados passam no Windows; PNGs dos três modos revisados.

---

## 9. Fora de escopo

Preferências, confirmar ao fechar, atalho global e sempre-no-topo (spec 2); link fixo e segredo de host (spec 3); restyle do web (spec 4); addon nativo em Rust, reescrita da captura, spike de host nativo com scap e áudio sem app de comunicação (estacionados).
