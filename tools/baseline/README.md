# Baseline do Electron 0.1.4 (Fase 0)

Testes: `npm test --prefix tools/baseline` (ou `node --test tools/baseline/*.test.mjs`; em Node 25 passar o diretorio sozinho falha).

## Procedimento (numa sessao Windows real, host e viewer na MESMA maquina)
1. `cd tools/baseline && npm i playwright && npx playwright install chromium` (no Windows).
2. Instalar `desktop/release/vsbl Setup 0.1.4.exe`, abrir o app, criar/entrar numa sala real na VPS.
3. Abrir `latency-host.html` em janela tela-cheia (Edge `--app=file:///.../latency-host.html --start-fullscreen`) e compartilhar essa tela/janela no app, no preset 1080p30 (depois 1080p60).
4. Em outro terminal: `node latency-viewer.mjs https://vmi3248034.contaboserver.net/<sala> --seconds 60 --out lat.json`
   (o strip de 96 px do host cobre ~9% do topo de um frame 1080p; ajuste `--strip-frac`).
5. Em paralelo: `powershell -File resources.ps1 -ProcessName vsbl -Seconds 60 -InstallerPath "desktop\release\vsbl Setup 0.1.4.exe"`.
6. Com perda: terminal **Administrador**, `impair.ps1 -Clumsy <clumsy.exe> -VpsIp <ip> -Action start`, repetir 3-5, depois `-Action stop`.
7. Consolidar em `docs/superpowers/baselines/electron-0.1.4.json` e fixar `targets.md`.

`impair.ps1` e `latency-viewer.mjs` ainda nao foram executados de ponta a ponta.
