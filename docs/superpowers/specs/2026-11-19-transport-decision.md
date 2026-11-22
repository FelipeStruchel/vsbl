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

## 2. libwebrtc (caminho 1) — Task 9b

Somente valores MEDIDOS. Spike `desktop-rs/spikes/rtc-libwebrtc/` (CLI identica ao `rtc-webrtcrs`:
`--signal --room --fps --width --height --bitrate --window --trace --recv --keyframe-test`, mesmos
`READY`/CSV/`TR*`). Dados brutos: `docs/superpowers/baselines/spike-libwebrtc-9b/` (rodadas `lw-{30,60}-rN.json`,
`summary.txt`, memoria por `tasklist`, keyframe, recv). Medido com o MESMO harness/calibracao de 9c
(`tools/baseline/viewer-e2e.mjs --trace`, script `tools/baseline/matrix-libwebrtc.sh`, 3 x 45 s por fps, janela
`vsbl-bench-host`, web real + Chrome headless, signaling local).

### Montagem
- **Nao foi preciso escrever shim C++ para injetar o bitstream.** O crate `libwebrtc 0.4.2` da LiveKit (sobre
  `webrtc-sys 0.3.55`, binarios pre-compilados `webrtc-a545de4`, 114 MB zip / 89 MB `webrtc.lib` / 420 MB de headers)
  ja expoe o *pass-through* de video pre-codificado: `NativeVideoSource::new_encoded` +
  `capture_encoded_frame(&EncodedVideoFrame{codec:H264, payload: Annex B, frame_type, resolution})` +
  `RtpSender::set_video_encoder_backend(VideoEncoderBackend::PreEncoded)`. O "encoder" interno
  (`LiveKit pre-encoded passthrough`, C++ dentro do `webrtc-sys`) so empacota o que recebe.
  O H.264 vem do NVENC do `vsbl-capture` (`select_encoder`, Hardware: NVIDIA H.264 Encoder MFT), igual ao 9a/9c.
- Controle: PLI/FIR do navegador -> `take_keyframe_request()` -> `enc.request_keyframe()`; alvo do GCC do proprio
  libwebrtc -> `take_rate_control_request()` -> `enc.set_bitrate()` (mudanca > 5 %). Banda inicial/limites
  via `PeerConnection::set_bitrate(BitrateSettings)` e `RtpEncodingParameters.max_bitrate`; degradacao
  `MaintainFramerateAndResolution` (o pass-through nao escala).
- **Audio nao e pre-codificado**: a API Rust so aceita PCM (`NativeAudioSource::capture_frame`, i16 48 kHz
  estereo em blocos de 10 ms); o libwebrtc codifica o Opus por dentro (`opus/48000/2` negociado). O Opus do
  `vsbl-capture` (libopus 128 kbps) fica sem uso neste caminho; o loopback WASAPI (exclude-self) e reaproveitado.
- SDP: oferta so H.264 (`set_codec_preferences`), o Chrome respondeu `H264 pt=103 packetization-mode=1
  profile-level-id=42001f` + `opus` (o fluxo real e High do NVENC; o Chrome decodifica sem reclamar, como no 9a).
- **playout-delay 0/0 (requisito de comparacao justa): exige 1 linha de C++** (patch do `webrtc-sys` vendorizado em
  `desktop-rs/spikes/rtc-libwebrtc/vendor/webrtc-sys`). O que foi tentado: (1) `PeerConnectionFactory::with_zero_playout_delay()`
  — **nao funciona para envio**: so ativa o field trial `WebRTC-ForcePlayoutDelay`, que e do *receptor*
  (jitter buffer 43-51 ms, p50 97-109 ms, igual ao controle); (2) `EncodedImage::SetPlayoutDelay(Minimal())` no
  pass-through — sem efeito observado; (3) **funcionou**: fazer a vista de field trials responder tambem
  `WebRTC-ForceSendPlayoutDelay=min_ms:0,max_ms:0` (lido pelo `RTPSenderVideo`), que estampa a extensao
  `http://www.webrtc.org/experiments/rtp-hdrext/playout-delay` (negociada por padrao na oferta) em todo frame.
  Resultado: `jitterBufferDelay` do Chrome 43 -> 0.13 ms. Flag `--no-playout-ext` desliga (controle).
