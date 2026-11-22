// Prints web/src/quality.ts exports as JSON (the fixture vsbl-core's quality test compares against).
// Needs Node >= 22.18 (native TypeScript type stripping). Regenerate the fixture with:
//   node desktop-rs/scripts/gen-quality-json.mjs > desktop-rs/crates/vsbl-core/tests/fixtures/quality.json
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const q = await import(pathToFileURL(resolve(here, "../../web/src/quality.ts")).href);
const out = {
  presets: q.QUALITY_PRESETS.map((p) => ({
    id: p.id,
    label: p.label,
    width: p.width,
    height: p.height,
    warning: p.warning ?? null,
  })),
  default_quality_id: q.DEFAULT_QUALITY_ID,
  fps_options: [...q.FPS_OPTIONS],
  default_fps: q.DEFAULT_FPS,
};
process.stdout.write(JSON.stringify(out, null, 2) + "\n");
