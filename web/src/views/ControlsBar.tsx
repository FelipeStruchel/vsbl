// web/src/views/ControlsBar.tsx
import type { JSX } from "react";

export interface ControlsBarProps {
  isMobile: boolean;
  selfSharing: boolean;
  audioMuted: boolean;
  isFullscreen: boolean;
  onToggleMute: () => void;
  onToggleFullscreen: () => void;
  onShare: () => void;
  onSwitchSource: () => void;
  onStop: () => void;
}

export function ControlsBar({
  isMobile, selfSharing, audioMuted, isFullscreen,
  onToggleMute, onToggleFullscreen, onShare, onSwitchSource, onStop,
}: ControlsBarProps): JSX.Element {
  return (
    <div className="controls-bar">
      <button
        type="button"
        className="controls-bar__btn"
        onClick={onToggleMute}
        aria-label={audioMuted ? "Ativar áudio" : "Silenciar"}
      >
        {audioMuted ? "🔇" : "🔊"}
      </button>
      <button
        type="button"
        className="controls-bar__btn"
        onClick={onToggleFullscreen}
        aria-label={isFullscreen ? "Sair da tela cheia" : "Tela cheia"}
      >
        {isFullscreen ? "🗗" : "⛶"}
      </button>
      {!isMobile && selfSharing && (
        <>
          <button type="button" onClick={onSwitchSource}>Trocar fonte</button>
          <button type="button" className="controls-bar__stop" onClick={onStop}>Parar</button>
        </>
      )}
      {!isMobile && !selfSharing && (
        <button type="button" className="controls-bar__share" onClick={onShare}>Compartilhar</button>
      )}
    </div>
  );
}
