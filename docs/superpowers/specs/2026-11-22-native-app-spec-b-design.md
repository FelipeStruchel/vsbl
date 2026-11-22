# Design: App nativo (Spec B) — UI, viewing, paridade, empacotamento, migração

Status: **aprovado pelo usuário** (2026-11-22). Continua o
`2026-11-19-native-rust-desktop-design.md` (spec-mãe) e consome o motor da Spec A
(concluída: capture DLL, WebRTC via libwebrtc, sinalização, sessão headless; Gate A passou em
rede limpa, ver `docs/superpowers/baselines/gate-a.md` e `2026-11-19-transport-decision.md`).

## 1. Intenção

Substituir o app Electron (`desktop/`, >100 MB instalado, ~595 MB de RAM em uso, 54–70% de um
núcleo) por um app **nativo Windows sem Chromium**, mantendo tudo que o usuário usa hoje e
corrigindo as dores que ele apontou. Sai **um único release**, só quando host + viewing +
paridade estiverem prontos. Prioridades herdadas: latência > previsibilidade (p95/p99) >
tamanho do instalador > CPU/memória.

### Dores do app atual que esta spec precisa resolver (palavras do usuário)

1. **Link `vsbl://` abre o app mas raramente preenche a sala.** Causa provável (lida no código):
   `desktop/main/index.js` manda o slug ao renderer em `did-finish-load`, antes de o React ter
   registrado o ouvinte; o aviso se perde.
2. **Entrar numa sala por link deve perguntar**, não preencher sozinho: popup "Entrar na sala X?
   [Entrar] [Cancelar]".
3. **Sem app selecionado para excluir, o app não captura nenhum áudio** (`services/capture.ts`
   marca "no-app-selected"). O usuário espera áudio mesmo sem configurar exclusão.
4. **Medidor de latência mais exato no view estendido**, em vez de só "qualidade do sinal".

## 2. Objetivos

- Paridade funcional com as specs 1–3 (`2026-09-21`, `2026-09-23` x2): setup com salas, nome e
  cor da sala, senha, escolha de fonte (telas/janelas com miniaturas), qualidade e FPS, ir ao
  vivo, trocar fonte sem derrubar espectadores, painel ao vivo (RTT, fps, limitação, nível de
  áudio, mudo), modos de janela (setup 1000×640 / compacto 380×230 / expandido 960×620),
  sempre-no-topo, atalho global de parar (Ctrl+Alt+Shift+P), confirmar fechar durante o
  share, preferências persistidas, login por token de dispositivo (`session.json`), username,
  entrar por link/`vsbl://`, **viewing dos outros apresentadores** (grid), reconexão com
  backoff, auto-update, (o app atual **não tem tray**: fica fora).
- Corrigir as quatro dores acima (ver §5).
- Nenhum Chromium/WebView2 no app final.
- Latência, CPU, memória e tamanho **no mínimo** os números do Gate A; instalador ≤ 40 MB
  (meta, a justificar se passar).

## 3. Não-objetivos / anti-objetivos

- Não reescrever `web/` nem mudar o protocolo (o `signaling/` já ganhou o período de
  tolerância opt-in da Spec A; nada além disso).
- Só Windows ≥ build 20348. Sem macOS/Linux.
- Não é objetivo copiar pixel a pixel a UI React; é objetivo manter os fluxos e a identidade
  (tokens de `web/src/brand/`, "cada sala tem uma cor").
- Anti-objetivo: viewing que consome mais CPU/memória que o Electron atual para o mesmo grid;
  regressão de latência do host; perder o token de dispositivo de quem atualiza.

## 4. Abordagens consideradas (viewing)

O grid precisa decodificar e desenhar N streams dentro da UI Slint.

| | Descrição | Custo / risco |
|---|---|---|
| **A (escolhida)** | Decode por software (FFmpeg dentro do libwebrtc), cada frame vira imagem Slint | Simples; já funcionando no motor (~5% de um núcleo a 720p30/stream); CPU e cópias sobem rápido com N × 1080p |
| B | Decode por hardware (D3D11VA) + textura compartilhada com Slint/wgpu | Menor CPU; depende de integração wgpu jovem do Slint e de construir decoder HW |
| C | Cada vídeo numa janela filha HWND com swapchain D3D11 própria | Mais rápido e previsível; complexidade de sobreposição (popups, overlays, sempre-no-topo) |

