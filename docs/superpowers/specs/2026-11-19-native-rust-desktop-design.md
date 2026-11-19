# Desktop nativo em Rust, sem Chromium — design

Data: 2026-11-19. Status: aprovado pelo usuário.

**Entrega única.** O app nativo só sobe para produção quando estiver completo (host **e**
viewing, paridade total). Não há release parcial "só host". O trabalho é dividido em duas
specs apenas para organizar o planejamento; nenhuma delas é lançada sozinha:

- **Spec A — Motor:** captura/encode (DLL), transporte WebRTC, sinalização, núcleo sem UI
  (Fases 0–3 abaixo).
- **Spec B — App:** UI, viewing, paridade, empacotamento, migração e remoção do Electron
  (Fases 4–5).

Este documento é o design guarda-chuva das duas; cada uma ganha seu próprio plano de
implementação. A Spec B só é detalhada depois que o gate da Fase 2 da Spec A passar.

## Intenção

Trocar o app desktop (Electron + React + addon C++) por um app nativo Windows, sem
Chromium, com núcleo em Rust e um DLL de captura próprio. `web/` (host + viewer no
navegador) e `signaling/` não mudam.

O usuário não disse "por que" em uma frase; o que ele escolheu foi o caminho "B", depois
de eu oferecer latência de captura, tamanho do app e "tudo em Rust". Ele pediu para matar o
Chromium e manter Rust só "onde Rust entrega mais".

**Prioridades confirmadas pelo usuário, em ordem:** (1) latência; (2) previsibilidade, que
"pesa muito" — latência estável e sem picos, qualidade que não oscila; (3) tamanho do
instalador, que "pesa um pouco" (hoje passa de 100 MB); (4) CPU e memória, que pesam menos.
Mesclar Rust e C++ é aceito para chegar ao melhor resultado.

## Objetivos

- Capturar tela (Windows Graphics Capture) e áudio do sistema (WASAPI process-loopback com
  exclusão de processo, como hoje) num DLL próprio, entregando frames direto ao encoder de
  hardware, sem passar por `getDisplayMedia`/`getUserMedia`.
- Transmitir por WebRTC P2P para o viewer do navegador existente, mantendo TURN e o
  contrato de sinalização atuais (`web/src/protocol.ts` é o contrato; o servidor não muda).
- Paridade funcional com o desktop atual (specs 1–3 em `docs/superpowers/specs/`): salas,
  login por token de dispositivo, username, entrar por link e `vsbl://`, ir ao vivo / parar,
  trocar fonte sem derrubar viewers, presets de qualidade e FPS, painel ao vivo (RTT, fps,
  limitação, nível de áudio), reconexão com backoff, modos de janela, atalho global,
  sempre-no-topo, confirmar fechar durante o share, preferências, auto-update.
- Nenhum processo Chromium/WebView2 no app final.

## Não-objetivos

- Reescrever `web/` ou `signaling/` (nem em Rust, nem em WASM).
- macOS/Linux. Só Windows, como hoje.
- Mudar o protocolo de sinalização ou o fluxo de TURN.
- Reaproveitar o React atual: a UI é reescrita.

## Anti-objetivos (seria fracasso mesmo "funcionando")

- Qualidade de rede pior que a do Chromium (sem adaptação de bitrate, vídeo congelando em
  rede ruim).
- Latência não melhor que o Electron atual no mesmo preset (a razão de existir do projeto).
- Regressão do viewer do navegador: ele continua o cliente de referência.

## Restrições

- Compatibilidade de fio com `signaling/` (Socket.IO 4.8) e `web/src/protocol.ts`.
- O build do desktop só roda em Windows (MSVC). O fluxo de empacotar via cópia em
  `/mnt/c/...` do `CLAUDE.md` continua valendo; `cargo` não está instalado neste WSL.
- O Electron atual continua sendo entregue (auto-update) até o app nativo estar completo;
  nada é removido antes disso, e o nativo não é publicado antes disso.
- Meta de tamanho: instalador bem abaixo dos ~100 MB de hoje (meta inicial minha: ≤ 40 MB,
  confirmada ou ajustada com os números da Fase 0).
- Commits direto em `master`, sem branch/PR (convenção do projeto).

## Abordagens consideradas

- **A. Híbrido** — Electron fica; só o addon C++ vira DLL Rust (captura + encode). Menor
  risco, mas o Chromium continua. Descartada: o usuário quer matar o Chromium.
- **B. Núcleo Rust sem Chromium (escolhida)** — DLL de captura/encode + WebRTC em
  biblioteca + UI nativa Rust (Slint).
- **C. Núcleo Rust + UI em C# (WinUI/WPF)** — visual mais nativo, mas duas linguagens e a
  UI não é onde Rust entrega mais. Descartada.

