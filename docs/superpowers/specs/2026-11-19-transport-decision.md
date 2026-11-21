# Decisao de transporte (Spike Task 9)

Somente valores MEDIDOS. Secao 1 = webrtc-rs (caminho 2). A secao do libwebrtc (caminho 1) e o
veredito comparativo entram depois. Dados brutos: `docs/superpowers/baselines/spike-webrtcrs/`.
Harness: `tools/baseline/viewer-e2e.mjs` (+ `run-win.sh`).

## 1. webrtc-rs 0.21.1 (caminho 2)

### Montagem
- Crate `desktop-rs/spikes/rtc-webrtcrs/` (workspace proprio, `vsbl-capture` por path). `webrtc 0.21.1`
  (API nova, Sans-I/O sobre o crate `rtc`), `rust_socketio 0.6` para a sinalizacao real,
  OpenH264 so no teste de recepcao. Binario release Windows: **11.3 MB** (`rtc-webrtcrs-spike.exe`).
- CLI: `--signal <url> --room <slug> [--fps] [--bitrate] [--window <titulo>] [--recv]`.
- Video: captura nativa + encoder NVIDIA por hardware -> `TrackLocalStaticSample` (H.264 Annex B,
  payloader do webrtc-rs). Audio: loopback WASAPI -> Opus -> `TrackLocalStaticSample`. Oferta H.264-first
  (so H.264 registrado), SDP negociou `H264 pt=102 profile-level-id=42e01f` + `opus pt=111`; o viewer
  confirma `video/H264` e `audio/opus` nas estatisticas.
- Controle de bitrate: `configure_congestion_control` (GCC + TWCC) com um estimador embrulhado que publica
  o alvo; um laco de 1 s chama `VideoEncoder::set_bitrate` quando o alvo muda >10%. RTCP PLI/FIR/RR
  chegam a aplicacao por um interceptor proprio (as RTCP so sobem se um interceptor marcar
  `DeliverToApplication`; o default nunca entrega nada).
- Sinalizacao: `signaling/` real local (Node 25 + tsx) contra **Postgres 16 do apt em porta 55433**
  (Docker nao esta disponivel no WSL; mesmo usuario/senha/banco do compose de teste, mas 16 e nao 17).
  Viewer: `web/` real via Vite dev (proxy do /socket.io), Chrome headless (canal `chrome`).
- Medicao: pagina `latency-host.html` numa janela Edge (modo app) capturada por janela e dimensionada
  para dar **exatamente 1920x1080** (o monitor e 2560x1440 e o encoder segue o tamanho do frame capturado,
  sem escala: captura de monitor daria 1440p). Viewer le a faixa de 32 bandas via
  `requestVideoFrameCallback` (calibra a linha da faixa) e calcula `Date.now() - ts` (mesma maquina,
  mesmo relogio). P2P por candidato host/UDP (loopback de rede, RTT ~0); **sem rede degradada**.

### Resultados (60 s, 1080p, tela do host quase estatica + faixa de timestamp)

| Metrica | 1080p30 | 1080p60 |
|---|---|---|
| Frames chegam / H.264 negociado | sim / sim | sim / sim |
| Latencia vidro-a-vidro p50 / p95 / p99 | 97 / 115 / 116 ms | 85 / 103 / 109 ms |
| Latencia maxima | 122 ms | 110 ms |
| Amostras | 1799 | 3584 |
| fps apresentado no viewer | 30.0 | 59.7 |
| frames perdidos / congelamentos / pacotes perdidos | 0 / 0 / 0 | 2 (browser) / 0 / 0 |
| Spike: captura->write_sample p50 / p95 / p99(max) | 5.2 / 13.8 / 15.8 ms | 5.8 / 13.7 / 24.8 ms |
| Spike: CPU do processo (% de 1 nucleo) | 8.6 | 13.6 |
| Bitrate de saida medio | 299 kbps | 482 kbps |
| Estimativa GCC final / alvo do encoder | 20000 / 19102 kbps | 20000 / 19130 kbps |
| Jitter buffer medio do viewer | 40 ms | 31 ms |
| Decode no viewer (medio) | 0.43 ms/frame | 0.48 ms/frame |
| Erros de escrita | 0 | 0 |

Observacoes honestas:
- Uma corrida curta anterior (10 s, 1080p30, mesmo setup) deu p50/p95/p99 = 67/91/103 ms: ha
  variacao corrida-a-corrida de ~30 ms no p50 que NAO foi investigada. Os numeros acima sao uma corrida de 60 s por cenario, nao uma media.
- Os valores caem em degraus de ~6.1 ms: e o refresh de 164 Hz do monitor que pinta a faixa.
- O conteudo e quase estatico, entao o bitrate real e baixo e o laco de bitrate so foi exercitado
  pela subida do GCC (8 -> 20 Mbps, cap configurado, 3-6 chamadas de `set_bitrate` por corrida, sem perda).
  Comportamento sob perda/atraso NAO foi medido.