- Sinalizacao/viewer: mesmos de 9a/9c (Postgres 16 apt porta 55433, `signaling/` via tsx, `web/` via Vite).

### Build no Windows (so VS2019 Build Tools 14.29, SDK 19041) — dificuldades, nesta ordem
O build existe em `desktop-rs/scripts/win-build-lw.sh` (copia `desktop-rs/` para `C:\Users\<usuario>\vsbl-build\...` e roda cargo com
`CARGO_TARGET_DIR=C:\t\lw`, `LK_CUSTOM_WEBRTC=C:\lkw`, `RUSTFLAGS=-C target-feature=+crt-static`, `CXXFLAGS=-UNTDDI_VERSION -DNTDDI_VERSION=0x0A000007`).
1. **abseil dos headers pre-compilados exige VS2022** (`policy_checks.h`: `#error ... Visual Studio 2022`).
   Contorno: editar 1 linha do header baixado (`_MSC_VER < 1930` -> `< 1900`). O cl 19.29 compila o resto
   (`/std:c++20`) sem outras mudancas.
2. **Caminhos > 260 caracteres**: o diretorio de OUT do cargo + o pre-compilado (`...\scratch\<hash>\out\livekit_webrtc\livekit\win-x64-release-webrtc-a545de4\win-x64-release\include\third_party\abseil-cpp\absl\strings\internal\str_format\...`)
   estoura MAX_PATH (erro enganoso `cannot open include file`). Contorno: copiar o pre-compilado para `C:\lkw`
   (`LK_CUSTOM_WEBRTC`) e `CARGO_TARGET_DIR` curto (`C:\t\lw`). `cp` pelo drvfs leva dezenas de minutos para 420 MB de headers; `robocopy` leva segundos.
3. **`NTDDI_WIN11_GE`** (usado nos `-D` do `webrtc.ninja`) nao existe no SDK 19041 -> `FILE_INFO_BY_HANDLE_CLASS` quebra. Contorno: `CXXFLAGS` sobrescrevendo `NTDDI_VERSION`.
4. **CRT**: `webrtc.lib` e `/MT`; o Rust usa `/MD` por padrao (LNK2038) -> `-C target-feature=+crt-static` (a mudanca recompila toda a arvore).
5. **`__std_find_trivial_1`, `__std_search_1`, `__std_min_element_4`, `__std_remove_8`, `__std_bitset_to_string_1` ... nao resolvidos**: o `webrtc.lib` foi compilado contra o STL do VS2022 17.14 com
   algoritmos vetorizados cujas implementacoes estao no `libcpmt.lib` novo; o do 14.29 nao tem. Contorno: `shim/std_find_trivial.c`
   (+ `build.rs`) com ~20 substitutos escalares (assinaturas copiadas do `microsoft/STL` tag `vs-2022-17.14`; so os
   simbolos reportados como faltando). **Risco real**: sao reimplementacoes minhas de funcoes de runtime em codigo que o
   libwebrtc executa (std::remove/search/min_element em listas de threads, parsing SDP etc.); funcionou em todas as
   corridas (SDP, sinalizacao, 6 x 45 s, recv), mas nao ha testes de cada uma. Uma toolchain VS2022 (>= 17.14) elimina os itens 1, 3 e 5.
   Tentativa de obter `libcpmt.lib` novo via `xwin` (baixar CRT/SDK da Microsoft) **nao foi executada** — o ambiente negou o download de
   binarios MSVC; nao contornado.
6. Build total (cache frio, tudo do zero): ~8 min de relogio (deps Rust + ~80 .cpp do `webrtc-sys` + link); rebuild incremental de Rust ~20 s; mexer no C++ vendorizado recompila o `webrtc-sys` (~1 min).

### Resultados (3 x 45 s por fps, 1080p, mesma tela de teste/harness do 9c, playout-delay 0/0 ligado)