Dentro de B há duas escolhas que **só um spike decide** (ver "Risco principal"): qual
biblioteca de WebRTC, e como o encoder de hardware se liga a ela.

## Arquitetura

Cargo workspace em `desktop-rs/` (nome é decisão do builder), crates:

| Crate | Papel |
|---|---|
| `vsbl-capture` | **O DLL de captura.** WGC (vídeo, textura D3D11) + WASAPI process-loopback (áudio, exclusão de processo e liveness do PID, como `loopback_capture.cc`) + encode de hardware H.264 (Media Foundation/NVENC/AMF/QuickSync) + enumeração de apps de comunicação (portar `process_enum.cc`). Compilado como `rlib` para o app e `cdylib` com ABI C, para ser testável isolado. |
| `vsbl-rtc` | Porte da `PeerHub` (`web/src/rtc.ts`): offer/answer, buffer de candidatos ICE, `replaceTrack`, métricas por peer (rtt/fps/limitação) a cada 1 s, `RetryScheduler` com os mesmos backoffs (1/2/4/8/15 s). Reordenar H.264 primeiro. |
| `vsbl-signaling` | Cliente do contrato de `signaling/` (room-joined, peer-joined/left, start/stop-sharing, signal), `clientId`/token de dispositivo persistido. |
| `vsbl-app` | UI Slint, modos de janela, prefs, deep link, atalho global, updater. |

Caminho de vídeo-alvo: frame WGC (textura GPU) → encoder de hardware → bitstream H.264 →
pacote RTP → rede. Sem cópia para a CPU quando possível.

Caminho de áudio: PCM float32 48 kHz estéreo do WASAPI → Opus → rede.

Nota: o desktop de hoje também **assiste** os outros (grid, spec 3). O app nativo precisa
decodificar e renderizar vídeo recebido (textura wgpu/Slint) — custo real, ver "Perguntas
abertas".

## Risco principal: encoder de hardware × biblioteca de WebRTC

No Chromium, o H.264 por hardware vem da camada de mídia do Chromium, não do libwebrtc
puro. Então "usar libwebrtc" **não** dá hardware encode de graça no Windows, e **não está
verificado** que o crate `libwebrtc` da LiveKit aceite um encoder externo. Dois caminhos
candidatos, a decidir no spike da Fase 2:

1. **libwebrtc (crate da LiveKit ou shim C++ próprio sobre ele)** com um
   `VideoEncoderFactory` que apenas repassa o bitstream do nosso encoder. Mantém o GCC/BWE
   do Chromium (adaptação de rede boa), mas pode exigir manter um fork/shim C++ do binding.
2. **`webrtc-rs`** aceitando amostras já codificadas (`TrackLocalStaticSample`). Encaixa
   limpo com encoder próprio e é Rust puro, mas **não** tem controle de congestionamento
   equivalente: teríamos que ler RTCP (REMB/TWCC/RR) e ajustar o bitrate do encoder nós
   mesmos.

Critério de escolha (gate): em link com perda/atraso simulados, o vídeo recebido no
navegador não pode degradar pior que o Electron atual no mesmo cenário; e latência
vidro-a-vidro menor, **incluindo p95/p99, não só a média** (previsibilidade). Se nenhum dos
dois passar, parar e voltar ao usuário (fallback: A).

**Desempate (dado as prioridades do usuário):** o caminho 1 (libwebrtc + shim C++) é o
favorito por padrão, porque o GCC/BWE do Chromium é a adaptação de rede mais testada e
previsível. O usuário aceitou manter C++ e um build Windows mais pesado. O `webrtc-rs` só
entra se o caminho 1 falhar o gate, porque escrever nosso próprio controle de congestionamento
é o maior risco para previsibilidade. O peso do libwebrtc no instalador (estimado em algumas
dezenas de MB, a medir) precisa caber na meta de tamanho.

## Fases

0. **Linha de base.** Medir o Electron atual (latência vidro-a-vidro 1080p30/60, CPU do
   host, memória, tamanho do instalador). Instalar toolchain Rust/MSVC. Define os números
   dos critérios de sucesso.
1. **`vsbl-capture` isolado.** CLI que captura + encoda e reporta fps/CPU/latência de
   captura. Gate: 1080p60 sustentado, abaixo do CPU do Electron.
2. **Spike de transporte.** Enviar o stream encodado ao viewer de `web/` via sinalização
   real e coturn. Escolhe o caminho 1 ou 2. Gate descrito acima.
3. **Núcleo headless.** `vsbl-signaling` + `vsbl-rtc`: entrar em sala, ir ao vivo, reconectar,
   trocar fonte, métricas. Testado contra o `signaling/` real (Postgres de teste, porta 55433)
   e contra o viewer do navegador.
