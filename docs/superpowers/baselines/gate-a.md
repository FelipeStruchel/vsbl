# Gate A: motor nativo (vsbl-headless) vs. baseline Electron 0.1.4

Medido em 2026-11-21/22, mesma maquina, mesmo viewer (`web/` real em Chrome) e mesmo metodo do baseline
(`tools/baseline/viewer-e2e.mjs`, janela `vsbl-bench-host` capturada em 1920x1080, 45 s por rodada, latencia
vidro-a-vidro por faixa de timestamp, CPU/working set por `resources.ps1` somando os processos). Host =
`vsbl-headless.exe` (Session + PeerHub + libwebrtc + captura/encoder NVIDIA H.264 por hardware + loopback de audio),
sinalizacao real local (`signaling/` + Postgres), P2P por candidato host (RTT ~1 ms). Dados brutos:
`docs/superpowers/baselines/gate-a/` (`gatea-<fps>-r<n>.json` / `.res.json` / `.host.log`).
Reproduzir: `desktop-rs/scripts/win-build-lw.sh build --release -p vsbl-core --features libwebrtc --bins` e
`tools/baseline/gate-a.sh 3 45`.

**Sem rodadas com perda** (precisam do Clumsy elevado do usuario; nao foram tentadas): ver "Pendente".

## Resultado por criterio

| Criterio | Meta | Medido | Veredito |
|---|---|---|---|
| Latencia p50/p95/p99, 1080p30 limpa | melhor que Electron 133/139/140 ms | 30/37/37, 30/37/37, 36/43/43 (3 rodadas) | **PASS** (com ressalva abaixo) |
| Latencia p50/p95/p99, 1080p60 limpa | melhor que Electron 73-78 / 84-90 / 85-91 ms | 30/37/37, 36/43/43, 30/37/37 | **PASS** (com ressalva abaixo) |
| Latencia com 2% perda + 40 ms | melhor que Electron | nao medido | **PENDENTE** |
| CPU do host | nao maior que Electron (54% / 70% de 1 nucleo) | 1080p30: 0.7-0.8% da maquina = 11-13% de 1 nucleo; 1080p60: 1.1-1.2% = 18-19% de 1 nucleo | **PASS** (~4x menos) |
| Working set | nao maior que Electron (~597 / ~594 MB) | 88-92 MB (30 fps), 91-93 MB (60 fps) | **PASS** (~6x menos) |
| Tamanho | <= 40 MB | `vsbl-headless.exe` = 23.2 MB (23 160 320 B), sem DLLs (libwebrtc estatico, CRT estatica); xz -9 = 7.2 MB. Electron: instalador 72.5 MB | **PASS para o headless**; footprint final nao medido (estimativa abaixo) |

Detalhe por rodada (p50/p95/p99 ms; fps apresentado no viewer; frames dropados pelo browser = 0 em todas):

| Rodada | Latencia | fps viewer | CPU % maquina (16 CPUs) | WS MB |
|---|---|---|---|---|
| 1080p30 r1 | 30/37/37 | 30.0 | 0.7 | 88 |
| 1080p30 r2 | 30/37/37 | 30.0 | 0.8 | 92 |
| 1080p30 r3 | 36/43/43 | 30.0 | 0.8 | 92 |
| 1080p60 r1 | 30/37/37 | 59.9 | 1.2 | 93 |
| 1080p60 r2 | 36/43/43 | 59.7 | 1.1 | 91 |
| 1080p60 r3 | 30/37/37 | 59.8 | 1.2 | 92 |

Os valores caem em degraus de ~6.1 ms (refresh de 164 Hz do monitor que pinta a faixa), por isso 30/36 e 37/43.
Baseline Electron: 1080p30 uma unica rodada (marcada como nao confiavel: primeira apos instalar); 1080p60 3 rodadas, apresentando
~54 fps (vs 59.8 aqui).