| Metrica | 1080p30 | 1080p60 |
|---|---|---|
| Frames chegam / H.264 negociado | sim / sim (H264 pt=103, opus) | sim / sim |
| Latencia vidro-a-vidro p50 / p95 / p99, rodada 1 ; 2 ; 3 | 48/55/61 ; 48/55/61 ; 48/55/61 ms | 48/55/61 ; 54/61/67 ; 48/55/55 ms |
| Latencia maxima | 67 ; 66 ; 61 ms | 61 ; 73 ; 61 ms |
| Amostras (por rodada) | 1350 | ~2697 |
| fps apresentado / frames perdidos pelo navegador / pacotes perdidos / NACK / PLI(Chrome) | 30.0 / 0 / 0 / 0 / 0 | 59.9-60 / 0 / 0 / 0 / 0 |
| Jitter buffer do Chrome (medio) | 0.1 ms | 0.1 ms |
| Decode no viewer (medio) | 0.32-0.36 ms/frame | 0.29-0.30 ms/frame |
| Spike: captura->`capture_encoded_frame` p50 / p95 | 5.1-5.7 / 13.6-14.2 ms | 5.8-5.9 / 13.8-14.0 ms |
| Spike: CPU do processo (% de 1 nucleo, `GetProcessTimes`) | 11.9 ; 11.6 ; 14.1 | 20.4 ; 18.1 ; 18.8 |
| Spike: memoria (working set, `tasklist`) | ~97 MB | ~97-98 MB |
| Bitrate de saida medio | 219-224 kbps | 429-436 kbps |
| Alvo do GCC (libwebrtc) / mudancas de `set_bitrate` | 18.9 Mbps / 9-11 | 18.9 Mbps / 8-11 |
| Erros de escrita | 0 | 0 |

Orcamento por estagio (media das 3 rodadas, mesmos estagios de 9c, ms):

| Estagio | 1080p30 | 1080p60 |
|---|---|---|
| paint -> WGC (pagina host; fase do vsync, muda a cada abertura do Edge) | 37.5 | 37.7 / 43.5 / 36.8 |
| WGC -> inicio do encode (pacer 1/fps) | 4.1 | 2.6 |
| encode (NVENC) | 2.1 | 2.0 |
| `capture_encoded_frame` (empacotamento + fila do libwebrtc) | 0.01 | 0.01 |
| fim do envio -> `receiveTime` (rede loopback + Chrome) | 0.3 | 1.7 |
| `receiveTime` -> `presentationTime` (jitter buffer + decode) | 0.5 | 0.5 |
| `presentationTime` -> callback | 2.7 | 2.7 |
| **Total medio** | ~47.6 | ~47.6 / 53.4 / 47.5 |

Leitura: o transporte (tudo depois do WGC) soma ~10-11 ms, o mesmo do webrtc-rs com playout-delay (9c: ~9-10 ms). A
diferenca de p50 absoluto (libwebrtc 48 vs webrtc-rs 36 em 9c) vem da fase do vsync da pagina de teste
(`paint -> WGC` 37.5 ms aqui contra 24.6 no lote 9c), nao do transporte — nao foi feita nova rodada alinhando a fase (variacao conhecida de ~20 ms entre aberturas do Edge).
Nao ha, portanto, vantagem de latencia de um caminho sobre o outro nesta rede limpa quando ambos enviam playout-delay 0/0.

### Verificacoes funcionais
- **PLI -> keyframe**: o caminho `take_keyframe_request` -> `request_keyframe` foi exercitado (1 pedido por conexao,
  o IDR resultante foi decodificado pelo Chrome, 1 keyframe decodificado, 0 erros, primeiro frame em 2.3 s incluindo ICE/pagina).
  Diferente do webrtc-rs, **nao consegui provocar um PLI do navegador de forma isolada**: o pass-through do libwebrtc
  descarta deltas ate o primeiro keyframe e ele mesmo pede esse keyframe ao conectar, entao o `--keyframe-test` mostra
  `pli(Chrome)=0` e `kf_requests=1` (pedido do proprio libwebrtc). O mesmo flag atende PLI/FIR (RTPSender -> VideoStreamEncoder -> pass-through), mas
  isso nao foi observado com perda real (sem admin/impair). Pendente: teste com perda.
- **Bitrate**: o libwebrtc subiu o alvo de 1.5 Mbps (start) -> 18.9 Mbps em ~5 s, chamando `set_bitrate` 8-11 vezes por corrida, sem perda;
  conteudo quase estatico (219-436 kbps reais), entao comportamento sob congestionamento NAO foi exercitado.
