# Motor nativo em Rust (Spec A) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Construir o motor do desktop nativo: DLL de captura/encode em GPU, transporte WebRTC P2P para o viewer do navegador, sinalização e núcleo sem UI, validado por gates de latência e previsibilidade contra o Electron atual.

**Architecture:** Cargo workspace `desktop-rs/` com crates `vsbl-capture` (WGC + WASAPI + encoder MF + Opus, cdylib e rlib), `vsbl-signaling` (cliente Socket.IO), `vsbl-rtc` (PeerHub atrás de um trait de engine) e `vsbl-core` (orquestração sem UI). A engine WebRTC (libwebrtc + shim C++ ou `webrtc-rs`) é escolhida por um spike com gate (Task 9–10); as Tasks 11–15 não dependem dessa escolha além da implementação do trait `PeerEngine`.

**Tech Stack:** Rust (crate `windows`, `tokio`, `serde`), C++ (shim libwebrtc, só se o caminho 1 vencer), Node + Playwright (ferramentas de medição), `signaling/` real + Postgres de teste (porta 55433).

**Spec:** `docs/superpowers/specs/2026-11-19-native-rust-desktop-design.md` (cobre as Fases 0–3; a Spec B — UI, viewing, empacotamento — é planejada depois do gate da Task 10).

## Global Constraints

- Só Windows; build do desktop só roda em Windows (MSVC). Fluxo de build via cópia em `/mnt/c/Users/<user>/vsbl-build/` (ver `CLAUDE.md`), nunca por caminho UNC. `cargo` não está instalado no WSL: crates de lógica pura rodam testes no WSL após `rustup`; o resto, só no Windows.
- Windows suportado: build **20348** ou superior (`MIN_WINDOWS_BUILD` de `desktop/main/platform-check.js`).
- Compatibilidade de fio com `signaling/` (Socket.IO 4.8) e `web/src/protocol.ts`; `signaling/` e `web/` não mudam.
- Encoder: **sempre preferir GPU** (Media Foundation primeiro, cobre NVENC/AMF/QuickSync); software (OpenH264) só como último recurso, com aviso. Codec: só H.264.
- Áudio: PCM float32, 2 canais, 48 kHz → Opus. Exclusão de processo via `AUDIOCLIENT_PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE`; PID morto captura tudo em silêncio, então checar liveness antes de ativar.
- Prioridades: latência > previsibilidade (p95/p99, não só média) > tamanho (meta inicial ≤ 40 MB de instalador) > CPU/memória.
- Reconexão: backoff 1000/2000/4000/8000/15000 ms (`RetryScheduler`), igual a `web/src/rtc.ts`.
- Qualidade: presets de `web/src/quality.ts` (360p … 2160p, padrão `1080p`), FPS 15/30/45/60 (padrão 30).
- Postgres de teste do `signaling/`: `docker compose -f signaling/docker-compose.test.yml up -d`, porta 55433; testes do banco rodam sem paralelismo.
- Commits direto em `master`, sem branch. Subagentes sempre em Sonnet. Nada do Electron é removido; o app nativo não é publicado.

## Review Focus

1. **PID de exclusão morre durante o share** → a captura de áudio dá erro explícito e o share segue só com vídeo ou para com aviso; nunca captura tudo sem exclusão (Task 4).
2. **Monitor desconectado ou resolução/DPI mudando em pleno share** → erro claro ou adaptação, sem travar nem encerrar o processo (Task 5).
3. **Máquina sem encoder de GPU (VM, driver ausente)** → cai em software com aviso, não dá panic (Task 6).
4. **Socket de sinalização cai com viewers conectados** → a mídia P2P continua, o cliente reconecta e recupera o papel de dono (`clientId` estável) (Tasks 11, 14, 15).
5. **Candidatos ICE chegam antes do SDP remoto** → ficam em buffer e são aplicados depois, sem se perder (Task 13).

---

### Task 1: Scaffold do workspace e toolchain

**Files:**
- Create: `desktop-rs/Cargo.toml` (workspace), `desktop-rs/crates/{vsbl-capture,vsbl-signaling,vsbl-rtc,vsbl-core}/Cargo.toml` + `src/lib.rs`, `desktop-rs/rust-toolchain.toml`, `desktop-rs/README.md`, `desktop-rs/scripts/win-build.sh`
- Modify: `.gitignore` (adicionar `desktop-rs/target/`)

