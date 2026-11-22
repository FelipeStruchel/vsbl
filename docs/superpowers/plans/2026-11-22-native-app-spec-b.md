# App nativo (Spec B) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Entregar o app nativo Windows (UI Slint, host com paridade, viewing em grid, medidor de latência, deep link com popup, áudio padrão de sistema, instalador NSIS com migração) sobre o motor da Spec A, sem Chromium.

**Architecture:** Crate nova `vsbl-app` (UI Slint, janelas, prefs, deep link, atalho, updater) consumindo `vsbl-core::Session`, `vsbl-rtc`, `vsbl-signaling`, `vsbl-capture`. Lógica pura (prefs, deep link, modos de janela, store, saúde do espectador, identidade da sala) em módulos sem Slint, testáveis no WSL. Viewing: o libwebrtc decodifica (software) e entrega frames por um trait `VideoSink`; a UI converte para imagens Slint (caminho A do spec; trait permite trocar por B/C).

**Tech Stack:** Rust, Slint, libwebrtc (crate LiveKit, feature `libwebrtc`), windows-rs, tokio, NSIS (electron-builder-compatible `latest.yml`).

**Spec:** `docs/superpowers/specs/2026-11-22-native-app-spec-b-design.md` (spec-mãe: `2026-11-19-native-rust-desktop-design.md`; motor: `docs/superpowers/plans/2026-11-19-native-rust-engine.md`, resultados em `docs/superpowers/baselines/gate-a.md`; specs de paridade: `2026-09-21-desktop-identity-revamp-design.md`, `2026-09-23-desktop-full-participant-design.md`, `2026-09-23-session-lifecycle-design.md`).

## Global Constraints

- Só Windows, build >= **20348** (`ensure_platform_supported()` já existe em `vsbl-capture`). Nenhum Chromium/WebView2 no app final.
- Instalador **NSIS**, `appId` `com.vsbl.desktop`, `productName` `vsbl`, esquema `vsbl://room/<slug>` (`^vsbl://room/([a-z0-9-]{6,64})/?$`), publicado em `https://vmi3248034.contaboserver.net/download/` com `latest.yml` (versão > 0.1.4, `sha512`, blockmap). Sem assinatura na v1.
- `userData` legado: `%APPDATA%\vsbl` (`session.json` = `{"token":"<64 hex>"}`, `prefs.json` com `qualityId`, `fps`, `excludePid`, `alwaysOnTop`). Nunca perder o token.
- Janela: modos `setup` 1000×640 (mín 860×560, redimensionável), `compact` 380×230 (fixa), `expanded` 960×620 (mín 760×520, redimensionável). Atalho global de parar `Ctrl+Alt+Shift+P` só ativo em `live`/`switching`. Confirmar antes de fechar durante `live`/`switching`.
- Presets de qualidade e FPS: os de `vsbl-core::quality` (idênticos a `web/src/quality.ts`). Sem tray.
- Métricas de "melhor que o Electron" = Gate A (latência 30–43 ms p99 limpo, CPU 11–19% de 1 núcleo, ~90 MB, exe 23 MB). Instalador <= 40 MB (ou justificado). Viewing: 4 streams 1080p30 < 25% de 1 núcleo (ponto de partida a confirmar na medição).
- Não alterar `web/` nem `signaling/`. Toolchain de release: VS2022 >= 17.14, prebuilt libwebrtc com versão+hash travados, patch C++ versionado (`desktop-rs/vendor/webrtc-sys`).
- WSL roda a lógica pura (`export PATH=$HOME/.cargo/bin:$PATH`); código Windows via `desktop-rs/scripts/win-build.sh` / `win-build-lw.sh` (nunca UNC). Testes que precisam do servidor usam `tools/signaling-test/start.sh` + `VSBL_SIGNALING_URL` e **falham** sem ele salvo `VSBL_ALLOW_SKIP=1`.

## Review Focus

