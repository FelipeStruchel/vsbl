// desktop/renderer/views/AudioMeter.tsx
import { useEffect, useRef } from "react";
import { levelToSegments } from "../lib/audio-level.js";
import type { AudioLevel } from "../lib/audio-level.js";
import type { AudioState } from "../state/store.js";

const SEGMENT_COUNT = 5;
const METER_FRAME_MS = 33; // ~30fps cap, spec §4.6/§5.3

export function AudioMeter({
  audio,
  levelRef,
  onToggleMute,
}: {
  audio: AudioState;
  levelRef: { current: AudioLevel };
  onToggleMute: () => void;
}): JSX.Element {
  const barsRef = useRef<HTMLDivElement>(null);
  const active = audio.status === "on" || audio.status === "muted";

  useEffect(() => {
    if (!active) return;
    let raf = 0;
    let lastFrame = 0;
    const tick = (now: number): void => {
      if (now - lastFrame >= METER_FRAME_MS) {
        lastFrame = now;
        const segments = levelToSegments(levelRef.current.fraction, SEGMENT_COUNT);
        const bars = barsRef.current?.children;
        if (bars) {
          for (let i = 0; i < bars.length; i++) {
            (bars[i] as HTMLElement).classList.toggle("on", i < segments);
          }
        }
      }
      raf = requestAnimationFrame(tick);
    };
    const start = (): void => {
      if (!raf) raf = requestAnimationFrame(tick);
    };
    const stop = (): void => {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };
    start();
    const unsubscribe = window.vsblDesktop.onVisibilityChange((visible) => {
      if (visible) start();
      else stop();
    });
    return () => {
      stop();
      unsubscribe();
    };
  }, [active, levelRef]);

  if (audio.status === "unavailable") {
    return (
      <span className="audio-meter audio-meter--unavailable">
        áudio: {audio.reason === "capture-failed" ? "falha na captura" : "nenhum app selecionado"}
      </span>
    );
  }

  return (
    <div className="audio-meter">
      <button
        type="button"
        className="audio-meter__mute"
        onClick={onToggleMute}
        aria-pressed={audio.status === "muted"}
        aria-label={audio.status === "muted" ? "ativar áudio" : "silenciar áudio"}
      >
        {audio.status === "muted" ? "🔇" : "🔊"}
      </button>
      <div className="audio-meter__bars" ref={barsRef}>
        {Array.from({ length: SEGMENT_COUNT }, (_, i) => (
          <span key={i} className="audio-meter__bar" />
        ))}
      </div>
    </div>
  );
}