**Interfaces:**
- Produces: workspace compilável; `scripts/win-build.sh <cargo args>` copia `desktop-rs/` (sem `target/`) para `/mnt/c/Users/<user>/vsbl-build/desktop-rs/` e roda `cargo <args>` via `cmd.exe /c "cd /d C:\... && cargo ..."`.

- [ ] **Step 1: Instalar `rustup` (stable, MSVC) no Windows e no WSL.** Verificar: `cargo --version` nos dois lados.
- [ ] **Step 2: Criar o workspace** com os quatro crates vazios e um teste trivial `it_links` em cada.
- [ ] **Step 3: Escrever `scripts/win-build.sh`** seguindo o fluxo do `CLAUDE.md` (cópia via `/mnt/c`, nunca UNC).
- [ ] **Step 4: Verificar.** Run: `cargo test --workspace` (WSL, só crates sem dependência Windows) e `scripts/win-build.sh test --workspace`. Expected: PASS nos dois.
- [ ] **Step 5: Commit** `chore(desktop-rs): scaffold cargo workspace`.

### Task 2: Medição de linha de base (Fase 0)

**Files:**
- Create: `tools/baseline/latency-host.html` (desenha o timestamp `Date.now()` de 32 bits como faixas pretas/brancas em região fixa da tela), `tools/baseline/latency-viewer.mjs` (Playwright: abre o viewer, lê pixels do `<video>` num canvas, decodifica as faixas, calcula `agora − timestamp`), `tools/baseline/resources.ps1` (CPU%, working set do host durante 60 s, tamanho do instalador), `docs/superpowers/baselines/electron-0.1.4.json`
- Test: `tools/baseline/decode-bands.test.mjs`

**Interfaces:**
- Produces: `decodeBands(pixels: Uint8ClampedArray, width: number): number` (timestamp ms de 32 bits) e `encodeBands(ts: number): boolean[]`; JSON de baseline `{ preset, fps, latencyMs: {p50,p95,p99}, cpuPct, workingSetMb, installerMb }` por cenário. Host e viewer na mesma máquina (mesmo relógio) — é o que torna a medição confiável.

- [ ] **Step 1: Teste `decodeBands(encodeBands(t)) === t`** para `t` aleatórios e para as bordas `0` e `2**32-1`, também com ruído de compressão (±20 níveis por pixel).
- [ ] **Step 2: Run** `node --test tools/baseline` → FAIL. Implementar as duas funções. Run → PASS.
- [ ] **Step 3: Medir o Electron 0.1.4 instalado** em 1080p30 e 1080p60, 60 s cada, host em `latency-host.html`, viewer no navegador pela VPS (rota real, não loopback). Gravar o JSON.
- [ ] **Step 4: Repetir com perda simulada** (2% de perda, 40 ms de atraso por direção) usando uma ferramenta de impairment de rede para Windows de sua escolha (ex.: Clumsy/WinDivert), **script reproduzível** em `tools/baseline/impair.ps1`. Gravar no mesmo JSON.
- [ ] **Step 5: Fixar os números-alvo** em `docs/superpowers/baselines/targets.md`: latência p50/p95/p99 melhor que o baseline, CPU não maior, instalador meta ≤ 40 MB (ajustar só se os dados justificarem, avisando o usuário). Commit `docs: electron baseline measurements and targets`.

### Task 3: Enumeração de processos e checagem de plataforma (`vsbl-capture`)

**Files:**
- Create: `desktop-rs/crates/vsbl-capture/src/{process.rs,platform.rs}`
- Test: mesmos arquivos, módulos `#[cfg(test)]`