1. Link `vsbl://` chega antes de a UI estar pronta, com 2ª instância durante a 1ª subindo, ou 20 vezes seguidas: nunca se perde, nunca entra sem popup (teste de fila "pull").
2. Link para a sala em que já estou: nada acontece; link para outra sala durante `live`: pergunta "Parar de compartilhar e entrar?"; Não mantém tudo como está.
3. `prefs.json` ausente, vazio, corrompido ou com campos desconhecidos; `session.json` legado ausente/inválido: valores padrão, sem crash, sem apagar o token válido.
4. Monitor removido ou janela compartilhada fechada durante `live`, e troca de DPI/monitor da própria janela: mensagem clara e estado consistente (sem "no ar" congelado).
5. Popup de link com a janela minimizada ou em modo compacto sempre-no-topo: a janela aparece e o popup fica visível; fechar a janela durante o popup não perde nem aplica o link.

---

### Task 1: Mini-spike Slint (go/no-go)

**Files:**
- Create: `desktop-rs/crates/vsbl-app/Cargo.toml`, `src/main.rs`, `ui/spike.slint`, `docs/superpowers/baselines/slint-spike.md`

**Interfaces:**
- Produces: crate `vsbl-app` no workspace (bin `vsbl-app`), decisão registrada em `slint-spike.md`: `GO` ou `NO-GO (usar egui)`.

- [ ] **Step 1: Ler os termos de licença atuais do Slint** (royalty-free desktop) e registrar o texto/URL em `slint-spike.md`.
- [ ] **Step 2: Construir o spike** com: janela sem moldura 380×230 arrastável; alternância entre 3 tamanhos (`setup`/`compact`/`expanded`) sem piscar; sempre-no-topo com popup modal por cima; atalho global (`RegisterHotKey`) disparando um evento com outro app em foco; renderização de um `slint::Image` atualizada a 60 fps a partir de um buffer RGBA 1280×720; `winres`/ícone e `windows` subsystem sem console.
- [ ] **Step 3: Medir** CPU e working set da janela parada e com a imagem a 60 fps; registrar.
- [ ] **Step 4: Verificar no Windows** (`scripts/win-build.sh`) cada critério com o resultado `OK/FALHOU`. **Passa se** todos OK e licença aceitável.
- [ ] **Step 5: Commit** `spike(app): slint go/no-go`. **PARAR e mostrar `slint-spike.md` ao usuário se NO-GO** (reavaliar egui antes de seguir).

### Task 2: Lógica pura de prefs, migração de token e deep link

**Files:**
- Create: `desktop-rs/crates/vsbl-app/src/{prefs.rs,deeplink.rs,lib.rs}`
- Test: `desktop-rs/crates/vsbl-app/tests/{prefs.rs,deeplink.rs}`

**Interfaces:**
- Consumes: `vsbl_signaling::device::load_or_create_client_id_with_legacy` (já lê o `session.json` legado).
- Produces:
  - `pub struct Prefs { pub quality_id: String, pub fps: u32, pub exclude_pid: Option<u32>, pub always_on_top: bool }`; `Prefs::load(dir: &Path) -> Prefs` (nunca falha: ausente/corrompido/campos estranhos → padrão, JSON legado camelCase compatível); `Prefs::save(&self, dir: &Path) -> io::Result<()>` (escrita atômica temp+rename).
  - `pub fn parse_deep_link(arg: &str) -> Option<String>` (slug).
  - `pub struct LinkQueue`; `push(&mut self, slug: String)` (último vence); `take(&mut self) -> Option<String>`.
  - `pub enum LinkDecision { Ignore, ConfirmJoin(String), ConfirmStopAndJoin(String) }`; `pub fn decide_link(slug: &str, current_room: Option<&str>, live: bool) -> LinkDecision` (mesma sala → `Ignore`; outra sala com `live` → `ConfirmStopAndJoin`; senão `ConfirmJoin`).

