# Gate 1 - captura + encoder (sem rede)

Medido com `vsbl-capture-cli` (build release, `scripts/win-build.sh`), monitor 0, 1920x1080, 8 Mbps,
audio de loopback + Opus ligado, 60 s por cenario. Encoder escolhido: **Hardware**,
`NVIDIA H.264 Encoder MFT [VEN_10DE]` (o MFT `AMDh264Encoder` e descartado com SET_D3D_MANAGER,
fallback para o proximo hardware funciona como projetado). Maquina: 16 CPUs logicas.

## Condicoes de medicao

- PC ociosa (usuario dormindo). Como uma tela estatica nao gera frames novos no Windows Graphics
  Capture, uma janela sintetica maximizada (retangulos/linhas animados, sem conteudo do usuario)
  ficou em primeiro plano durante as corridas para forcar movimento real. Nenhum conteudo de tela
  foi salvo ou logado, so contadores e tempos.
- Latencia = `qpc_now` quando `encode()` retorna a unidade menos `VideoFrame.qpc_us` (timestamp
  de captura do WGC). So conta frames com timestamp NOVO: o pacer reenvia o ultimo frame em tela
  parada e a idade dele cresceria sem significado (primeira versao da CLI, em tela estatica, media
  150-600 ms por esse artefato; descartada). A animacao sintetica entrega ~55 frames novos/s no
  cenario 60 (limite do timer do PowerShell, nao da captura); o restante sao repeticoes do pacer.
- CPU% = tempo de CPU (kernel+user) do processo / tempo de parede. "core" = % de um nucleo;
  "total" = dividido por 16 CPUs logicas (convencao do Gerenciador de Tarefas).
- Segundo 1 de cada corrida e aquecimento (abertura do device/MFT): fps ~45 e p99 ~260 ms. As
  estatisticas abaixo de "estado estavel" usam os segundos 2-60; as medias de fps do run inteiro
  (incluindo o segundo 1) estao na linha "fps sustentado".

## Resultados

| Metrica | 1080p60 | 1080p30 |
|---|---|---|
| fps de captura/encode, run inteiro (60 s) | 59.71 / 59.71 | 29.86 / 29.86 |
| fps sustentado vs alvo | 99.5% | 99.5% |
| fps minimo em qualquer segundo 2-60 | 60.0 | 30.0 |
| erros de encode | 0 | 0 |
| latencia captura->saida do encoder p50 (media/s) | 5.96 ms | 6.20 ms |
| p95 (media/s; max do segundo) | 13.55 ms (14.31) | 14.93 ms (16.22) |
| p99 (media/s; faixa) | 14.14 ms (13.35-15.83) | 15.44 ms (13.43-17.95) |
| CPU do processo, % de 1 nucleo (media) | 18.0 | 10.6 |
| CPU do processo, % total (16 CPUs) | 1.15 | 0.68 |
| bitrate de saida medio | 8009 kbps | 8078 kbps |
| encoder kind | Hardware | Hardware |

Corridas completas por segundo: formato CSV da CLI (`t_s,cap_fps,fresh_fps,enc_fps,lat_p50_ms,...`).

## Criterios

| Criterio | 1080p60 | 1080p30 |
|---|---|---|
| fps sustentado >= 95% do alvo | PASS (99.5%) | PASS (99.5%) |
| kind == Hardware | PASS | PASS |
| p99 captura->encode estavel (registrado) | PASS (13.4-15.8 ms, sem deriva) | PASS (13.4-18.0 ms, sem deriva) |
| CPU <= CPU do host Electron | PENDING-BASELINE | PENDING-BASELINE |

`electron-0.1.4.json` tem tudo `null` exceto `installerMb`, entao nao ha numero de CPU Electron
contra o qual comparar. Nenhum valor foi inventado. Quando o baseline existir, comparar contra
"CPU do processo" acima (e lembrar que o host Electron inclui renderer/GPU process; somar os
processos do app para comparar de forma justa; este numero e so o processo da CLI, sem rede/WebRTC).

## Verificacao do modo exclude de audio (Task 4)

Discord estava rodando (`discord.exe`, raiz pid 21048, achado por `enumerate_processes`).

- `--exclude-app discord` por 20 s, Discord em silencio e nada mais tocando: 0 callbacks de audio
  com amplitude nao-zero (pico 0.0000), pacotes Opus fluindo normalmente (~50/s). Sem exclude
  (sistema inteiro, excluindo so o proprio processo) houve amplitude nao-zero o tempo todo
  (pico ~0.002-0.016; ruido de fundo/audio ambiente).
- Controle positivo: `--exclude-app discord` por 12 s enquanto um processo nao-Discord
  (PowerShell `SoundPlayer`) tocava um som do Windows: **frames com amplitude nao-zero chegaram
  (pico 0.0362)**. Logo o modo exclude entrega conteudo de outros apps e nao e apenas silencio.
- NAO verificado: que o audio do proprio Discord e de fato removido (Discord estava mudo, nao
  havia como tocar audio dentro dele sem interferir no usuario). Fica como teste manual: tocar
  audio no Discord com `--exclude-app discord` e confirmar silencio.

## Veredito

Criterios absolutos: todos PASS. Criterio relativo de CPU: PENDING-BASELINE.