**Interfaces:**
- Produces:
  - `pub struct ProcessInfo { pub pid: u32, pub parent_pid: u32, pub exe_name: String }` (exe em minúsculas, sem caminho)
  - `pub struct CommsAppMatch { pub exe_name: String, pub pid: u32 }`
  - `pub fn find_comms_apps(procs: &[ProcessInfo]) -> Vec<CommsAppMatch>` — pura, mesma lista e prioridade de `desktop/native/src/process_enum.cc` (Discord primeiro); para app multi-processo devolve a **raiz** da árvore (pai que não é do mesmo app)
  - `pub fn enumerate_processes() -> Vec<ProcessInfo>` e `pub fn process_exists(pid: u32) -> bool` (Windows; processo encerrado/zumbi conta como inexistente)
  - `pub const MIN_WINDOWS_BUILD: u32 = 20348;` e `pub fn check_platform_supported(build: u32) -> Result<(), String>` (mensagem de erro em pt-BR igual à de `platform-check.js`)

- [ ] **Step 1: Testes puros** (rodam no WSL): `find_comms_apps` devolve só a raiz de uma árvore Discord com 4 helpers; ordem de prioridade com Discord + outro app; lista vazia → vazio; `check_platform_supported(20347)` → `Err`, `(20348)` → `Ok`.
- [ ] **Step 2: Run** `cargo test -p vsbl-capture` → FAIL; implementar; PASS.
- [ ] **Step 3: Teste Windows** `process_exists(std::process::id())` é true; `process_exists(u32::MAX - 3)` é false. Implementar `enumerate_processes`/`process_exists` com Toolhelp32 (crate `windows`). Run via `scripts/win-build.sh test -p vsbl-capture`.
- [ ] **Step 4: Commit** `feat(capture): process enumeration and platform check`.

### Task 4: Captura de áudio do sistema com exclusão (`vsbl-capture`)

**Files:**
- Create: `desktop-rs/crates/vsbl-capture/src/{audio.rs,error.rs}`
- Test: `desktop-rs/crates/vsbl-capture/tests/audio_windows.rs`

**Interfaces:**
- Consumes: `process_exists` (Task 3).
- Produces:
  - `pub enum CaptureError { DeadPid(u32), Unsupported(String), Device(String), NoEncoder, Io(String) }` (`Display` em pt-BR)
  - `pub const CHANNELS: u32 = 2; pub const SAMPLE_RATE: u32 = 48_000;`
  - `pub struct LoopbackCapture`; `LoopbackCapture::new() -> Self`; `start(&mut self, target_pid: u32, exclude: bool, on_frames: Box<dyn FnMut(&[f32]) + Send>, on_error: Box<dyn FnMut(CaptureError) + Send>) -> Result<(), CaptureError>`; `stop(&mut self)`; `is_running(&self) -> bool`. `on_frames` recebe amostras intercaladas L/R em f32; roda numa thread dedicada.

- [ ] **Step 1: Testes Windows.** (a) `start` com PID inexistente retorna `Err(CaptureError::DeadPid(pid))` **sem** ativar o cliente de áudio; (b) `start` com o PID de um processo real vivo, tocando um tom de teste em outro processo, entrega ≥ 1 s de frames em 1,5 s com amplitude não nula; (c) segundo `start` na mesma instância devolve `Err`; (d) `stop` sem `start` não falha; (e) matar o processo-alvo durante a captura chama `on_error` (Review Focus 1).
- [ ] **Step 2: Run** → FAIL. Implementar com `ActivateAudioInterfaceAsync` + `VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK`, portando a lógica de `desktop/native/src/loopback_capture.cc` (inclusive a verificação de liveness antes de ativar). Run → PASS.
- [ ] **Step 3: Commit** `feat(capture): wasapi process-loopback capture with liveness guard`.

### Task 5: Captura de vídeo com Windows Graphics Capture (`vsbl-capture`)

**Files:**
- Create: `desktop-rs/crates/vsbl-capture/src/video.rs`
- Test: `desktop-rs/crates/vsbl-capture/tests/video_windows.rs`

**Interfaces:**
- Produces:
  - `pub enum CaptureSource { Monitor(u32), Window(isize) }`; `pub struct SourceInfo { pub source: CaptureSource, pub title: String, pub width: u32, pub height: u32 }`; `pub fn list_sources() -> Vec<SourceInfo>`
  - `pub struct VideoFrame { pub texture: ID3D11Texture2D, pub width: u32, pub height: u32, pub qpc_us: u64 }` (`qpc_us`: instante de captura, base de toda medição de latência)
  - `pub struct VideoCapture`; `VideoCapture::start(source: CaptureSource, fps: u32, on_frame: Box<dyn FnMut(VideoFrame) + Send>) -> Result<VideoCapture, CaptureError>`; `stop(self)`
  - Entrega frames só quando há mudança **ou** a cada `1/fps` para manter ritmo estável (previsibilidade).