- [ ] **Step 1: Testes** (`prefs.rs`): arquivo ausente → padrão `1080p`/30/None/false; JSON legado do Electron `{"qualityId":"720p","fps":60,"excludePid":1234,"alwaysOnTop":true}` é lido; JSON corrompido e vazio → padrão sem panic; round-trip de `save`/`load`; campo desconhecido ignorado. (`deeplink.rs`): `vsbl://room/abc-123xyz` → `Some("abc-123xyz")`; slug curto (<6), maiúsculas, `http://`, `vsbl://room/` com sufixo extra → `None`; fila com 3 pushes devolve só o último e depois `None`; `decide_link` nos 3 casos (mesma sala + live → `Ignore`).
- [ ] **Step 2: Run** `cargo test -p vsbl-app` → FAIL. **Step 3: Implementar** as assinaturas acima. **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(app): prefs, deep link parsing and decision logic`.

### Task 3: Store, saúde do espectador e identidade da sala (portes puros)

**Files:**
- Create: `desktop-rs/crates/vsbl-app/src/{store.rs,health.rs,room_identity.rs,window_mode.rs}`
- Test: `desktop-rs/crates/vsbl-app/tests/{store.rs,health.rs,room_identity.rs,window_mode.rs}`

**Interfaces:**
- Consumes: `vsbl_core::session::SessionEvent`, `vsbl_core::quality`, `vsbl_rtc::{ConnectionMetrics, ConnState, QualityLimitation}`.
- Produces:
  - `pub enum Phase { Setup, Starting, Live, Switching, Stopping }`; `pub enum Connection { Online, Reconnecting, Offline }`; `pub struct AppState { phase, mode: WindowMode, slug, password, selected_source, exclude_pid, quality_id, fps, connection, viewers: BTreeMap<String, ViewerState>, audio: AudioState, error: Option<String>, ... }`; `AppState::apply(&mut self, ev: &SessionEvent)` (reducer puro).
  - `pub enum Health { Connecting, Good, Weak, Bad }`; `pub fn viewer_health(state: ConnState, rtt_ms: Option<u32>, fps: Option<u32>, target_fps: u32, limitation: Option<QualityLimitation>) -> Health` com as regras do spec 1 §5.2 (rtt > 250 ou fps < 0.5×alvo → Bad; rtt > 100, fps < 0.8×alvo ou limitação bandwidth/cpu → Weak; métrica `None` não degrada).
  - `pub fn room_identity(slug: &str) -> RoomIdentity { name: String, color_index: u8 }` idêntico a `web/src/brand/room-identity.ts` (5 cores fixas, nome por hash do slug).
  - `pub enum WindowMode { Setup, Compact, Expanded }`; `pub fn mode_spec(WindowMode) -> ModeSpec { width, height, min: Option<(u32,u32)>, resizable }`; `pub fn clamp_to_work_area(rect, work_area) -> Rect` (mantém o canto superior esquerdo, ajusta à área de trabalho).

- [ ] **Step 1: Testes** com os valores do spec: tabela de `viewer_health` (conectando, cada limiar nas bordas 100/250 ms e 0.5/0.8×fps, `None`); `room_identity` contra um JSON gerado por script a partir de `web/src/brand/room-identity.ts` (padrão do `gen-quality-json.mjs`, regenerado ao vivo se node estiver disponível); `mode_spec` com os tamanhos do Global Constraints; `clamp_to_work_area` quando a janela excede a área; `apply` para `Joined`, `PeersChanged`, `LiveChanged(true/false)`, `MediaFailed{fatal:true}` (fase volta a `Setup` com erro).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implementar.** **Step 4: Run** → PASS; `cargo clippy -p vsbl-app -- -D warnings`.
- [ ] **Step 5: Commit** `feat(app): app state reducer, viewer health, room identity, window modes`.

### Task 4: Instância única, protocolo `vsbl://` e fila de links (Windows)

**Files:**
- Create: `desktop-rs/crates/vsbl-app/src/{single_instance.rs,protocol_win.rs}`
- Test: `desktop-rs/crates/vsbl-app/tests/single_instance_windows.rs` (`#[cfg(windows)]`)

**Interfaces:**
- Consumes: `LinkQueue`, `parse_deep_link` (Task 2).
- Produces: `pub enum Start { Primary(SingleInstance), Forwarded }`; `pub fn acquire(args: &[String]) -> io::Result<Start>` (mutex nomeado; a 2ª instância repassa o argv por named pipe à 1ª e sai); `SingleInstance::links(&self) -> LinkReceiver` (canal para a UI **ler quando estiver pronta**, incluindo links recebidos antes de existir leitor); `pub fn register_protocol(exe: &Path) -> io::Result<()>` (HKCU `Software\Classes\vsbl`, idempotente).