- Frame de teste de 60 fps: a faixa tem 164 Hz de fonte, a captura entrega 60.
- **Keyframe a cada ~1 s** (76 em ~76 s nos dois fps), apesar de `gop_frames = fps*30`: o encoder
  NVIDIA MFT parece ignorar o GOP (ou e periodico por tempo). Pendencia do `vsbl-capture`, nao do transporte.
- Baseline Electron nao medido (PC do usuario), sem comparacao relativa.

### Corridas com perda/atraso de rede: NAO feitas
`impair.ps1` (clumsy/WinDivert) exige Administrador, indisponivel. Alternativa em espaco de usuario,
viavel e deixada como follow-up: um proxy UDP local (delay/perda/jitter) entre peers, forcando o
trafego por ele (o spike pode ser configurado com `--keep-turn` + servidor coturn local, ou o
viewer apontado ao proxy via candidato forcado `iceTransportPolicy: relay` com TURN do proxy).
Tambem possivel: `netem` no WSL, mas o trafego do spike/Chrome (Windows) nao passa por ele.

### PLI -> request_keyframe (verificado)
Corrida `--keyframe-test` (spike nao forca keyframe ao conectar, so manda P-frames): o Chrome
reportou `pliCount=2`, o spike recebeu `pli_total=2` (interceptor), chamou `request_keyframe` e o
primeiro frame decodificou (tempo ate o primeiro frame 2.7 s incluindo carga da pagina e ICE). Com o
comportamento normal (keyframe forcado ao conectar) `pliCount=0`.

### Recepcao H.264 do navegador (viabilidade Spec B)
Prova: o navegador (web/ real, Chrome, `getDisplayMedia` trocado por canvas animado 1280x720, sem
conteudo de tela) compartilha; o spike entra como viewer, responde a oferta e recebe `video/H264`.
Em 10 s: 2080 pacotes RTP, 294 access units, 4 keyframes, **294 frames decodificados 1280x720, 0 erros**
(~29.4 fps). **O webrtc-rs nao decodifica**: ele entrega RTP; o spike despacota (`H264Packet` ->
Annex B) e decodifica com **OpenH264** (crate `openh264`, software, CPU). Para viewing de verdade em
Spec B: decodificador por hardware (Media Foundation/D3D11VA) alimentado pelo mesmo Annex B,
+ audio Opus (libopus ja esta no projeto). Audio recebido nao foi testado (o canvas nao tem audio).

### Problemas encontrados no webrtc-rs 0.21 / ferramentas
- `rust_socketio::connect()` retorna antes do ACK do namespace; emitir logo depois perde o evento
  (resolvido esperando o `Connect`).
- RTCP de entrada so chega a aplicacao via interceptor com `DeliverToApplication` (ver acima).
- `rust_socketio` arrasta openssl no Linux (so compila no Windows aqui, schannel).
- No Chrome headless um clique real no gate da sala e engolido enquanto a sondagem `vsbl://` esta
  pendente; o harness usa `requestSubmit()`/`click()` via JS.

## Orcamento de latencia (Task 9c)

Todos os valores sao **medidos** (spike webrtc-rs, 1080p, mesmo PC, P2P local, viewer = web real em Chrome
headless; `--trace` + `tools/baseline/budget.mjs`; dados brutos em `docs/superpowers/baselines/spike-webrtcrs-9c/`).
Cada estagio e a diferenca entre dois timestamps da mesma epoca (QPC do host mapeado para `Date.now()` por um
par relogio/QPC; viewer: `performance.now()` + mediana de `Date.now()-performance.now()`); a soma fecha com o
"vidro-a-vidro" do harness porque os estagios sao encadeados. "Vidro" aqui = callback do
`requestVideoFrameCallback` no viewer (o headless nao tem scan-out real; `expectedDisplayTime-presentationTime`
vale ~6-9 ms a mais e nao entra na soma).

Como ler: a faixa de bandas carrega `Date.now()` do rAF da pagina host. Ela e decodificada do pixel no host
(leitura de 8 linhas do frame capturado, so os 32 valores de banda) e no viewer.