- [ ] **Step 1: Testes Windows.** (a) `list_sources()` tem ≥ 1 monitor; (b) capturar o monitor primário a 30 fps por 2 s entrega entre 50 e 62 frames, com intervalo p99 entre frames ≤ 50 ms; (c) `stop` encerra a thread (sem callbacks depois); (d) fonte inexistente → `Err`, não panic; (e) mudar a resolução do monitor durante a captura não derruba o processo (Review Focus 2) — frame novo com `width/height` novos ou erro claro.
- [ ] **Step 2: Run** → FAIL. Implementar com `Windows.Graphics.Capture` (`Direct3D11CaptureFramePool::CreateFreeThreaded`, recriar o pool no `ContentSizeChanged`). Run → PASS.
- [ ] **Step 3: Commit** `feat(capture): windows graphics capture video source`.

### Task 6: Encoder H.264 em GPU com fallback (`vsbl-capture`)

**Files:**
- Create: `desktop-rs/crates/vsbl-capture/src/encoder/{mod.rs,mf.rs,software.rs}`
- Test: `desktop-rs/crates/vsbl-capture/tests/encoder_windows.rs`

**Interfaces:**
- Consumes: `VideoFrame` (Task 5).
- Produces:
  - `pub struct EncoderConfig { pub width: u32, pub height: u32, pub fps: u32, pub bitrate_bps: u32 }`
  - `pub enum EncoderKind { Hardware, Software }`; `pub struct EncodedUnit { pub data: Vec<u8>, pub keyframe: bool, pub pts_us: u64 }` (Annex B)
  - `pub trait VideoEncoder: Send { fn encode(&mut self, frame: &VideoFrame) -> Result<Vec<EncodedUnit>, CaptureError>; fn set_bitrate(&mut self, bps: u32); fn request_keyframe(&mut self); fn kind(&self) -> EncoderKind; }`
  - `pub fn select_encoder(cfg: &EncoderConfig) -> Result<Box<dyn VideoEncoder>, CaptureError>` — tenta `MFT_ENUM_FLAG_HARDWARE` primeiro; só se nenhum existir cai em OpenH264 (`kind() == Software`).
  - Baixa latência obrigatória: sem B-frames, `CODECAPI_AVLowLatencyMode`, GOP longo com keyframe sob demanda, taxa constrained.

- [ ] **Step 1: Testes Windows.** (a) 120 frames sintéticos 1920×1080 → primeira unidade é keyframe e todas decodificam (decoder OpenH264 só no teste); (b) `kind()` é `Hardware` na máquina de dev, e o teste imprime o nome do encoder; (c) `request_keyframe` faz a próxima unidade ser keyframe; (d) `set_bitrate` reduz o volume produzido em ≥ 30% numa janela de 60 frames; (e) com a variável `VSBL_FORCE_SOFTWARE_ENCODER=1`, `select_encoder` devolve `Software` sem panic (Review Focus 3).
- [ ] **Step 2: Run** → FAIL. Implementar o MFT por hardware recebendo a textura D3D11 (via `IMFDXGIDeviceManager`, sem cópia para CPU) e o caminho de software. Run → PASS.
- [ ] **Step 3: Commit** `feat(capture): gpu-first h264 encoder with software fallback`.

### Task 7: Opus e a API C do DLL

**Files:**
- Create: `desktop-rs/crates/vsbl-capture/src/{opus.rs,ffi.rs}`, `desktop-rs/crates/vsbl-capture/include/vsbl_capture.h`
- Test: `desktop-rs/crates/vsbl-capture/tests/opus.rs`, `.../tests/ffi_windows.rs`

**Interfaces:**
- Produces:
  - `pub struct OpusEncoder`; `OpusEncoder::new() -> Result<Self, CaptureError>`; `encode(&mut self, pcm_20ms: &[f32]) -> Result<Vec<u8>, CaptureError>` (exige exatamente 960×2 amostras; bitrate 128 kbps)
  - Crate-type `["rlib", "cdylib"]`; ABI C estável para o que a CLI e testes usam: `vsbl_capture_start(...)`/`vsbl_capture_stop(...)` com callbacks e `*const c_char` de erro (detalhes de layout ficam no `.h`).