- [ ] **Step 1: Testes Windows:** 1ª instância + 2ª com `vsbl://room/abcdef` → 2ª retorna `Forwarded` e a 1ª lê o slug; 20 links disparados antes de qualquer leitor → leitor vê o último; `register_protocol` duas vezes não falha e a chave aponta para o exe.
- [ ] **Step 2: Run (via `win-build.sh test -p vsbl-app`)** → FAIL; **Step 3: Implementar** com `windows` crate; **Step 4: Run** → PASS. **Step 5: Commit** `feat(app): single instance and vsbl:// protocol`.

### Task 5: Enumeração de fontes com miniaturas (`vsbl-capture`)

**Files:**
- Create: `desktop-rs/crates/vsbl-capture/src/sources.rs`; Modify: `lib.rs`, `ffi.rs` (opcional), `bin/vsbl-capture-cli.rs`
- Test: `desktop-rs/crates/vsbl-capture/tests/sources_windows.rs`

**Interfaces:**
- Produces: `pub enum SourceKind { Screen, Window }`; `pub struct SourceInfo { pub id: String, pub kind: SourceKind, pub title: String, pub thumbnail: Option<Thumbnail /* RGBA 480×270 */> }`; `pub fn list_sources(with_thumbnails: bool) -> Result<Vec<SourceInfo>, CaptureError>` (telas por monitor e janelas visíveis com título, excluindo as do próprio processo e janelas cloaked/minimizadas sem conteúdo); `SourceInfo::to_source_spec(&self) -> vsbl_core::media::SourceSpec`-compatível (id estável entre chamadas para a mesma tela/janela).

- [ ] **Step 1: Testes Windows:** retorna >= 1 `Screen` com miniatura 480×270 não vazia; ids estáveis em duas chamadas seguidas; janela do próprio processo não aparece; `with_thumbnails=false` é rápido (< 100 ms) e sem miniaturas.
- [ ] **Step 2: Run** → FAIL; **Step 3: Implementar** (monitores via `EnumDisplayMonitors`, janelas via `EnumWindows` + filtros DWM cloaked/estilo; miniaturas por WGC de um frame ou `PrintWindow` — escolher o que funcionar com janelas aceleradas; a atualização a cada 2 s do spec 1 fica no chamador). **Step 4: Run** → PASS. **Step 5: Commit** `feat(capture): list sources with thumbnails`.

### Task 6: Áudio padrão de sistema e exclusão do próprio processo

**Files:**
- Modify: `desktop-rs/crates/vsbl-capture/src/audio.rs`, `desktop-rs/crates/vsbl-core/src/{media.rs,media_win.rs,session.rs}`
- Test: `desktop-rs/crates/vsbl-capture/tests/audio_windows.rs`, `desktop-rs/crates/vsbl-core/tests/session.rs`

**Interfaces:**
- Produces: `pub enum AudioMode { SystemAll { exclude_own: bool }, ExcludeTree(u32) }` em `vsbl-capture`; `ShareOptions.exclude_pid: Option<u32>` passa a significar: `Some(pid)` → `ExcludeTree(pid)`; `None` → `SystemAll { exclude_own: true }` (process-loopback excluindo o processo do próprio app). `SessionEvent::AudioLevel { rms: f32, peak: f32 }` (≈ 20/s) e `Session::set_muted(&self, bool)` (silêncio no stream, captura ativa).

- [ ] **Step 1: Testes** (Windows): tom de 440 Hz tocado por outro processo aparece em `SystemAll` (RMS > limiar) e some em `ExcludeTree(pid do tocador)`; tom tocado pelo **próprio processo de teste** não aparece com `exclude_own: true`. (Session, FakeMedia): `exclude_pid=None` pede `SystemAll`; `set_muted(true)` zera o PCM enviado mas mantém `AudioLevel` do capturado; falha real de áudio gera `MediaFailed{fatal:false}` e nunca o motivo "no-app-selected".
- [ ] **Step 2: Run** → FAIL; **Step 3: Implementar**; **Step 4: Run** → PASS (WSL para Session, Windows para captura). **Step 5: Commit** `feat(core): default system audio capture, own-process exclusion, mute and level events`.

### Task 7: Shell Slint, tela de setup e "Ir ao vivo"

**Files:**
- Create: `desktop-rs/crates/vsbl-app/ui/{main.slint,setup.slint,tokens.slint}`, `src/{app.rs,controller.rs,main.rs}` (substitui o spike)
- Test: `desktop-rs/crates/vsbl-app/tests/controller.rs`