**Decisão do usuário: A**, com o decode/render atrás de um trait para trocar sem reescrever a
UI. **Critério de saída (medido antes de investir em B/C):** grid de 4 streams 1080p30 no
hardware de referência (a máquina do usuário, NVIDIA) deve ficar abaixo de 25% de um núcleo
somando todos os processos e sem queda de fps; **se NÃO passar**, migra para B (e para C só se B
falhar). Se passar, o plano termina em A. Os 25% são um ponto de partida a confirmar com a medição.

## 5. Comportamentos novos / corrigidos

### 5.1 Deep link `vsbl://room/<slug>`
- O processo guarda o link recebido (argv na primeira instância; instância única com
  encaminhamento de argv da segunda) numa **fila lida pela UI quando estiver pronta** (modelo
  "pull", sem corrida).
- Ao ler, a UI abre um **popup de confirmação** ("Entrar na sala <nome> (<cor>)?"). Nunca entra
  sozinho, com o app aberto, fechado ou em compartilhamento. Cancelar descarta o link. Slug
  inválido é ignorado com aviso discreto.
- Mantém o registro `vsbl://`, o mesmo AppID e caminho de instalação da 0.1.x.

### 5.2 Áudio padrão
- Sem exclusão escolhida: capturar **todo o áudio do sistema** (loopback padrão).
- Com exclusão: process-loopback excluindo a árvore do processo escolhido (como hoje).
- O estado "sem áudio" só aparece em falha real de captura, com o motivo.
- Precisa de decisão do builder sobre o eco do próprio app/viewing (ver §9).

### 5.2b Mudo
- Continua sendo silêncio no stream com a captura ativa.

### 5.3 Medidor de latência (view estendido)
- Mostra a **estimativa** (RTT + jitter buffer + decode + apresentação) com qualquer host,
  incluindo o viewer web como host.
- Quando o host é o app novo, o host marca o instante de captura nos pacotes (extensão RTP
  `abs-capture-time` ou equivalente) e o viewer calcula latência **de ponta a ponta** com
  offset de relógio estimado a partir de RTCP; o medidor indica visivelmente "estimada" vs
  "medida". A precisão real do offset (±ms) deve ser medida num spike antes de prometer
  número.
- Também mostra p50/p95/p99 da janela recente, não só o valor instantâneo.

## 6. Arquitetura

- Workspace `desktop-rs/`: crate nova `vsbl-app` (UI Slint, janelas, prefs, deep link, atalho,
  tray, updater) sobre `vsbl-core` (Session), `vsbl-rtc`, `vsbl-signaling`, `vsbl-capture`.
- Viewing: novo módulo em `vsbl-rtc`/`vsbl-core` (receber track, decodificar, entregar frames
  por trait `VideoSink`) e a view de grid em `vsbl-app`.
- Estado: store único (como o `state/store.ts`), eventos de `SessionEvent`, UI reativa.
- Prefs: `%APPDATA%\vsbl\prefs.json` (mesmos campos), `session.json` mantido.

## 7. Empacotamento, migração, atualização

- Instalador NSIS ou MSI assinado com o fluxo de assinatura atual; **mesmo AppID e pasta**,
  registro `vsbl://`, atalhos.
- **Ponte:** última versão do Electron (0.1.x+1) baixa e roda o instalador novo (mesmo
  mecanismo do auto-update atual); o app novo lê `session.json`/prefs do `userData` antigo.
- Auto-update do app novo contra o mesmo `/download/` da VPS (formato do manifesto a definir
  pelo builder; o app antigo precisa continuar enxergando a ponte).
- Remoção do Electron (`desktop/`) só **depois** do release e de um período de convivência.
- Revisão de licenças antes de distribuir: libwebrtc/FFmpeg com H.264, Slint, Opus,
  OpenH264.
- Toolchain de release: VS2022 ≥ 17.14, versão e hash do prebuilt libwebrtc travados, patch
  C++ versionado.

## 8. Fases (ordem sugerida)

0. **Mini-spike Slint** (já previsto na spec-mãe): janela compacta/expandida, sempre-no-topo,
   atalho global, tray, popup modal, licença. Falhou → reavaliar egui.