### Ressalvas honestas sobre a latencia
- A grande parte do ganho vem do **playout-delay RTP 0/0 enviado pelo host** (patch no webrtc-sys vendorizado, Task 9c): o
  jitter buffer do Chrome do viewer cai de ~64 ms para ~0. O Electron 0.1.4 nao envia essa extensao. E uma melhoria real e
  pertence ao motor novo, mas a comparacao nao e "mesmo mecanismo mais rapido": e "mecanismo + ajuste de playout".
  Essa mesma extensao e o que torna **a rodada com perda** a comparacao que realmente importa (sem buffer de reordenacao/NACK);
  no spike (9d) o p99 nao explodiu sob perda, mas fps apresentado cai (46-49 vs 54-56 a 60 fps).
- Rede limpa e loopback (RTT 1 ms), conteudo = pagina de teste quase estatica com um bloco em movimento; nao e jogo/video.
- O bitrate e derivado do preset como no app (1080p30 7.5 Mbps, 60 fps ~15 Mbps; GCC reduz/sobe: 1.5-9 Mbps vistos),
  nao 8/12 Mbps fixos como no spike.
- n=3 por cenario, uma maquina.

### Tamanho: estimativa do footprint final (nao medida)
`vsbl-headless.exe` = captura + encoder + libwebrtc + sinalizacao + Session, sem UI e sem *viewing*. A Spec B soma: UI Slint
(estimativa +3-8 MB conforme renderer), decodificador H.264 para viewing (FFmpeg: so o decoder LGPL custa ~ +5-15 MB; Media
Foundation/D3D11VA nao custa nada) e recursos/icones. Estimativa: 30-45 MB descomprimido, instalador NSIS/LZMA ~12-20 MB
(xz do headless e 31% do original). Meta de 40 MB tende a ser cumprida com folga **como instalador**, mas nao esta provada
ate a Spec B existir; se "tamanho" significar pasta instalada descomprimida, e apertado se o FFmpeg entrar.

## E2E do headless (tools/baseline/e2e-headless.mjs, 2 viewers reais, Task 15 passo 2)
Run completo em `docs/superpowers/baselines/gate-a/e2e-run5.json`.

| Verificacao | Resultado |
|---|---|
| 2 viewers recebem video H.264 | PASS (240 frames em 8 s cada, 1920x1080) |
| 2 viewers recebem audio | PASS: bytes do inbound-rtp de audio crescem (~4 kB/s) **e** conteudo real: a pagina host toca um tom de 440 Hz quieto, o viewer mede RMS de 0.0055-0.0057 na faixa recebida (WebAudio; o app toca mudo, por isso `totalAudioEnergy` fica 0 e nao serve) |
| `switch_source` mantem os 2 viewers | PASS: janela 1080p -> janela 720p -> volta; 1 `RTCPeerConnection` por viewer o tempo todo; a resolucao muda no viewer (1920x1080 -> 1280x720 -> 1920x1080); **gap de video 0.5-0.95 s** por troca (o encoder antigo para antes do novo comecar) |
| matar o socket de sinalizacao 5 s | **FAIL no criterio "nao corta a midia"**, recuperacao PASS: ver abaixo |

### Queda da sinalizacao (preocupacao 1 da Task 14, medida)
Proxy TCP entre o headless e o servidor real derruba todas as conexoes e recusa novas por 5 s. Resultado:
- O servidor emite `peer-left` do host no instante da queda e o viewer web **fecha seu RTCPeerConnection na hora** (o video
  para ~10-30 ms depois da queda, nos dois viewers). Nao ha como a midia sobreviver a uma queda de sinalizacao com o `web/` e o `signaling/`
  atuais: o corte minimo e o tamanho da queda.
- Antes da mitigacao: corte de 8.9-11.5 s (reconexao com backoff 0.5/1/2/4/8 s; o host mantinha a conexao antiga ate o ICE morrer e
  so entao reoferecia com retry de 1 s).
