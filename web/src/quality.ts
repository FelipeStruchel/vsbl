export interface QualityPreset {
  id: string;
  label: string;
  width: number;
  height: number;
  /** Shown next to the option as a caveat, not a block -- the host can still pick it. */
  warning?: string;
}

export const QUALITY_PRESETS: QualityPreset[] = [
  { id: "360p", label: "360p", width: 640, height: 360 },
  { id: "480p", label: "480p", width: 854, height: 480 },
  { id: "720p", label: "HD (720p)", width: 1280, height: 720 },
  { id: "1080p", label: "Full HD (1080p)", width: 1920, height: 1080 },
  { id: "1440p", label: "Quad HD (1440p)", width: 2560, height: 1440 },
  {
    id: "2160p",
    label: "4K (2160p)",
    width: 3840,
    height: 2160,
    warning: "Muito pesado para a maioria das conexões/CPUs -- use com cautela.",
  },
];

export const DEFAULT_QUALITY_ID = "1080p";

export const FPS_OPTIONS = [15, 30, 45, 60] as const;
export const DEFAULT_FPS = 30;

export function findQualityPreset(id: string): QualityPreset {
  return QUALITY_PRESETS.find((q) => q.id === id) ?? QUALITY_PRESETS.find((q) => q.id === DEFAULT_QUALITY_ID)!;
}