| Estagio | O que mede | 1080p60 controle (3x45 s) mean / p50 / p95 | 1080p60 com playout-delay (3x45 s) | 1080p30 controle | 1080p30 playout-delay |
|---|---|---|---|---|---|
| paint -> WGC | rAF da pagina host ate `SystemRelativeTime` do frame WGC (Edge + DWM + WGC) | 36.9 / 36.7 / 39.0 | 24.6 / 24.6 / 25.1 | 40.7 / 40.7 / 41.1 | 24.8 / 24.6 / 26.8 |
| WGC -> inicio do encode | espera do pacer (relogio de 1/fps) + copia | 2.6 / 2.4 / 10.6 | 2.5 / 2.4 / 10.5 | 4.1 / 3.9 / 12.4 | 3.8 / 3.9 / 12.0 |
| encode (VideoProcessor + NVENC) | `encode()` inteiro | 2.0 / 2.0 / 2.5 | 2.0 / 2.0 / 2.2 | 2.0 / 2.0 / 2.5 | 2.0 / 2.1 / 2.4 |
| fim do encode -> `write_sample` | canal + despacho | 0.0 / 0.0 / 0.0 | 0.0 / 0.0 / 0.0 | 0.0 | 0.0 |
| `write_sample` | packetizacao + entrega ao driver do webrtc-rs | 0.0 / 0.0 / 0.0 | 0.0 / 0.0 / 0.0 | 0.0 | 0.0 |
| fim do `write_sample` -> `receiveTime` do viewer | rede (loopback) + fila de envio + Chrome | 1.5 / 0.1 / 16.4 | 1.5 / 0.1 / 16.4 | 0.2 / 0.2 / 0.5 | 0.1 / 0.1 / 0.4 |
| `receiveTime` -> `presentationTime` | **jitter buffer do Chrome** + decode | **63.6 / 64.6 / 71.5** | 0.4 / 0.3 / 0.5 | **66.9 / 67.9 / 82.8** | 0.4 / 0.4 / 0.7 |
| `presentationTime` -> callback | submissao ao compositor ate o callback do rVFC | 4.6 / 5.5 / 6.1 | 2.7 / 2.7 / 5.2 | 3.9 / 3.7 / 6.0 | 2.9 / 3.0 / 5.4 |
| **Soma das medias / total medido pelo harness (mean)** | | 111.2 / 111.2 | 33.7 / 33.7 | 117.9 / 117.9 | 34.2 / 34.2 |
| Total p50 / p95 | | 113 / 125 | 36 / 43 | 119 / 141 | 36 / 43 |

Sub-itens (nao somam separadamente): `processingDuration` do rVFC (decode) = 0.4 ms; `totalDecodeTime/framesDecoded`
= 0.5 ms (controle) / 0.25 ms; `jitterBufferDelay/jitterBufferEmittedCount` = 45.2 ms (60 fps) e 54.5 ms (30 fps)
no controle contra 0.0 ms com playout-delay; `jitterBufferTargetDelay` = 53-62 ms contra 11-14 ms;
`totalProcessingDelay/framesDecoded` = 45.8 / 54.9 ms contra 0.3 / 0.4 ms. Tudo medido, nada estimado.
Nao medido: o instante real do envio do pacote UDP (o `write_sample` so entrega a fila do driver; o resto fica em
"write -> receiveTime") e o scan-out do monitor do viewer (headless).

**Onde vao os ~110 ms do controle:** ~58% e o jitter buffer do Chrome no viewer (`receive -> presentation`,
45-55 ms no buffer + restante em fila de renderizacao), ~33% e a pagina de teste host (paint -> WGC, 25-43 ms:
depende da fase do vsync de 164 Hz do monitor, constante dentro de uma rodada e **diferente a cada abertura do
Edge** — esta e a principal fonte da variacao entre rodadas observada em 9a: 24.6 / 30.7 / 36.7 / 42.6 ms; ela
tambem esta no baseline do Electron), ~2% encode, ~2% espera do pacer. Captura->encode->envio no host soma
~5 ms e nao e o gargalo; os numeros do gate 1 (6/14/14 ms) se confirmam.

### Experimentos (um por vez, 3 x 45 s por fps, todas as rodadas; controle da mesma sessao)

Maquina: Windows, monitor 164 Hz, RTX 5080 (NVENC), `vsbl.exe` (Electron) **nao** estava rodando em nenhum lote
(GPU 0-1 %, CPU 7-40 % de outros apps do usuario: Discord/Opera/Roblox, anotado no inicio de cada lote em
`queue.log`). A janela Edge 'vsbl latency host' do usuario pode ter estado aberta; o harness captura a janela
'vsbl-bench-host' (titulo proprio, perfil temporario). Variacao entre rodadas: ate 20-25 ms (controle 1080p60:
109/109/121, e 85-109 na repeticao do fim da sessao, `ctl2`).

Latencia p50/p95/p99 em ms, rodada 1 ; 2 ; 3 (jitter buffer do Chrome em ms entre parenteses):