- [ ] **Step 1: Testes.** Opus: onda senoidal 440 Hz de 1 s em frames de 20 ms → encode ok em todos, saída por frame < 400 bytes, decodificar de volta (crate `opus` só no teste) mantém frequência dominante em 440 Hz ±5 Hz; frame com tamanho errado → `Err`. FFI (Windows): carregar o `.dll` com `libloading` e chamar start/stop sem vazar threads.
- [ ] **Step 2: Run** → FAIL; implementar; PASS.
- [ ] **Step 3: Commit** `feat(capture): opus encoder and C ABI`.

### Task 8: CLI de captura e Gate 1

**Files:**
- Create: `desktop-rs/crates/vsbl-capture/src/bin/vsbl-capture-cli.rs`, `docs/superpowers/baselines/gate1.md`

**Interfaces:**
- Consumes: Tasks 3–7. Produces: `vsbl-capture-cli --monitor N --fps 60 --width 1920 --height 1080 --bitrate 8000000 --seconds 60 [--exclude-app discord]` imprimindo por segundo: fps de captura, fps encodados, latência captura→saída do encoder (p50/p95/p99 em ms), CPU% do processo, tipo de encoder.

- [ ] **Step 1: Implementar a CLI** juntando captura, encoder, áudio e Opus (sem rede). Smoke: `scripts/win-build.sh run -p vsbl-capture --bin vsbl-capture-cli -- --seconds 5`.
- [ ] **Step 2: Gate 1.** Rodar 60 s a 1080p60 e 1080p30. **Passa se** fps sustentado ≥ 95% do alvo, CPU do processo ≤ CPU do host Electron no baseline (`targets.md`), `kind == Hardware` e p99 de captura→encode estável (registrado). Gravar números em `gate1.md`.
- [ ] **Step 3: Commit** `feat(capture): cli harness and gate 1 results`. **PARAR e mostrar `gate1.md` ao usuário** antes da Task 9 se algum critério falhar.

### Task 9: Spike de transporte (Fase 2)

**Files:**
- Create: `desktop-rs/spikes/rtc-libwebrtc/` (caminho 1: libwebrtc + shim C++ com `VideoEncoderFactory` que repassa o bitstream), `desktop-rs/spikes/rtc-webrtcrs/` (caminho 2: `webrtc-rs` com `TrackLocalStaticSample` + controle de bitrate por RTCP), `tools/baseline/viewer-e2e.mjs`

**Interfaces:**
- Consumes: `select_encoder`, `VideoCapture`, `LoopbackCapture`, `OpusEncoder`. Cada spike expõe a mesma CLI: `spike --signal <url> --room <slug>` que entra na sala real (`signaling/` de teste ou VPS), faz `start-sharing`, responde a `peer-joined` com offer H.264-first e envia vídeo e áudio ao viewer. Os dois também precisam **receber** um vídeo H.264 do navegador e entregar frames decodificados (prova de viabilidade do viewing da Spec B).

- [ ] **Step 1: Montar o caminho 1.** Compilar o libwebrtc via crate `libwebrtc` da LiveKit (binário pronto) e verificar se um encoder externo pode ser injetado; se não, escrever o shim C++ mínimo. Registrar em `docs/superpowers/specs/2026-11-19-transport-decision.md` o que funcionou e o tamanho do binário gerado.
- [ ] **Step 2: Montar o caminho 2** com `webrtc-rs`, incluindo um laço simples de ajuste de bitrate a partir de RTCP (REMB/TWCC/RR) chamando `set_bitrate`.
- [ ] **Step 3: Viewer e2e** (`viewer-e2e.mjs`, Playwright + `latency-host.html`): abre o viewer real de `web/`, entra na sala, confirma que chegam frames e mede latência p50/p95/p99 pelo método da Task 2. Para cada caminho, rodar 60 s em 1080p30 e 1080p60, com e sem a perda de rede da Task 2 (`impair.ps1`).
- [ ] **Step 4: Verificar** com o viewer do navegador que o `PLI` do navegador gera keyframe (`request_keyframe`) e que o SDP negociou H.264 (`web/src/rtc.ts` reordena para H.264 primeiro). Run `node tools/baseline/viewer-e2e.mjs --engine libwebrtc` e `--engine webrtcrs`. Expected: frames chegam, números gravados.
- [ ] **Step 5: Commit** `spike(rtc): libwebrtc and webrtc-rs transport spikes`.

