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

## Em andamento

- **Spec 2 — Sessão de dispositivo + itens de ciclo de vida** (brainstorm iniciado
  2026-09-23, ainda não escrita). Escopo decidido até agora:
  - **Sessão de dispositivo**: troca o `clientId` local (regenerado a cada abertura do
    app — hoje é uma gambiarra) por um token opaco persistido localmente, validado contra
    um banco de verdade no servidor (Postgres, já cabe na VPS). Sem e-mail/senha — só
    identidade estável por instalação, com espaço pra evoluir pra conta de verdade depois.
  - **Banco substitui o `RoomRegistry` em memória** (`signaling/src/rooms.ts`). Desenhar o
    schema já pensando em múltiplos apresentadores por sala (sala ↔ conjunto de sessões
    com papel de apresentador, não um `hostClientId` único) — mesmo implementando só "um
    apresentador" nessa spec, pra não ter que refazer o schema quando o multi-host chegar.
  - **Sala vazia expira em 5 minutos** (hoje deleta instantaneamente). Não é pra permitir
    "fechar o app e voltar depois" — filosofia é fechar mesmo quando vazia. O único motivo
    do prazo é cobrir o edge-case de todo mundo (host + viewers) cair ao mesmo tempo por
    instabilidade de rede: sem esse respiro, a sala reseta e o reconnect pode reeleger
    host errado (o mesmo tipo de bug que o `clientId` já corrigiu pro caso "só o host
    caiu").
  - **Itens de ciclo de vida do Electron** (independentes do banco, podem andar em
    paralelo): lembrar qualidade/fps/app excluído entre execuções, confirmar antes de
    fechar a janela durante um compartilhamento ativo, atalho global pra parar, sempre-no-
    topo.
  - Ainda falta: aprovar o design em seções, escrever o spec file, revisar, plano de
    implementação.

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

## Depois da spec 2

- **Multi-apresentador — versão permanente/efêmea** (spec própria, ainda sem brainstorm) —
  hoje a spec 2 já entrega uma versão mínima (entrar numa sala existente pelo link vira
  apresentador também, seção 6.5 do spec) — o que falta é a versão "tipo Discord" de
  verdade: alguém que já está na sala como espectador virar apresentador na hora, sem
  precisar reentrar com um link nenhum. No `web/` isso é relativamente barato (reaproveita
  quase todo o código de host já existente, só precisa de um sinal `become-presenter` e o
  botão de compartilhar ficar visível pra qualquer um). No desktop, só faz sentido depois
  do app ganhar modo de espectador (ver "Norte" abaixo) — sem isso, não existe "de onde"
  virar apresentador. Questões que ainda ficam em aberto quando chegar lá: como a UI mostra
  várias streams ao mesmo tempo (grid? uma de cada vez?); impacto no relay de TURN/banda da
  VPS com N streams simultâneas.

## Norte (visão de longo prazo, sem spec ainda)

- **App desktop também funciona como viewer** — centraliza toda a experiência vsbl num app
  só (hoje: desktop compartilha, navegador assiste). Objetivo declarado: "tipo o Discord" —
  um app único pra tudo, não um app de host + um site de viewer.

## Estacionado (sem prazo)

- Addon nativo de áudio em Rust (hoje é C++, ~700 linhas, `desktop/native/`).
- Reescrita da captura sem Chromium (spike com a lib `scap`, avaliado e descartado por
  enquanto — sem suporte a áudio, e trocar o motor inteiro é desproporcional pro ganho).
- Restyle completo do `web/` (hoje só ganhou favicon e os tokens compartilhados na spec 1).
- Áudio quando nenhum app de comunicação está rodando pra excluir (hoje nem tenta).