| Condicao | 1080p60 | 1080p30 | Decisao |
|---|---|---|---|
| controle (inicio) | 109/116/121 ; 109/121/122 ; 121/139/140 (41,47,48) | 109/127/128 ; 121/145/146 ; 127/151/158 (47,54,63) | - |
| controle (fim, `ctl2`) | 103/115/121 ; 109/122/128 ; 85/97/103 | 73/91/109 ; 109/128/128 ; 91/109/110 | - |
| **a) extensao RTP playout-delay min=max=0 enviada pelo spike** | **36/43/43 x3 (0 ms)** | **36/43/43 ; 36/43/48 ; 36/43/48 (0 ms)** | **mantido** (-65..-77 ms p50, p99 43 vs 121-158) |
| a') viewer `receiver.playoutDelayHint=0` (so no experimento, injetado) | 109/122/127 ; 73/85/91 ; 97/110/116 | 103/122/128 ; 103/127/128 ; 97/115/116 | sem efeito mensuravel (dentro do ruido) |
| a'') viewer `receiver.jitterBufferTarget=0` | 115/133/134 ; 92/103/104 ; 97/115/121 | 97/115/127 ; 97/115/116 ; 97/115/116 | sem efeito mensuravel |
| b) sem IDR periodico (props do codec antes dos tipos de midia) | 109/122/127 ; 103/115/116 ; 103/121/127 | 91/121/127 ; 73/103/109 ; 91/116/122 | **mantido** (corrige defeito; latencia inalterada; bitrate 483->427 kbps a 60 fps, 290->224 kbps a 30) |
| c) pool de texturas de captura | 116/128/133 ; 91/104/115 ; 98/110/121 | 85/109/122 ; 109/127/128 ; 103/127/134 | revertido (sem efeito) |
| d1) CBR -> LowDelayVBR | 97/104/109 ; 109/122/127 ; 91/103/103 | 73/91/97 ; 116/139/140 ; 91/115/127 | revertido (sem efeito; bitrate efetivo na pagina estatica cai para ~200 kbps) |
| d2) VBV de 1 frame | 103/121/127 ; 103/116/121 ; 91/97/103 | 61/79/85 ; 84/133/134 ; 109/127/128 | revertido (sem efeito consistente) |
| d3) VBV de 2 frames | 91/103/104 ; 109/134/140 ; 91/103/104 | 109/127/128 ; 67/85/91 ; 91/109/115 | revertido (sem efeito) |
| e1) timestamps RTP de 1 periodo fixo | 104/116/121 ; 121/134/134 ; 103/115/116 | 91/103/104 ; 103/122/127 ; 97/103/109 | revertido (sem efeito) |
| e2) timestamps RTP pelo instante de emissao do pacer | 115/133/134 ; 103/115/121 ; 103/115/116 | 121/128/128 ; 97/109/115 ; 91/103/104 | revertido (sem efeito) |

Controle da build final (mesma sessao): `--no-playout-ext` 1080p60 = 85/97/103 ; 91/103/109 ; 91/103/104,
1080p30 = 79/103/103 ; 91/127/128 ; 79/97/103. **Build final (playout-delay + sem IDR periodico):**
1080p60 = 30/37/37 x3, 1080p30 = 30/37/37 ; 30/37/37 ; 36/43/43 ms.

Notas:
- (b) causa raiz: o MFT do NVENC ignora `CODECAPI_AVEncMPVGOPSize` (inclusive 0xFFFFFFFF e
  `AVEncVideoMaxKeyframeDistance`) quando definido **depois** de `SetOutputType/SetInputType` e volta ao padrao de um
  IDR a cada `fps` frames (teste: 5 IDRs em 300 frames a 60 fps; 1 com as props antes dos tipos). Teste `f_` novo.
- (d) qualidade no teste de conteudo em movimento (ruido sintetico, PSNR-Y vs. fonte): CBR 19.04 dB, LowDelayVBR 19.09,
  VBV 1 frame 18.92, VBV 2 frames 18.91 — sem colapso; VBV 1 frame reduz o IDR inicial de 524 KB para 180 KB, mas isso
  nao apareceu na latencia ponta a ponta.
- (a'/a'') as dicas do viewer (`playoutDelayHint`/`jitterBufferTarget`) nao mudam o jitter buffer medido no Chrome
  headless (45-55 ms); so o cabecalho do remetente (min=max=0) o zera. Nenhuma alteracao em `web/src` foi feita.
- **Ressalvas:** (1) o playout-delay 0/0 desliga o buffer de reordenacao/NACK do Chrome: **nao foi testado sob perda
  de pacotes** (so rede limpa); a previsibilidade (p99) pode piorar com perda — medir com `impair.ps1` antes de
  adotar como padrao. (2) O cabecalho so funciona porque o webrtc-rs permite negociar a extensao
  (`register_header_extension`) e envia-la por pacote (`sample_writer().with_extension`); o Electron/Chrome host nao
  tem essa opcao pelo `RTCRtpSender`, por isso o comparativo com o Electron (73-78 ms p50) mistura a diferenca do
  jitter buffer. (3) A latencia da pagina host (24-43 ms, variavel por abertura) esta em todas as medidas.