### Task 10: Gate 2 — decisão da engine

**Files:**
- Modify: `docs/superpowers/specs/2026-11-19-transport-decision.md`

- [ ] **Step 1: Tabela de decisão** com, por engine e cenário: latência p50/p95/p99, fps recebido, comportamento sob perda (congelou? por quanto tempo?), CPU, peso no instalador, complexidade de build, e a conclusão. Regra: **o caminho 1 vence por padrão**; o caminho 2 só se o 1 falhar o gate (não bater o Electron em latência/previsibilidade, ou estourar muito a meta de tamanho).
- [ ] **Step 2: PARAR.** Mostrar a tabela ao usuário e pedir a decisão. Se nenhum caminho passar, voltar ao usuário para reavaliar (fallback: abordagem híbrida A). Commit `docs: transport engine decision`. As Tasks 11–15 só começam depois da resposta.

### Task 11: Cliente de sinalização (`vsbl-signaling`)

**Files:**
- Create: `desktop-rs/crates/vsbl-signaling/src/{lib.rs,types.rs,client.rs,device.rs}`
- Test: `desktop-rs/crates/vsbl-signaling/tests/contract.rs` (contra o `signaling/` real: subir `signaling` com Postgres de teste na 55433)

**Interfaces:**
- Produces:
  - Tipos serde `camelCase` espelhando `web/src/protocol.ts`: `PeerInfo { id, is_owner, sharing, username }`, `IceServer { urls, username?, credential? }` (`urls` string ou lista), `RoomJoined { self_id, is_owner, username, room_created, peers, ice_servers }`, `PeerJoined`, `PeerLeft`, `PeerSharing`, `PeerStoppedSharing`, `SignalMsg { from, data: serde_json::Value }`, `ErrorMsg { code, message }`
  - `pub enum SignalingEvent { Connected, Disconnected(String), RoomJoined(RoomJoined), PeerJoined(PeerJoined), PeerLeft(PeerLeft), PeerSharing(PeerSharing), PeerStoppedSharing(PeerStoppedSharing), Signal(SignalMsg), Error(ErrorMsg) }`
  - `pub struct SignalingClient`; `SignalingClient::connect(url: &str, client_id: &str) -> Result<(Self, tokio::sync::mpsc::Receiver<SignalingEvent>), SignalingError>`; `join_room(&self, slug: &str, password: Option<&str>, username: Option<&str>)`; `start_sharing(&self)`; `stop_sharing(&self)`; `signal(&self, to: &str, data: serde_json::Value)`; `disconnect(&self)`. `join-room` omite `password`/`username` quando `None`, como `web/src/signaling.ts`.
  - `pub fn load_or_create_client_id(dir: &Path) -> io::Result<String>`: persiste em `dir/session.json`; lê o `session.json` do `userData` antigo do Electron se existir (migração do token de dispositivo).

- [ ] **Step 1: Testes de contrato** contra o servidor real: join cria sala (`room_created: true`, `is_owner: true`); segundo cliente recebe `RoomJoined` com o primeiro em `peers` e o primeiro recebe `PeerJoined`; `start_sharing` gera `PeerSharing` no outro lado; `signal` chega com `from` correto; slug inválido → `Error { code: "bad-slug" }`; **reconectar com o mesmo `client_id` recupera `is_owner`** (Review Focus 4). `load_or_create_client_id` é estável entre chamadas e lê o formato do `session.json` legado.
- [ ] **Step 2: Run** → FAIL. Implementar: usar um crate Socket.IO 4.8 se passar nos testes acima; se não, engine.io mínimo sobre WebSocket (`tokio-tungstenite`). Run → PASS.
- [ ] **Step 3: Commit** `feat(signaling): socket.io client with contract tests`.