**Interfaces:**
- Consumes: `Session` (`join`, `go_live`, `events`), `AppState`/`apply`, `Prefs`, `list_sources`, `room_identity`, `WindowMode`/`mode_spec`.
- Produces: `pub struct Controller` (lógica de UI sem Slint, testável com `FakeMedia`/`FakeEngine`/servidor real): `Controller::new(session, prefs_dir, sources: Arc<dyn SourceLister>) -> Controller`; `new_room()`, `select_source(id)`, `set_quality/fps/exclude/password`, `go_live()` (fase `Starting` → `Live`, modo `compact`), `state() -> AppState`. `ui/tokens.slint` espelha `web/src/brand/tokens.css` (5 cores de sala, tipografia Rubik embutida).

- [ ] **Step 1: Testes (Controller):** `go_live` sem fonte não habilita; sequência `Setup → Starting → Live` e modo `compact`; falha `MediaFailed{fatal:true}` volta a `Setup` com mensagem "Não foi possível…" sem deixar a sala aberta se foi criada nesta ação (comportamento do spec 1 §4.4); prefs gravadas ao mudar qualidade/fps/exclude/alwaysOnTop e lidas no início.
- [ ] **Step 2: Run** → FAIL; **Step 3: Implementar** Controller e as telas (abas Telas/Janelas com miniaturas atualizadas a cada 2 s só na fase `setup`, nome/cor da sala, senha, áudio "excluir app" com padrão "todo o áudio do sistema", qualidade/FPS, botão "Ir ao vivo"). **Step 4: Run** → PASS; abrir o app no Windows e conferir manualmente o fluxo contra o servidor local.
- [ ] **Step 5: Commit** `feat(app): setup view and go-live flow`.

### Task 8: Painel ao vivo (compacto e expandido), trocar fonte, parar, atalho e fechar com confirmação

**Files:**
- Create: `desktop-rs/crates/vsbl-app/ui/{live_compact.slint,live_expanded.slint,audio_meter.slint}`, `src/{hotkey.rs,close_guard.rs}`
- Modify: `controller.rs`
- Test: `tests/controller.rs`, `tests/close_guard.rs`

**Interfaces:**
- Consumes: `SessionEvent::{Metrics,PeerState,PeersChanged,AudioLevel,MediaFailed}`, `Session::{switch_source,stop_live,set_muted}`, `viewer_health`.
- Produces: `Controller::{switch_source(id), stop(), set_muted(b), set_always_on_top(b), expand(), compact()}`; `pub fn should_confirm_close(phase: Phase) -> bool` (true em `Live`/`Switching`); `Hotkey::register(cb) / unregister()` ativo só em `Live`/`Switching`.

- [ ] **Step 1: Testes:** `should_confirm_close` nas 5 fases; atalho registrado ao entrar em `Live` e desregistrado ao sair (fake de registro); `switch_source` não passa por `Setup` e mantém espectadores; `stop` volta a `Setup` mantendo a mesma sala/slug; medidor de áudio: `fraction = clamp((20·log10(max(rms,1e-6))+60)/60, 0, 1)` e 5 segmentos com queda de 300 ms (função pura `audio_segments(fraction, prev, dt)`); `MediaFailed{fatal:false}` aparece como aviso sem sair de `Live`.
- [ ] **Step 2–4: red/green** como acima; compacto mostra "no ar", sala, contagem + pior saúde, ms·fps, medidor, botões; expandido mostra preview (frame local reduzido) e lista por espectador (bolinha, ping, fps, saúde). Sempre-no-topo reaplicado das prefs.
- [ ] **Step 5: Commit** `feat(app): live panel, hotkey, close guard`.

### Task 9: Deep link com popup de confirmação e entrada em sala

**Files:**
- Create: `desktop-rs/crates/vsbl-app/ui/link_dialog.slint`, `src/links.rs`
- Modify: `controller.rs`, `main.rs`
- Test: `tests/links.rs`