- **Recepcao (Spec B)**: navegador (web real, canvas 1280x720 animado) como sharer, o spike entra como viewer e **o libwebrtc decodifica
  sozinho**: 355 frames 1280x720 em 12 s (29.6 fps), 2573 pacotes, 1 keyframe, 0 erros; `NativeVideoStream` entrega frames I420
  (convertidos/tocados no spike). Decoder reportado: **`FFmpeg`** (software, dentro do `webrtc.lib` prebuilt), 0.73-0.83 ms/frame, CPU do processo 1.6-12 % de 1 nucleo (media ~5 %) a 720p30.
  Nao e decode por hardware; para 1080p60 de verdade ainda seria software (ou trocar para um decoder D3D11VA customizado, o que exigiria C++ proprio).

### Tamanhos, licencas e notas
- **`rtc-libwebrtc-spike.exe` release: 25.1 MB** (um unico arquivo, CRT estatico, sem DLL); webrtc-rs spike: 11.3 MB.
  Download do pre-compilado: 114 MB (zip), `webrtc.lib` 89 MB, headers 420 MB descompactados.
- Licencas: webrtc (BSD-3-Clause + patents), `webrtc-sys`/`libwebrtc`/`livekit` Apache-2.0; o `webrtc.lib` da LiveKit e compilado com
  `ffmpeg_branding="Chrome"` + `rtc_use_h264=true` (H.264 via OpenH264 + FFmpeg): **royalties/patentes de H.264 e o LGPL/GPL do FFmpeg precisam de revisao** antes de distribuir
  (o `webrtc-rs` nao embute codec; nosso H.264 sai do MFT do SO, mas o decode do viewer em Rust ainda precisaria de OpenH264/MF/D3D11VA).
- Manutencao: depender de (a) binarios pre-compilados de terceiros (tag `webrtc-a545de4`), (b) API de pass-through
  recem-criada (0.4.0 de 2026-11-04) e (c) 1 patch C++ vendorizado do `webrtc-sys` + 20 stubs de STL. O Electron atual usa o Chromium (mesmo libwebrtc), sem esses custos, mas sem a opcao de playout-delay no envio.
- Nao testado (igual ao webrtc-rs): perda/atraso de rede, varios viewers, `--keep-turn`/TURN, AMF/QSV.

## Sob perda (2% + 40 ms) — Task 9d

### Montagem
- Clumsy (WinDivert, elevado pelo usuario) com filtro `udp and loopback and outbound`: `--drop 2%` + `--lag 40 ms`, so no sentido outbound (cada pacote loopback e visto uma vez, entao cada direcao e afetada uma vez: ~80 ms de RTT, ~2% de perda por direcao). Script: `tools/baseline/impair-window.ps1`.
- Mesmo harness do 9c/9b (`viewer-e2e.mjs`, host = pagina de teste em Edge + WGC, viewer = Chrome headless, signaling real em WSL). 3 x 45 s por modo, intercalados (rs, lw, rs, lw, ... + rs sem ext a 60) dentro da mesma janela de impairment, rodadas 1..3 sequenciais, ~18 min no total. Nenhuma rodada falhou/foi repetida.
- Modos: webrtc-rs com playout-delay 0/0 (build final do 9c), libwebrtc (9b, playout-delay 0/0), webrtc-rs **sem** a extensao (`--spike-args --no-playout-ext`, so 1080p60).
- JSONs brutos + `summary.txt`: `docs/superpowers/baselines/loss-9d/` (inclui as duas corridas de verificacao `chk-*`, 20 s). Sumario: `tools/baseline/summarize-9d.mjs`.

### Verificacao de que o impairment pegou o trafego do harness
Corrida curta de 20 s a 1080p60 de cada spike, antes da matriz: webrtc-rs p50 36 -> 79 ms, 31 NACKs, 1 PLI, `rrLostMaxOf256`=3; libwebrtc p50 48 -> 96 ms, 32 NACKs, `rrLostMaxOf256`=171. Sem impairment os dois tinham 0 NACK/0 PLI (9b/9c). Nao ha `candidate-pair` RTT no stats do harness (campo `pair` vazio), entao a evidencia do atraso e o deslocamento do p50 (+43..+60 ms) e do `ttff`.