### Task 12: `RetryScheduler` portado

**Files:**
- Create: `desktop-rs/crates/vsbl-core/src/retry.rs`
- Test: mesmo arquivo; casos portados de `web/test/retry-scheduler.test.ts`

**Interfaces:**
- Produces: `pub struct RetryScheduler`; `new(reconnect: Arc<dyn Fn(&str) + Send + Sync>) -> Self`; `lost(&self, peer_id: &str)`; `recovered(&self, peer_id: &str)`; `stop(&self, peer_id: &str)`; `clear(&self)`. Atrasos 1000/2000/4000/8000/15000 ms (o último se repete). Usar `tokio::time::pause()` nos testes.

- [ ] **Step 1: Portar cada caso** do teste TS (ler `web/test/retry-scheduler.test.ts`): `lost` duplicado não duplica o timer; atraso cresce a cada tentativa e satura em 15 s; `recovered` zera o backoff; `stop`/`clear` cancelam.
- [ ] **Step 2: Run** `cargo test -p vsbl-core retry` → FAIL; implementar; PASS. Commit `feat(core): port retry scheduler`.

### Task 13: `PeerHub` sobre um trait de engine (`vsbl-rtc`)

**Files:**
- Create: `desktop-rs/crates/vsbl-rtc/src/{lib.rs,hub.rs,engine.rs,fake.rs}`, mais a implementação da engine escolhida na Task 10 em `.../src/engine_<nome>.rs`
- Test: `desktop-rs/crates/vsbl-rtc/tests/hub.rs`

**Interfaces:**
- Consumes: `IceServer` (Task 11); `EncodedUnit`, `EncoderKind` (Task 6).
- Produces:
  - `pub struct ConnectionMetrics { pub rtt_ms: Option<u32>, pub fps: Option<u32>, pub limitation: Option<QualityLimitation> }`; `pub enum QualityLimitation { None, Bandwidth, Cpu, Other }`
  - `#[async_trait] pub trait PeerConnection: Send { async fn create_offer(&mut self) -> Result<String, RtcError>; async fn create_answer(&mut self) -> Result<String, RtcError>; async fn set_remote_description(&mut self, kind: SdpKind, sdp: &str) -> Result<(), RtcError>; async fn add_ice_candidate(&mut self, candidate: serde_json::Value) -> Result<(), RtcError>; async fn metrics(&mut self) -> ConnectionMetrics; fn push_video(&mut self, unit: &EncodedUnit); fn push_audio(&mut self, opus: &[u8]); fn close(&mut self); }`
  - `pub trait PeerEngine: Send + Sync { fn new_connection(&self, ice: &[IceServer], on_event: Sender<PeerEvent>) -> Box<dyn PeerConnection>; }`; `pub enum PeerEvent { LocalCandidate(serde_json::Value), State(ConnState), Track }`
  - `pub struct PeerHub`; `PeerHub::new(engine: Arc<dyn PeerEngine>, ice: Vec<IceServer>, send: Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>) -> Self`; `offer(&mut self, peer_id: &str)`; `accept(&mut self, peer_id: &str, data: serde_json::Value)` (SDP ou `candidate`); `close(&mut self, peer_id: &str)`; `close_all(&mut self)`; `has(&self, peer_id: &str) -> bool`; `push_video(&mut self, unit: &EncodedUnit)` (envia a todos); `metrics_all(&mut self) -> HashMap<String, ConnectionMetrics>`. O offer sempre prefere H.264.

- [ ] **Step 1: Testes com `FakeEngine`** (em `fake.rs`): offer → `send` recebe `{sdp:{type:"offer",...}}`; `accept` de offer produz answer enviada; **candidato recebido antes do SDP remoto é guardado e só aplicado depois do `set_remote_description`, em ordem** (Review Focus 5); `close` limpa o buffer; `has` reflete o estado; `push_video` chega a todas as conexões abertas e a nenhuma fechada.
- [ ] **Step 2: Run** → FAIL; implementar o hub; PASS.
- [ ] **Step 3: Implementar a engine real** (`engine_<nome>.rs`, conforme Task 10) e rodar um teste e2e `#[ignore]` contra o viewer do navegador (`tools/baseline/viewer-e2e.mjs`): frames chegam e `metrics()` devolve `rtt_ms` e `fps` em até 3 s.
- [ ] **Step 4: Commit** `feat(rtc): peer hub over engine trait`.

