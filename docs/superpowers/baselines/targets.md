# Metas do motor nativo vs. baseline Electron 0.1.4

Estado: **limpa medida (1080p30 x1, 1080p60 x3) em 2026-11-21**; rodadas com perda de rede e repeticoes de 1080p30 pendentes (ver `electron-0.1.4.json`).
Medido: instalador Electron 0.1.4 = 72.5 MB (`vsbl Setup 0.1.4.exe`, 76 044 859 bytes).

| Metrica | Meta |
|---|---|
| Latencia p50 / p95 / p99 (1080p30 e 1080p60, limpa e com 2% perda + 40 ms/direcao) | estritamente melhor que o baseline correspondente |
| CPU % do host | nao maior que o baseline |
| Working set | nao maior que o baseline |
| Instalador | <= 40 MB (47% menor que 72.5 MB; ajustar so com dados) |

Os valores absolutos de latencia/CPU entram aqui assim que `electron-0.1.4.json` for preenchido.

## Baseline medido (Electron 0.1.4, rede limpa, via VPS)

| Cenario | Latencia p50 / p95 / p99 (ms) | CPU (% de 1 nucleo) | Working set |
|---|---|---|---|
| 1080p30 (1 rodada) | 133 / 139 / 140 | ~54% | ~597 MB |
| 1080p60 (3 rodadas) | 73-78 / 84-90 / 85-91 | ~70% | ~594 MB |

Referencia do spike `webrtc-rs` (Task 9a): 1080p30 97/115/116 ms e 8,6% de 1 nucleo; 1080p60 85/103/109 ms e 13,6%.
Leitura honesta: o spike ja ganha com folga em CPU; em latencia ganha so a 30 fps (e a rodada de 30 fps do Electron precisa ser repetida) e **perde a 60 fps** (85 vs ~75 ms p50). A meta de latencia "estritamente melhor" ainda nao esta cumprida a 60 fps — ver orcamento de latencia (Task 9c).