### webrtc-rs (playout-delay 0/0) — 3 corridas por linha, em ordem
| fps | p50/p95/p99 (ms) por corrida | max (ms) | fps apresentado | frames descartados (decoder / browser) | NACK | PLI (viewer) | keyframes decodificados | jitter-buffer (ms) | CPU (% de 1 nucleo) | kbps |
|---|---|---|---|---|---|---|---|---|---|---|
| 30 | 91/109/121 ; 91/109/121 ; 96/109/152 | 248, 230, 236 | 27.3 / 27.5 / 26.9 | 0 / 87 ; 0 / 80 ; 0 / 95 | 38, 34, 43 | 0, 0, 0 | 2, 2, 2 | 5.3, 5.3, 6.3 | 9.9, 9.5, 10.2 | 222, 220, 214 |
| 60 | 102/109/175 ; 91/103/163 ; 91/103/139 | 223, 291, 248 | 48.0 / 46.3 / 48.8 | 17 / 321 ; 34 / 375 ; 59 / 283 | 72, 87, 73 | 1, 2, 4 | 2, 3, 3 | 8.3, 11.1, 8.9 | 16.7, 18.9, 15.8 | 424, 418, 431 |

Sem perda (9c): 30/37/37 a 60 fps e 30/37/37..36/43/43 a 30 fps.

### webrtc-rs SEM playout-delay (controle de perda, 1080p60)
| fps | p50/p95/p99 (ms) | max (ms) | fps apresentado | frames descartados (decoder / browser) | NACK | PLI | keyframes | jitter-buffer (ms) | CPU | kbps |
|---|---|---|---|---|---|---|---|---|---|---|
| 60 | 158/175/181 ; 157/170/182 ; 152/170/176 | 546, 273, 218 | 53.9 / 53.9 / 55.9 | 33 / 171 ; 2 / 250 ; 1 / 161 | 67, 91, 62 | 2, 0, 0 | 3, 2, 2 | 44.3, 43.8, 50.2 | 17.5, 18.8, 19.3 | 430, 432, 426 |

Sem perda (9c, mesmo build, controle): 85-91/97-103/103-109 ms.

### libwebrtc (playout-delay 0/0)
| fps | p50/p95/p99 (ms) por corrida | max (ms) | fps apresentado | frames descartados (decoder / browser) | NACK | PLI (viewer / spike) | keyframes decodificados | jitter-buffer (ms) | CPU | kbps |
|---|---|---|---|---|---|---|---|---|---|---|
| 30 | 90/97/109 ; 96/115/121 ; 97/109/121 | 249, 327, 212 | 27.0 / 26.8 / 26.6 | 0 / 91 ; 0 / 91 ; 0 / 98 | 39, 47, 45 | 0/2, 0/4, 0/1 | 1, 1, 1 | 5.9, 7.0, 6.0 | 12.9, 12.2, 11.5 | 209, 238, 207 |
| 60 | 91/103/128 ; 96/103/176 ; 91/104/176 | 243, 309, 630 | 47.8 / 45.6 / 38.2 | 58 / 293 ; 3 / 419 ; 42 / 274 | 72, 97, 558 | 4/8, 1/8, 10/12 | 4, 1, 9 | 9.6, 12.6, 12.1 | 21.6, 18.3, 18.5 | 430, 420, 431 |

Sem perda (9b): ~48/55/61 ms.  A corrida 60-r3 teve rajada de perda real: 556 pacotes perdidos no viewer, 9 keyframes, `rrLostMaxOf256`=703 (>100% por ser soma de relatorios; rajada longa), 38 fps apresentados, max 630 ms.

### Bitrate / controle de congestionamento
- O conteudo de teste e quase estatico (~210-230 kbps a 30 fps, ~420-430 kbps a 60 fps), entao o bitrate real nao mudou com a perda nas duas engines; 2% de perda e 80 ms de RTT tambem nao derrubaram a estimativa do GCC abaixo de 13 Mbps.
- libwebrtc: GCC reagiu (23-39 `bitrateChanges` por corrida, estimativa final 13.7-18.9 Mbps, `set_bitrate` do encoder acompanhou a estimativa); webrtc-rs: o laco RTCP simples tambem muda o alvo (6-21 mudancas) mas so sobe/desce na faixa 16-20 Mbps (teto do spike = 20 Mbps; chegou nele nas corridas sem ext e com ext a 60 fps) — com perda de 2% nao ha evidencia de que ele reduza, e perdas de rajada (`rrLostMaxOf256` 18/256 = 7%) nao o fizeram cair. Reacao real a congestionamento nao foi exercitada (precisaria de limite de banda, nao so perda).
- Contagens de **freeze** (`freezeCount`/`totalFreezesDuration`) nao estao no `statsDelta` do harness e nao foram coletadas; as proxies sao fps apresentado, frames descartados e o max da latencia (ver tabelas).