- Mitigacoes feitas dentro do vsbl-core (sem tocar web/ nem signaling/): (a) apos reconectar com **novo peer id** o `Session` reseta e
  reoferece a todos os viewers imediatamente (em vez de esperar falha de ICE); (b) backoff de reconexao 0.25/0.5/1 s (teto 1 s);
  (c) o `PeerHub` descarta eventos de uma conexao fechada (corrida `Closed` do pc antigo derrubava o novo: corte de 10-11 s numa
  rodada intermediaria).
- Depois: **video retoma ~6.0 s apos o inicio da queda de 5 s** (5945/5937 ms de gap; ~1 s apos o socket voltar: ate ~1 s de espera do
  backoff + ~0.1-0.2 s de oferta/ICE). Audio volta junto. Nenhum viewer precisou recarregar.
- Para realmente nao cortar a midia seria preciso mudar o `web/` (nao fechar em `peer-left` por uma janela de graca) ou o `signaling/` (manter
  o peer id/atrasar o `peer-left` na desconexao do socket). Nao e possivel so no host.
- Mudanca de comportamento vs Task 14: os testes `socket_drop_*` do Session foram atualizados (ids novos => reset + re-offer imediato; id
  inalterado => conexoes vivas mantidas).

### Primeiro frame (preocupacao da Task 13: 2.6 s)
O 2.4-2.5 s do harness (`timeToFirstFrameMs` nos JSONs) inclui carga da pagina do viewer (1.2-2.1 s) e um `sleep(1 s)` do proprio harness
antes do clique. Do clique em "Entrar na sala" ate o primeiro frame decodificado: 0.10-0.20 s (viewer B, sala ja ao vivo) a ~1.1 s (viewer A em
algumas rodadas). Nao e um problema do host.

## Pendente / abertos
1. **Rodadas com perda (2% + 40 ms/direcao), 1080p30 e 1080p60, host headless vs Electron** — exigem Clumsy como Administrador
   (`tools/baseline/impair.ps1`); o criterio de latencia "melhor que Electron sob perda" **nao esta verificado**. O spike (9d) nao
   mostrou vencedor claro entre motores com n=3.
2. **Teste de limite de banda / congestionamento** (queda de capacidade, GCC + `BitrateSmoother` com conteudo real de alto bitrate) — nao feito;
   as constantes do smoother (EMA 0.2, >15% e >=1 s) seguem so validadas em entrada sintetica e na subida do GCC.
3. **Audio com conteudo**: verificado com tom de teste do Chrome/Edge (RMS 0.0055). Continua sem teste com audio real (jogo/musica) e
   sem teste do modo exclude com o **Discord** aberto tocando (teste manual do usuario: o audio do proprio Discord deve sumir do stream, o de outros apps nao).
4. **Toolchain**: Windows tem so VS2019 Build Tools (MSVC 14.29); webrtc-sys exige ~20 stubs de STL e patches (policy_checks, NTDDI) e
   build a frio de ~8 min. Recomendado VS2022 antes do empacotamento da Spec B para remover os stubs.
5. **Licenciamento**: H.264 (encoder de hardware via MFT, decodificacao no viewer por FFmpeg/OpenH264/MF) e libwebrtc/FFmpeg (LGPL vs GPL, patentes
   H.264/AAC) nao revisados; revisar antes de distribuir.
6. Limites conhecidos do headless: troca de fonte tem gap de 0.5-0.95 s; mudanca de resolucao so informada ao engine pela CLI (`set_resolution`) — o encoder segue o tamanho
   do frame capturado e o viewer se adapta, mas a engine usa o metadado de tamanho so informativamente; `PeerStoppedSharing` nao fecha conexao; AMF/QSV nao testados; Session
   so exercitada com a engine real neste teste (2 viewers, 1 maquina).
7. A comparacao de CPU/WS contra o Electron usa o baseline original (1080p30 com uma rodada so); repetir 1080p30 do Electron fortalece o veredito.