**Interfaces:**
- Consumes: `LinkQueue`/`decide_link`/`SingleInstance::links` (Tasks 2 e 4), `Session::{join, stop_live}`, `Session::leave_room(&self)` (**novo em `vsbl-core`**: sai da sala atual sem encerrar o processo).
- Produces: `Controller::on_link(slug)` → `PendingDialog { kind: Join | StopAndJoin, slug, room_name }` ou nada; `confirm_dialog(accept: bool)`.

- [ ] **Step 1: Testes** (Controller + servidor real): app em `Setup` + link → diálogo `Join`; **Aceitar** entra na sala (peers do servidor mostram o app); **Cancelar** descarta; mesma sala → nenhum diálogo; `Live` + link outra sala → `StopAndJoin`, **Sim** para o share, sai e entra na nova, **Não** mantém share e sala; 5 links em sequência com o diálogo aberto → vale o último; link recebido com a janela minimizada → pedido de `restore_and_focus` registrado (fake de janela); `Session::leave_room` testado contra o servidor (peer some para os outros).
- [ ] **Step 2–4: red/green. Step 5: Commit** `feat(app): vsbl:// confirmation dialog and room switching`.

### Task 10: Caminho de recebimento no motor (viewing: tracks, frames, áudio)

**Files:**
- Create: `desktop-rs/crates/vsbl-rtc/src/viewing.rs`
- Modify: `engine.rs`, `engine_libwebrtc.rs`, `fake.rs`, `hub.rs`, `desktop-rs/crates/vsbl-core/src/session.rs`
- Test: `desktop-rs/crates/vsbl-rtc/tests/viewing.rs`, `desktop-rs/crates/vsbl-core/tests/viewing_session.rs`

**Interfaces:**
- Produces: `pub struct DecodedFrame { pub width: u32, pub height: u32, pub stride: u32, pub rgba: Arc<[u8]>, pub capture_time_ms: Option<i64>, pub rx_time: Instant }`; `pub trait VideoSink: Send + Sync { fn on_frame(&self, peer_id: &str, frame: DecodedFrame); fn on_ended(&self, peer_id: &str); }`; `PeerEvent::RemoteVideo`/`RemoteAudio` e `PeerEngine::set_video_sink(&self, Arc<dyn VideoSink>)`; `Session::viewing_events()` / `Session::set_video_sink(...)`; reprodução do áudio recebido pelo dispositivo padrão com `Session::set_incoming_volume(f32)`.
- Comportamento: quando um peer passa a `sharing` (PeerSharing), o app aceita a oferta dele (papel viewer) e ao `PeerStoppedSharing`/`PeerLeft` fecha e chama `on_ended`; viewing e host coexistem na mesma `Session`.

- [ ] **Step 1: Testes:** `FakeEngine` entrega N frames e `on_frame` os recebe com o `peer_id` certo, `on_ended` ao parar; `Session` + servidor real com um **host Rust headless** (`vsbl-headless`) e o app como viewer: frames 1280×720+ chegam em até 3 s, `capture_time_ms` preenchido quando o host manda; viewer + host simultâneos na mesma sala (o app compartilha e assiste outro host); `PeerStoppedSharing` limpa o tile; app sem `VideoSink` registrado não vaza memória (descarta).
- [ ] **Step 2–4: red/green** (mesmo método de verificação do e2e de Task 13 da Spec A; viewer real via `viewer-e2e.mjs`/Chrome como **host** para provar interoperabilidade com host web). **Step 5: Commit** `feat(rtc): viewing receive path with video sink`.

### Task 11: Grid de viewing na UI

**Files:**
- Create: `desktop-rs/crates/vsbl-app/ui/grid.slint`, `src/{viewing.rs,video_render.rs}`
- Test: `tests/viewing_layout.rs`

**Interfaces:**
- Consumes: `VideoSink`/`DecodedFrame` (Task 10), `viewer_health`.
- Produces: `pub trait VideoRenderer { fn present(&mut self, tile: &str, frame: &DecodedFrame); fn clear(&mut self, tile: &str); }` com implementação `SlintImageRenderer` (caminho A: RGBA → `slint::Image`, no máximo 1 atualização por tick de UI por tile, descartando frames antigos); `pub fn grid_layout(n: usize, w: u32, h: u32) -> Vec<TileRect>` (1→tela cheia, 2→lado a lado, 3–4→2×2, 5–9→3×3; razão 16:9 preservada).