1. Shell + setup + ir ao vivo + painel (paridade do host).
2. Deep link + popup, prefs, atalho, sempre-no-topo, confirmar fechar, reconexão.
3. Viewing (trait + A) + grid + medidor de latência (estimado, depois medido).
4. Áudio padrão + modos de exclusão, mudo, medidor de áudio.
5. Empacotamento, ponte, auto-update, assinatura, licenças.
6. Gate B: medição final (latência, CPU, memória, tamanho, grid de 4 streams), testes de
   perda e limite de banda, teste manual do Discord exclude. Só então o release.

## 9. Fica para o builder

- Estrutura de crates/módulos exata, bibliotecas (tray, global hotkey, updater, instalador).
- Como evitar eco/duplicação do áudio do próprio vsbl ao capturar o sistema todo (excluir o
  próprio processo do app por padrão é a sugestão).
- Formato exato do popup, strings e layout, seguindo os mockups das specs 1 e 3 e os tokens
  de marca.
- Pendências da Spec A que entram no Gate B: rodada com perda no headless, limite de banda,
  Discord exclude manual, `spawn_blocking` em start/stop e canal de mídia limitado.

## 9b. Decisões tomadas pelo redator (a conferir)

Resolvidas com base no código atual ou como proposta minha; o usuário pode corrigir.

- **Ponte de migração simplificada (fato do código):** hoje é NSIS (`oneClick:false`),
  `electron-updater` com provider genérico em `/download/`, appId `com.vsbl.desktop`,
  instalador **sem assinatura** (SmartScreen avisa). Basta publicar o instalador novo como
  **NSIS com o mesmo appId** e um `latest.yml` (versão maior, sha512 e blockmap do .exe) no
  `/download/`: o Electron antigo atualiza para ele sozinho, sem lançar uma versão
  intermediária de Electron. Instalador **tem que ser NSIS** (não MSI). O `userData` antigo é
  `%APPDATA%\vsbl` (`session.json`, `prefs.json`).
- **Assinatura:** hoje não existe; manter sem assinatura na v1 (como o spec-mãe previa
  "manter o fluxo atual"); assinar é um item opcional separado.
- **Prefs persistidas:** `qualityId`, `fps`, `excludePid`, `alwaysOnTop` (mais o que a spec 2
  descreve); sem tray, então "fechar para a bandeja" não existe.
- **Latência "medida":** se o offset de relógio ficar impreciso demais no spike, o medidor
  continua rotulado "estimada" (não bloqueia o release). O medidor vive no view
  estendido/grid do app nativo; o viewer web não muda.
- **Critérios do mini-spike Slint (go/no-go):** janela compacta 380×230 sem moldura e
  arrastável, sempre-no-topo com popup modal por cima, atalho global funcionando com outro app
  em foco, janela que alterna entre 3 tamanhos sem piscar, licença royalty-free aceitável.
- **Medição do grid de 4 streams:** feita já na fase 3 (não só no Gate B), com 4 hosts
  sintéticos headless (`vsbl-headless`) na máquina do usuário (NVIDIA); falha ali → B antes de
  terminar a UI.
- **Áudio / eco:** o processo do próprio app é excluído da captura de sistema por padrão
  (o áudio dos streams que você assiste não volta para os seus espectadores).
- **Reversão:** manter na VPS o instalador da 0.1.4 para reinstalação manual; sem convivência
  lado a lado (mesmo appId/pasta).
- **Link recebido durante o share (decidido pelo usuário):** se o link é para a sala em que o
  app já está, **não faz nada**. Se é para outra sala, o popup pergunta "Parar de compartilhar
  e entrar na sala X?": **Sim** → para o share, sai da sala atual e entra na nova; **Não** →
  descarta o link e continua como está. Fora de um share, o popup normal "Entrar na sala X?".
  Vários links na fila: vale o último.

## 10. Critérios de aceite (resumo)

- Todas as funções da §2 funcionam no app nativo, sem processo Chromium.
- Link `vsbl://` sempre abre o popup, e "Entrar" entra na sala certa (teste repetido, app
  fechado e aberto, 20 tentativas sem falha).
- Sem exclusão há áudio de sistema; com exclusão o app escolhido some do áudio.
- Medidor mostra estimada e (host novo) medida de ponta a ponta, com p50/p95/p99.
- Grid de 4 streams dentro do critério da §4; instalador ≤ 40 MB (ou justificado).
- Usuário da 0.1.x atualiza pela ponte sem perder o token e sem reconfigurar nada.