### Leitura (honesta, n=3 por modo, spread entre corridas grande)
- **O playout 0/0 nao explode o p99 sob perda.** A 60 fps, p50 com ext ~91-102 ms contra ~152-158 ms sem ext (-60 ms), p95 103-109 contra 170-175, p99 139-175 contra 176-182: mais baixo ou igual, nunca pior; os piores max (630/546 ms) apareceram em 1 corrida cada (lw 60 e rs sem ext). O ganho do 0/0 que era ~55 ms sem perda continua ~55-60 ms em p50 com perda (a perda soma ~55-65 ms ao p50 em ambos: +40 ms de lag + retransmissoes por NACK a ~80 ms de RTT).
- **Mas ele cobra em fluidez a 60 fps**: com ext, fps apresentado 46-49, decoder descartou 17-59 frames e houve 1-4 PLIs por corrida; sem ext 54-56 fps, 1-33 descartados, 0-2 PLI. Sem o jitter-buffer (jitter-buffer ~8-11 ms contra ~44-50 ms) os pacotes retransmitidos chegam tarde demais e o frame e descartado/pede keyframe em vez de esperar. Trade: menos latencia, mais frames perdidos (visualmente: stutter/macroblocos ate o proximo keyframe). A 30 fps (so ext) o fps apresentado e ~27 (cerca de 10% abaixo do nominal, com 2% de perda de pacote por direcao: um frame 1080p ocupa varios pacotes). Nao testamos 30 fps sem ext, entao nao da pra dizer se isso e pior que sem 0/0.
- **Motores: sem diferenca clara.** p50 e p95 praticamente iguais (rs 91-102 / lw 90-97 a 30 e 60 fps), p99 rs 121-175 vs lw 109-176; lw teve a pior corrida (60-r3) mas rs 60-r1/r2 tambem passaram de 160 ms de p99. Com n=3 e perda aleatoria nao ha base para dizer que um degrada menos. O offset de ~12 ms de lw sem perda (fase do vsync) e menor que o ruido sob perda. libwebrtc usa mais CPU (11.5-13 % a 30, 18-22 % a 60 contra 9.5-10 % e 16-19 %).
- **Nao observamos freeze longo** (max de latencia < 330 ms em 14 de 15 corridas; 1 corrida lw 630 ms; 1 rs sem ext 546 ms), mas isso nao e medicao de freeze real (ver acima).
- Limites: perda uniforme aleatoria e atraso fixo em loopback; sem jitter, sem reordenacao, sem rajadas controladas, sem limite de banda, sem TURN/Internet real; harness mede ate o callback rVFC no Chrome headless (sem scan-out). Resultado serve para comparar as duas engines e o 0/0 entre si, nao como numero absoluto de campo. Sem decisao aqui (Task 10).

## Decisão (Gate 2, Task 10) — 2026-11-21

**Escolhido pelo usuário: libwebrtc** (crate `libwebrtc` da LiveKit, passthrough de H.264 pré-codificado do NVENC).
Motivo: latência equivalente ao webrtc-rs sob perda (n=3, ruído), GCC pronto e testado em campo, receive path funcionando; custo aceito: ~25 MB, build mais frágil.
Condições registradas: (1) toolchain de release com VS2022 >= 17.14 (remove o patch de abseil, o NTDDI_WIN11_GE e os stubs `__std_*`); (2) fixar versão+hash do prebuilt; (3) patch C++ do playout-delay de envio versionado no repo; (4) revisão de licença H.264/FFmpeg antes de distribuir; (5) teste com limite de banda e PLI do navegador ainda pendentes (Gate A).
webrtc-rs permanece como fallback documentado.
