// web/src/views/ShareSetupGate.tsx
import { useState, type JSX } from "react";
import { QUALITY_PRESETS, DEFAULT_QUALITY_ID, FPS_OPTIONS, DEFAULT_FPS, findQualityPreset } from "../quality.js";
import type { QualityPreset } from "../quality.js";

export interface ShareSetupGateProps {
  onStart: (quality: QualityPreset, fps: number) => void;
  onCancel?: () => void;
}

export function ShareSetupGate({ onStart, onCancel }: ShareSetupGateProps): JSX.Element {
  const [qualityId, setQualityId] = useState(DEFAULT_QUALITY_ID);
  const [fps, setFps] = useState(DEFAULT_FPS);
  const preset = findQualityPreset(qualityId);

  return (
    <section className="share-setup-gate">
      <p>Configurar compartilhamento</p>
      <div className="share-setup-gate__row">
        <label htmlFor="quality-select">
          Qualidade
          <select id="quality-select" value={qualityId} onChange={(e) => setQualityId(e.target.value)}>
            {QUALITY_PRESETS.map((q) => (
              <option key={q.id} value={q.id}>{q.label}</option>
            ))}
          </select>
        </label>
        <label htmlFor="fps-select">
          Taxa de quadros
          <select id="fps-select" value={fps} onChange={(e) => setFps(Number(e.target.value))}>
            {FPS_OPTIONS.map((f) => (
              <option key={f} value={f}>{f} fps</option>
            ))}
          </select>
        </label>
      </div>
      {preset.warning && <p className="share-setup-gate__warning">{preset.warning}</p>}
      <div className="share-setup-gate__actions">
        {onCancel && <button type="button" onClick={onCancel}>Cancelar</button>}
        <button type="button" className="share-setup-gate__start" onClick={() => onStart(preset, fps)}>
          Iniciar compartilhamento
        </button>
      </div>
    </section>
  );
}