### Task 14: Sessão sem UI (`vsbl-core`)

**Files:**
- Create: `desktop-rs/crates/vsbl-core/src/{session.rs,quality.rs}`
- Test: `desktop-rs/crates/vsbl-core/tests/session.rs`

**Interfaces:**
- Consumes: `SignalingClient`/`SignalingEvent` (Task 11), `PeerHub` (Task 13), `RetryScheduler` (Task 12), captura/encoder (Tasks 3–7).
- Produces:
  - `quality.rs`: `QualityPreset { id, label, width, height, warning: Option<String> }`, `QUALITY_PRESETS` com os seis presets de `web/src/quality.ts` (valores idênticos), `DEFAULT_QUALITY_ID = "1080p"`, `FPS_OPTIONS = [15, 30, 45, 60]`, `DEFAULT_FPS = 30`, `find_quality_preset(id) -> &QualityPreset` (id desconhecido → o padrão)
  - `Session::new(url, client_id, engine) -> Session`; `join(slug, password, username)`; `go_live(ShareOptions { source, exclude_pid: Option<u32>, quality_id, fps })`; `switch_source(source, quality_id, fps)` (sem derrubar viewers); `stop_live()`; `peers() -> Vec<PeerInfo>`; `events() -> Receiver<SessionEvent>`; `SessionEvent` cobre peers mudando, estado por viewer e métricas.
  - Ao receber `PeerJoined`/`RoomJoined` com `sharing` ativo localmente, abre offer; `PeerLeft` fecha; estado `Failed/Disconnected` aciona `RetryScheduler`.

- [ ] **Step 1: Testes** (engine fake + servidor de sinalização real): presets idênticos aos do TS (comparar contra um JSON gerado por script a partir de `web/src/quality.ts`); `find_quality_preset("xyz")` → `1080p`; `go_live` com 2 viewers faz 2 offers; `switch_source` não chama `close` em nenhum peer; viewer que sai é fechado e retentativa dele é cancelada; **queda do socket com viewers conectados não fecha as conexões** e, ao reconectar, `Session` volta a ser dono (Review Focus 4).
- [ ] **Step 2: Run** → FAIL; implementar; PASS. Se a engine escolhida for o `webrtc-rs`, incluir o laço de ajuste de bitrate (chama `VideoEncoder::set_bitrate` conforme `metrics_all`).
- [ ] **Step 3: Commit** `feat(core): headless session orchestration`.

### Task 15: Headless e2e e Gate A

**Files:**
- Create: `desktop-rs/crates/vsbl-core/src/bin/vsbl-headless.rs`, `tools/baseline/e2e-headless.mjs`, `docs/superpowers/baselines/gate-a.md`

- [ ] **Step 1: Binário `vsbl-headless`** que faz `join`, `go_live` com a fonte e a qualidade dos argumentos e imprime métricas por viewer.
- [ ] **Step 2: E2E** (`e2e-headless.mjs`, Playwright): sobe `signaling/` + Postgres de teste, roda o headless, abre dois viewers reais de `web/`; verificar que ambos recebem vídeo e áudio, que `switch_source` mantém os dois, e que matar o socket de sinalização por 5 s não corta a mídia e é recuperado.
- [ ] **Step 3: Gate A.** Repetir a medição da Task 2 com o headless (1080p30 e 1080p60, com e sem perda). **Passa se** p50/p95/p99 de latência forem melhores que o baseline do Electron, CPU não maior, e o tamanho do `vsbl-headless.exe` + DLL + engine estiver dentro de ≤ 40 MB (ou ajuste justificado). Gravar em `gate-a.md`.
- [ ] **Step 3b: Rodar `cargo test --workspace`** (WSL: crates puras; Windows: tudo) → PASS; `cargo clippy --workspace -- -D warnings` limpo.
- [ ] **Step 4: Commit** `feat(core): headless binary and gate A results`. **PARAR e mostrar `gate-a.md` ao usuário.** A Spec B (UI Slint, viewing, paridade, empacotamento, migração, remoção do Electron) só é detalhada depois.
