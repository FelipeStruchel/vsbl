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