4. **UI e paridade.** Slint, modos de janela, prefs, deep link, atalho global, grid de
   viewing (decode + render).
5. **Empacotar e virar a chave.** Instalador, auto-update, migração de quem tem 0.1.x
   instalado, remoção do Electron e do addon C++.

## Estratégia de testes

- `vsbl-capture`: lógica pura (seleção de fonte, liveness do PID, formato de PCM) atrás de
  traits, testável sem GPU; captura real só em testes marcados para Windows.
- `vsbl-rtc`/`vsbl-signaling`: contra o `signaling/` real, nunca mock da camada de dados
  (regra do projeto); casos de reconexão e `RetryScheduler` portados dos testes TS.
- Verificação ponta a ponta: viewer do navegador via Playwright/CDP, como em
  `desktop/native/spike/cdp-viewer-check.js`. Uma rodada limpa passando basta, sem perseguir
  flakiness depois que a lógica está provada.

## Decidido pelo usuário

- Abordagem B (sem Chromium, Rust onde entrega mais).
- Desktop é o alvo; `web/` e `signaling/` ficam.
- Entrega única, só com tudo concluído (host + viewing + paridade), dividida em duas specs
  só para planejamento.
- Prioridades: latência > previsibilidade > tamanho > CPU/memória.
- Aceita mesclar Rust e C++ (shim/fork do libwebrtc, build Windows mais pesado).

## Minhas decisões (a conferir)

- UI em **Slint** (não egui, não C#): leve, declarativa, bom para janela compacta/overlay.
- Cliente de sinalização: falar Socket.IO 4.8 de verdade (para não mexer no servidor nem no
  `web/`); se a lib Rust não for confiável, implementar engine.io mínimo sobre WebSocket.
- Updater e instalador novos (hoje `electron-updater` + NSIS): decisão do builder, com
  requisito de manter o mesmo host `/download/` na VPS.
- Codec: H.264 primeiro, como hoje.

## Decisões minhas depois da revisão (a conferir)

- **Critério "melhor que o Electron":** qualquer melhora mensurável de latência vidro-a-vidro
  em 1080p30 e 1080p60, com CPU do host não maior; "rede não pior" = mesmo cenário de perda e
  atraso simulados (ex.: 2% de perda, 80 ms de RTT) sem congelar mais que o Electron. Os
  números exatos saem da Fase 0; em caso limítrofe, o usuário decide.
- **Encoder:** Media Foundation primeiro (cobre NVENC, AMF e QuickSync via MFT, um único
  código). **Sempre preferir GPU** (decisão do usuário); software (OpenH264) só como último
recurso, quando nenhum encoder de hardware estiver disponível, com aviso na UI. Sem caminho
  específico por fabricante na v1.
- **Codec:** só H.264 na v1. Todo navegador-alvo decodifica H.264; confirmar profile/level
  e PLI/TWCC contra o viewer de `web/` na Fase 2.
- **Windows suportado:** build 20348 ou superior, o mesmo piso do `platform-check.js` de
  hoje (`MIN_WINDOWS_BUILD`, exigência do process-loopback com exclusão). Corrigido: a
  primeira versão deste documento dizia 19041, o que estava errado.
- **Slint:** licença royalty-free para desktop existe, mas **verificar os termos** antes da
  Fase 4; incluir um mini-spike de UI (janela compacta, sempre-no-topo, atalho global, tray)
  no início da Fase 4. Se falhar, reavaliar egui.
- **Migração de quem tem 0.1.x:** a última versão do Electron vira ponte (baixa o novo
  instalador). O app novo mantém o mesmo AppID, o mesmo caminho de instalação e o registro
  `vsbl://`, e lê o `session.json` do `userData` antigo para o usuário não perder o token.
- **Sincronia `rtc.ts` ↔ `vsbl-rtc`:** o comportamento do `PeerHub` fica definido pelos
  testes; qualquer mudança em `web/src/rtc.ts` precisa de teste espelho no Rust.
- **Assinatura do instalador e logs:** manter o fluxo atual de assinatura; logs em arquivo
  local rotativo, sem crash reporting externo na v1.

## Perguntas abertas

- Os números exatos de "melhor que o Electron" (latência p50/p95/p99, CPU, tamanho). Saem
  da Fase 0, não do usuário agora.

(O viewing no desktop deixou de ser pergunta: é obrigatório, pois só há release com o app
completo.)

## O que fica para o builder

Nome/estrutura exata do workspace, escolha do encoder de hardware por GPU (e fallback
software), formato do updater, layout visual das telas (seguir `web/src/brand/tokens.css`
e o ícone mestre), e detalhes de ABI do cdylib.