- [ ] **Step 1: Testes puros** de `grid_layout` (N de 0 a 9 e várias proporções de janela; sem tile fora da área); `SlintImageRenderer` descarta frames quando a UI está atrasada (contador de drops) e nunca acumula memória (limite de 1 frame pendente por tile).
- [ ] **Step 2–4: red/green**; verificar manualmente no Windows com 2 hosts headless. **Step 5: Commit** `feat(app): viewing grid`.

### Task 12: Medição do grid (gate do caminho A) — decisão do usuário se falhar

**Files:**
- Create: `tools/baseline/grid-bench.sh`, `docs/superpowers/baselines/grid-a.md`

- [ ] **Step 1:** Subir 4 `vsbl-headless` sintéticos (1080p30) na máquina do usuário contra o servidor local + o app nativo como viewer; medir 3 × 45 s: CPU total dos processos do app (resources.ps1), working set, fps apresentado por tile e frames descartados.
- [ ] **Step 2:** Comparar com o critério (< 25% de 1 núcleo, sem queda de fps) e escrever o veredito em `grid-a.md`.
- [ ] **Step 3: Commit** `docs(baseline): grid viewing measurement`. **Se NÃO passar: PARAR e mostrar `grid-a.md` ao usuário** (decidir B antes de seguir); se passar, o plano continua em A.

### Task 13: Medidor de latência (estimada e medida)

**Files:**
- Create: `desktop-rs/crates/vsbl-core/src/latency.rs`, `desktop-rs/crates/vsbl-app/ui/latency_meter.slint`, `docs/superpowers/baselines/latency-offset.md`
- Modify: `desktop-rs/crates/vsbl-rtc/src/engine_libwebrtc.rs` (envio da extensão de tempo de captura quando o host é o app), `viewing.rs`
- Test: `desktop-rs/crates/vsbl-core/tests/latency.rs`

**Interfaces:**
- Produces: `pub struct LatencySample { pub total_ms: f32, pub kind: LatencyKind /* Estimated | Measured */, pub parts: Option<{rtt, jitter_buffer, decode, render}> }`; `pub struct LatencyWindow` com `push(sample)` e `percentiles() -> (p50, p95, p99)` sobre os últimos 30 s; `pub fn estimate(rtt_ms, jitter_buffer_ms, decode_ms, render_ms) -> f32` (soma/2 do RTT + buffers); `pub fn measured(capture_time_ms, rx_time, clock_offset_ms) -> f32`.

- [ ] **Step 1: Spike de precisão do relógio** (`latency-offset.md`): medir o erro do offset host↔viewer estimado via RTCP na mesma máquina (offset real = 0) e com um atraso simulado assimétrico; registrar ±ms. **Decisão automática:** erro ≤ 5 ms → rótulo "medida"; maior → mantém "estimada" (spec §9b).
- [ ] **Step 2: Testes:** `LatencyWindow` p50/p95/p99 em séries conhecidas, janela de 30 s expira amostras; `estimate` e `measured` com valores fixos; host que não manda tempo de captura (web) → só `Estimated`; host Rust → `Measured` com `capture_time_ms` preenchido (teste de integração com `vsbl-headless`).
- [ ] **Step 3–4: implementar e rodar**; o medidor aparece no view estendido/grid com o rótulo visível e p50/p95/p99. **Step 5: Commit** `feat(app): latency meter (estimated and measured)`.

### Task 14: Instalador NSIS, ponte de migração e auto-update

**Files:**
- Create: `desktop-rs/installer/{vsbl.nsi,build.ps1}`, `desktop-rs/crates/vsbl-app/src/updater.rs`, `desktop-rs/installer/README.md`
- Test: `desktop-rs/crates/vsbl-app/tests/updater.rs` (YAML/versão/sha512 com fixtures), checklist manual em `installer/README.md`

**Interfaces:**
- Produces: `pub struct LatestYml { version, path, sha512, size }`; `pub fn parse_latest_yml(&str) -> Result<LatestYml, UpdateError>`; `pub fn is_newer(current: &str, remote: &str) -> bool`; `pub async fn check_and_download(base_url: &str, current: &str, dest: &Path) -> Result<Option<PathBuf>, UpdateError>` (baixa o `.exe`, confere sha512, nunca executa sem conferir); `pub fn run_installer_and_quit(path: &Path)` (`/S` silencioso).
- Instalador: mesmo `appId`/pasta/atalhos/ícone do Electron, registra `vsbl://`, desinstala/atualiza por cima, **não apaga `%APPDATA%\vsbl`**, publica `latest.yml` compatível com `electron-updater` (campos `version`, `files[].url/sha512/size`, `path`, `sha512`, `releaseDate`).

