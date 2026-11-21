# Metas do motor nativo vs. baseline Electron 0.1.4

Estado: **numeros de latencia/CPU ainda nao medidos** (ver `tools/baseline/README.md`).
Medido: instalador Electron 0.1.4 = 72.5 MB (`vsbl Setup 0.1.4.exe`, 76 044 859 bytes).

| Metrica | Meta |
|---|---|
| Latencia p50 / p95 / p99 (1080p30 e 1080p60, limpa e com 2% perda + 40 ms/direcao) | estritamente melhor que o baseline correspondente |
| CPU % do host | nao maior que o baseline |
| Working set | nao maior que o baseline |
| Instalador | <= 40 MB (47% menor que 72.5 MB; ajustar so com dados) |

Os valores absolutos de latencia/CPU entram aqui assim que `electron-0.1.4.json` for preenchido.
