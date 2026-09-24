# Roadmap — vsbl

Documento vivo. Atualizado conforme specs fecham e novas ideias entram. Detalhe de
implementação de cada item fica no próprio spec (`docs/superpowers/specs/`), não aqui —
isso aqui é só "onde estamos e pra onde vamos", pra sobreviver a reinícios de sessão.

## Feito

- **MVP P2P** (2026-09-01) — host + viewers no navegador, sinalização + TURN na VPS,
  mídia direta entre peers. `docs/superpowers/specs/2026-09-01-p2p-screen-sharing-design.md`.
- **App desktop nativo** (Windows, Electron) — captura de tela + áudio do sistema via
  WASAPI com exclusão de processo, reaproveitando a camada de sinalização/WebRTC do web.
- **Reconexão** (2026-09-22) — `clientId` estável por instância do `Signaling` faz o host
  recuperar o papel de host ao reconectar (antes, reeleição por ordem de chegada podia
  trocar o host à toa). `RetryScheduler` com backoff substitui o retry de uma tentativa só,
  compartilhado entre web e desktop.
- **Redesign do player (web)** — fullscreen não vaza mais controles nativos do `<video>`
  (aplica no container, não no elemento); barra de status tipo "tally light" em vez de
  overlay de player sob demanda.
- **Auto-update do desktop** — `electron-updater` + provider genérico self-hosted, mesma
  infra que já serve o instalador (`/download/`). Primeiro deploy com isso ativo foi
  2026-09-23.
- **Spec 1 — Revamp de identidade** (2026-09-21/23) — "cada sala tem uma cor" (paleta,
  ícone, tokens compartilhados), app desktop reescrito em React com 3 modos de janela,
  fluxo "Ir ao vivo" transacional, painel ao vivo (conexão/saúde por espectador/áudio).
  23 tasks + 1 rodada de fix pela revisão final. Deployado em produção 2026-09-23.
  `docs/superpowers/specs/2026-09-21-desktop-identity-revamp-design.md`.
- **Spec 2 — Sessão de dispositivo + itens de ciclo de vida** (2026-09-23) — `RoomRegistry`
  em memória virou Postgres-backed (`sessions`/`rooms`/`room_presenters`); token de
  dispositivo persistido (`userData/session.json`) substitui o `clientId` regenerado a
  cada abertura do app; sala vazia sobrevive 5 minutos (reaper) em vez de morrer na hora;
  itens de ciclo de vida do Electron (prefs lembradas, confirmar antes de fechar durante
  compartilhamento ativo, atalho global `Ctrl+Alt+Shift+P`, sempre-no-topo); desktop ganhou
  "Entrar com um link" — junta uma sala já existente como apresentador adicional (versão
  mínima do multi-apresentador, ver "Depois da spec 2" abaixo pra versão permanente). 13
  tasks + 1 rodada de fix pela revisão final (2 Important: handlers do signaling sem
  try/catch podiam derrubar o processo inteiro num erro transitório de banco; join por
  link falhava silenciosamente virando sala nova em vez de erro num typo). Ainda não
  deployado em produção — falta subir o Postgres na VPS (`docker compose up -d --build`
  já aplica o schema sozinho no boot). `docs/superpowers/specs/2026-09-23-session-lifecycle-design.md`,
  `docs/superpowers/plans/2026-09-23-session-lifecycle.md`.

- **Spec 3 — App desktop como participante completo** (2026-09-23) — papel fixo de
  host/apresentador removido, virou sinal vivo `start-sharing`/`stop-sharing` que qualquer
  peer conectado liga/desliga a qualquer momento; desktop ganha um grid (modo expandido)
  pra ver todo mundo compartilhando, modo compacto preservado como opção deliberadamente
  mínima; username por sessão editável; deep link (`vsbl://`) registrado no Windows, com
  fallback visível na página de sala do `web/`. No `web/`, o fluxo de host existente foi
  rewired pro sinal novo sem mudar UX, e o viewer passou a lidar com apresentadores
  aparecendo/sumindo dinamicamente — só o botão de "virar apresentador no meio da sessão"
  ficou de fora, movido pro restyle (ver "Em andamento" abaixo).
  `docs/superpowers/specs/2026-09-23-desktop-full-participant-design.md`,
  `docs/superpowers/plans/2026-09-23-desktop-full-participant.md`.

## Em andamento

- **Restyle do `web/`** (implementado 2026-09-23/24, falta só a verificação manual) —
  migração completa de `web/` pra React 19 (mesma versão do desktop), identidade visual
  completa (tokens, Rubik, cores por sala) alcançando landing/gate/sala ao vivo, layout da
  sala em grid tela cheia + barra de controles flutuante (não o painel de duas colunas do
  desktop), responsivo com mobile tratado como viewer-only por design (compartilhar tela
  em navegador mobile não é confiável — decisão definitiva, não adiamento). Inclui a peça
  que a spec 3 deixou de fora: botão "Compartilhar" pra quem entrou só assistindo virar
  apresentador, reaproveitando o mesmo gate de qualidade/fps de quem cria a sala. 12 tasks
  via subagentes + revisão final (achou e corrigiu 1 bug Critical antes de fechar: estado
  da sala não resetava ao trocar de sala na mesma aba pelo botão voltar). 107 testes,
  `tsc`/`build` limpos. Falta rodar a checklist manual da Task 13 (prompt real de
  compartilhar tela, resize de navegador de verdade, dispositivo mobile real — coisas que
  teste automatizado não alcança) antes de considerar pronto pra deploy.
  `docs/superpowers/specs/2026-09-23-web-frontend-restyle-design.md`,
  `docs/superpowers/plans/2026-09-23-web-frontend-restyle.md`.

## Investigação aberta (não é spec, é bug)

- **Reconexão real em rede instável, viewer não recupera o stream.** Testado no Windows
  2026-09-22: host caiu e voltou (rede real, Wi-Fi), o próprio host mostrou "no ar" de
  novo corretamente, mas o viewer (rede separada, nunca desconectou) não recebeu o stream
  de volta. Evidência coletada: logs do Electron mostraram falha de resolução de DNS pro
  hostname do servidor de sinalização por mais de 70 segundos após a rede "voltar" —
  suspeita de cache negativo de DNS do Windows, não bug no código de reconexão. Também
  confirmado que NÃO é o cenário "servidor reatribui o host" (viewer nunca desconectou, `hostClientId` nunca reseta nesse caso — ver spec 1 e a lógica em `rooms.ts`). Próximo
  passo sugerido: log de uma linha expondo `isHost` a cada `room-joined` (pra tirar a
  dúvida "o host realmente continuou host?" da equação), e testar `ipconfig /flushdns`
  pra confirmar ou descartar a hipótese de DNS.

## Depois da spec 3

- **Expulsar alguém da sala** — a spec 3 já prepara o terreno (`rooms.owner_session_id`),
  mas a ação em si fica de fora por enquanto.
- **Deep link em outras plataformas** — spec 3 cobre só Windows (única plataforma do app
  hoje).

## Estacionado (sem prazo)

- Addon nativo de áudio em Rust (hoje é C++, ~700 linhas, `desktop/native/`).
- Reescrita da captura sem Chromium (spike com a lib `scap`, avaliado e descartado por
  enquanto — sem suporte a áudio, e trocar o motor inteiro é desproporcional pro ganho).
- Áudio quando nenhum app de comunicação está rodando pra excluir (hoje nem tenta).