- [ ] **Step 1: Testes de `updater`:** parse do `latest.yml` real gerado pelo electron-builder (fixture do 0.1.4), `is_newer` (0.1.4 < 0.2.0; igual e menor → false), sha512 incorreto → erro e arquivo removido, rede indisponível → `Ok(None)` sem panic.
- [ ] **Step 2–4:** implementar updater; construir o NSIS; **verificar na máquina do usuário** (com aviso, é a que tem o 0.1.4 instalado): o **Electron 0.1.4 instalado atualiza sozinho** para o novo instalador via `latest.yml` local (servir `latest.yml` + `.exe` por HTTP local e apontar o updater de teste), o token e as prefs sobrevivem, `vsbl://` abre o app novo, o instalador tem <= 40 MB ou o excesso é justificado em `installer/README.md`.
- [ ] **Step 5: Commit** `feat(installer): nsis installer, updater and migration`. Publicar na VPS é uma ação à parte que só acontece com a ordem do usuário (servidor primeiro: deploy do `signaling/` com a tolerância de `peer-left`).

### Task 15: Logs, erros visíveis e checagem de plataforma

**Files:**
- Create: `desktop-rs/crates/vsbl-app/src/{logging.rs,platform_gate.rs}`
- Test: `tests/logging.rs`

**Interfaces:**
- Produces: `pub fn init_logging(dir: &Path) -> LoggingGuard` (arquivo `%APPDATA%\vsbl\logs\vsbl.log`, rotação por tamanho 1 MB × 3, sem crash reporting externo); `pub fn gate_platform() -> Result<(), String>` (build < 20348 → mensagem clara em pt-BR, janela de erro e saída).

- [ ] **Step 1: Testes:** rotação cria `vsbl.log.1` ao passar de 1 MB e mantém no máximo 3; mensagens nunca incluem o token nem a senha da sala (teste de redação sobre uma linha com ambos).
- [ ] **Step 2–4: red/green; Step 5: Commit** `feat(app): rotating logs and platform gate`.

### Task 16: Gate B e revisão final

**Files:**
- Create: `docs/superpowers/baselines/gate-b.md`, `.superpowers/sdd/2026-11-22-native-app/final-review.md`

- [ ] **Step 1: Medições** no app instalado: latência vidro-a-vidro 1080p30/60 (3 × 45 s), CPU/memória em host e em viewing de 1 e 4 streams, tamanho do instalador e instalado, primeiro frame; comparar com o Electron e com o Gate A.
- [ ] **Step 2: Rodadas com perda (2% + 40 ms) e limite de banda** (Clumsy elevado pelo usuário; `tools/baseline/impair-window.ps1`), nos dois papéis; registrar p95/p99 e freezes.
- [ ] **Step 3: Testes manuais** (lista no `gate-b.md`, o usuário confirma): Discord exclude remove o áudio do próprio Discord; sem exclusão há áudio de sistema; link `vsbl://` 20 vezes (app aberto/fechado) sem falha; atualização 0.1.4 → novo preservando token; atalho global; sempre-no-topo; fechar durante share pede confirmação.
- [ ] **Step 4: Revisão final** do branch inteiro (mesmo roteiro da Spec A: `unsafe`/FFI, corridas, vazamentos, falhas engolidas, segurança do updater/link/protocolo); corrigir achados altos/médios; `cargo test --workspace`, `cargo clippy --workspace --all-targets -- -D warnings` limpos no WSL e no Windows (com `libwebrtc`); build de release com VS2022 >= 17.14; revisão de licenças (libwebrtc/FFmpeg H.264, Slint, Opus, OpenH264) registrada.
- [ ] **Step 5: Commit** `docs(baseline): gate B results`. **PARAR e mostrar `gate-b.md` ao usuário.** Publicar o release e remover `desktop/` (Electron) são decisões do usuário.
