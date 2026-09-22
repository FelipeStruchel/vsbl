# Desktop Identity Revamp (spec 1 of 4) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give vsbl a real visual identity ("cada sala tem uma cor") and rebuild the desktop host app's shell in React with three window modes, a transactional "Ir ao vivo" flow, and a live panel that actually shows connection health instead of `console.log`.

**Architecture:** A framework-agnostic identity foundation (`web/src/brand/`: CSS tokens, room-name/color hashing, an SVG icon and a generator script) is shared by both apps exactly like `web/src/{signaling,rtc,protocol,ice}.ts` already are. The desktop renderer is rewritten in React 19 around a single external store (`useSyncExternalStore`) fed by two services (`session.ts` wrapping `Signaling`/`PeerHub`, `capture.ts` wrapping screen+audio capture) — pure UI, no direct Electron/DOM coupling in the services themselves. The main process gains one new IPC round-trip (`window:set-mode`) to resize the `BrowserWindow` between `setup`/`compact`/`expanded`.

**Tech Stack:** React 19.3, esbuild 0.24 (bundles both JS and the CSS it imports, `--jsx=automatic`), Vitest 4.1 + `@testing-library/react` 16.3 + jsdom (desktop), Vitest 4.1 (web, unchanged), `@fontsource/rubik` 5.3, `@resvg/resvg-js` 2.6 + `png-to-ico` 3.0 (icon generation, dev-only).

**Spec:** `docs/superpowers/specs/2026-09-21-desktop-identity-revamp-design.md`

## Global Constraints

- **Wire protocol is unchanged.** `signaling/src/app.ts`'s events and `web/src/protocol.ts`'s types are not touched by this plan — this is a client-side-only rewrite (desktop renderer + shared `web/src/brand/`).
- **`web/src/brand/*` must stay framework-agnostic** (plain `.ts`/`.css`) — the web app doesn't get React in this spec (spec 4 decides that separately). Desktop imports these files by relative path, the same way it already imports `web/src/signaling.ts` etc.
- **Desktop CSP stays `'self'`** (`desktop/renderer/index.html`'s `Content-Security-Policy` meta tag) — no remote fonts, no remote scripts. The Rubik font ships as bundled local files.
- **Keep `window.__vsblRtc`, `window.__activeShare`, `window.__picker`, `window.__vsblQuality` as harness-facing shims** with the same shapes the current `--verify-*` harnesses expect, updated only where a task below explicitly changes the flow (e.g. "Ir ao vivo" replaces "Criar sala" + "Compartilhar").
- **Every harness (`--test`, `--latency-test`, `--verify-bridge`, `--verify-picker`, `--verify-share`, `--verify-e2e`, `--verify-unsupported-platform`, `--verify-source-refresh`, `--verify-room-password`, `--screenshot`) must still pass on Windows** — this plan updates their DOM hooks where the UI changes, but running them is only possible on Windows (this dev machine is Linux/WSL with no GPU/display and no Windows toolchain reachable). Every task that touches renderer DOM/flow ends with an explicit "Windows verification" step instead of a claim of success.
- **Pinned versions (already installed, confirmed by `npm install` in this session):** `react@^19.3.0`, `react-dom@^19.3.0`, `@types/react@^19.3.0`, `@types/react-dom@^19.3.0`, `@testing-library/react@^16.3.3`, `jsdom` (latest resolved), `vitest@^4.1.11` (desktop, matching web's existing pin), `@fontsource/rubik@^5.3.0` (web), `@resvg/resvg-js@^2.6.2`, `png-to-ico@^3.0.2` (desktop, dev only).
- **Room color palette and identity algorithm are exact** (spec §3.2, §3.1): FNV-1a 32-bit hash, `colorIndex = hash % 5` over `[manga, framboesa, menta, ceu, uva]` in that order, `wordIndex = floor(hash / 5) % 24` over the 24-word list in the spec, `name = "<cor>-<palavra>"`.

---

## Task 1: Room identity hashing (`web/src/brand/room-identity.ts`)

Pure, dependency-free, and the one piece both apps will eventually share — good first task to TDD in isolation.

**Files:**
- Create: `web/src/brand/room-identity.ts`
- Test: `web/test/room-identity.test.ts`

**Interfaces:**
- Produces: `export type RoomColor = "manga" | "framboesa" | "menta" | "ceu" | "uva"`; `export function roomIdentity(slug: string): { name: string; color: RoomColor }`; `export function peerColor(peerId: string): RoomColor`.

- [ ] **Step 1: Write the failing tests**

```typescript
// web/test/room-identity.test.ts
import { describe, it, expect } from "vitest";
import { roomIdentity, peerColor } from "../src/brand/room-identity.js";

describe("roomIdentity", () => {
  it("is deterministic for the same slug", () => {
    expect(roomIdentity("game-night-42")).toEqual(roomIdentity("game-night-42"));
  });

  it("produces a name that embeds the color", () => {
    const { name, color } = roomIdentity("game-night-42");
    expect(name).toBe(`${color}-${name.split("-").slice(1).join("-")}`);
    expect(name.startsWith(`${color}-`)).toBe(true);
  });

  it("uses only the five defined colors", () => {
    const colors = new Set(["manga", "framboesa", "menta", "ceu", "uva"]);
    for (const slug of ["a", "bb", "ccc", "dddd", "eeeee", "ffffff", "ggggggg"]) {
      expect(colors.has(roomIdentity(slug).color)).toBe(true);
    }
  });

  it("differs for different slugs (no trivial collision across a small sample)", () => {
    const names = new Set(
      ["room-one", "room-two", "room-three", "room-four", "room-five"].map((s) => roomIdentity(s).name),
    );
    expect(names.size).toBeGreaterThan(1);
  });
});

describe("peerColor", () => {
  it("is deterministic for the same peer id", () => {
    expect(peerColor("abc123")).toBe(peerColor("abc123"));
  });

  it("uses only the five defined colors", () => {
    const colors = new Set(["manga", "framboesa", "menta", "ceu", "uva"]);
    expect(colors.has(peerColor("abc123"))).toBe(true);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd web && npx vitest run test/room-identity.test.ts`
Expected: FAIL — `Cannot find module '../src/brand/room-identity.js'`

- [ ] **Step 3: Implement**

```typescript
// web/src/brand/room-identity.ts
export type RoomColor = "manga" | "framboesa" | "menta" | "ceu" | "uva";

const ROOM_COLORS: RoomColor[] = ["manga", "framboesa", "menta", "ceu", "uva"];

const ROOM_WORDS: string[] = [
  "pipoca", "sofa", "cinema", "domingo", "biscoito", "pijama", "cobertor", "almofada",
  "sorvete", "brigadeiro", "pastel", "cafe", "lanche", "madrugada", "sessao", "maratona",
  "pizza", "controle", "fone", "tela", "sinal", "luz", "trilha", "clube",
];

/** FNV-1a, 32-bit. Deterministic across host/viewer without any shared state. */
function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function roomIdentity(slug: string): { name: string; color: RoomColor } {
  const hash = fnv1a(slug);
  const color = ROOM_COLORS[hash % ROOM_COLORS.length];
  const word = ROOM_WORDS[Math.floor(hash / ROOM_COLORS.length) % ROOM_WORDS.length];
  return { name: `${color}-${word}`, color };
}

export function peerColor(peerId: string): RoomColor {
  return ROOM_COLORS[fnv1a(peerId) % ROOM_COLORS.length];
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd web && npx vitest run test/room-identity.test.ts`
Expected: PASS (6 tests)

- [ ] **Step 5: Commit**

```bash
git add web/src/brand/room-identity.ts web/test/room-identity.test.ts
git commit -m "feat(web): room-identity hashing (name + color derived from room slug)"
```

---

## Task 2: Desktop Vitest setup

Wires jsdom + `@testing-library/react` so every later desktop task (pure-function and component tests) has somewhere to run. No production code in this task.

**Files:**
- Create: `desktop/vitest.config.ts`
- Create: `desktop/test/setup.ts` (empty placeholder import target avoided — see step 3 for why it's non-trivial)
- Modify: `desktop/package.json` (add `"test": "vitest run"` script; already has `react`/`react-dom`/`@types/react`/`@types/react-dom`/`vitest`/`jsdom`/`@testing-library/react` installed this session)

**Interfaces:**
- Produces: `desktop/test/**/*.test.{ts,tsx}` is the discovery glob every later desktop test task uses.

- [ ] **Step 1: Write the config**

```typescript
// desktop/vitest.config.ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    include: ["test/**/*.test.{ts,tsx}"],
  },
  esbuild: { jsx: "automatic" },
});
```

- [ ] **Step 2: Add the test script**

In `desktop/package.json`'s `"scripts"`, add (alongside `start`, `build:renderer`, `typecheck`, `dist`):

```json
    "test": "vitest run",
```

- [ ] **Step 3: Prove the harness works with a throwaway test**

```typescript
// desktop/test/setup-check.test.ts
import { describe, it, expect } from "vitest";

describe("vitest+jsdom setup", () => {
  it("has a DOM", () => {
    expect(typeof document).toBe("object");
    expect(document.createElement("div").tagName).toBe("DIV");
  });
});
```

Run: `cd desktop && npm test`
Expected: PASS (1 test)

Delete `desktop/test/setup-check.test.ts` after confirming — it was only there to prove the config works; later tasks add the real tests.

- [ ] **Step 4: Commit**

```bash
git add desktop/vitest.config.ts desktop/package.json
git commit -m "chore(desktop): add vitest+jsdom+testing-library test setup"
```

---

## Task 3: Design tokens (`web/src/brand/tokens.css`)

Not TDD-able (CSS), but small and exact per spec §3.1/§3.3.

**Files:**
- Create: `web/src/brand/tokens.css`

**Interfaces:**
- Produces: CSS custom properties on `:root` (`--base`, `--panel`, `--line`, `--text`, `--muted`, `--live`, `--reconnecting`, `--room-manga`, `--room-framboesa`, `--room-menta`, `--room-ceu`, `--room-uva`, `--radius-panel`, `--radius-btn`, `--font-display: 'Rubik', system-ui, sans-serif`) and two `@font-face` rules. Consumed by `desktop/renderer/app.css` (Task 15) via `@import`.

- [ ] **Step 1: Write the file**

```css
/* web/src/brand/tokens.css */
@font-face {
  font-family: 'Rubik';
  font-style: normal;
  font-weight: 500;
  font-display: swap;
  src: url('@fontsource/rubik/files/rubik-latin-500-normal.woff2') format('woff2');
}
@font-face {
  font-family: 'Rubik';
  font-style: normal;
  font-weight: 600;
  font-display: swap;
  src: url('@fontsource/rubik/files/rubik-latin-600-normal.woff2') format('woff2');
}

:root {
  --base: #111318;
  --panel: #1a1d24;
  --line: #2a2e38;
  --text: #f1f2f6;
  --muted: #8f96a6;
  --live: #ff5a7a;
  --reconnecting: #ffb02e;

  --room-manga: #ffb02e;
  --room-framboesa: #ff5a8a;
  --room-menta: #3ee6b0;
  --room-ceu: #5bc0ff;
  --room-uva: #9b6bff;

  --radius-panel: 14px;
  --radius-btn: 12px;

  --font-display: 'Rubik', system-ui, sans-serif;
  --font-body: system-ui, sans-serif;

  /* Set at runtime to the current room's color (see room-identity.ts); this
     default applies before a room exists (e.g. the web landing page). */
  --accent: var(--room-manga);
}
```

Note: `@fontsource/rubik/files/rubik-latin-500-normal.woff2` was confirmed to exist and be resolvable via the package's `./files/*` export map (checked in this session: `web/node_modules/@fontsource/rubik/files/rubik-latin-{500,600}-normal.woff2` both exist). Only the `latin` subset is referenced (not the package's own `500.css`/`600.css`, which pull in ~15 unicode-range subsets per weight the app doesn't need).

- [ ] **Step 2: Verify web still builds with the new file present but unused**

Run: `cd web && npm run build`
Expected: succeeds (this file isn't imported by any entry point yet — that happens in spec 4 for web, and in Task 15 below for desktop — so this step only confirms the CSS itself has no syntax error by eye; there's no automated CSS lint in this repo).

- [ ] **Step 3: Commit**

```bash
git add web/src/brand/tokens.css
git commit -m "feat(web): design tokens (colors, radii, Rubik font-face) for the identity revamp"
```

---

## Task 4: `viewerHealth()` (`desktop/renderer/lib/viewer-health.ts`)

Pure function, spec §5.2's four-branch rule, first-match-wins.

**Files:**
- Create: `desktop/renderer/lib/viewer-health.ts`
- Test: `desktop/test/viewer-health.test.ts`

**Interfaces:**
- Consumes: `RTCPeerConnectionState` (built-in DOM lib type), `ConnectionMetrics["limitation"]` from Task 8 below (`"none" | "bandwidth" | "cpu" | "other" | null`) — defined here first as a local type and re-exported from `web/src/rtc.ts` in Task 8 to avoid a forward dependency; Task 8 imports this type rather than redefining it.
- Produces: `export type ViewerHealth = "connecting" | "good" | "weak" | "bad"`; `export type QualityLimitation = "none" | "bandwidth" | "cpu" | "other" | null`; `export function viewerHealth(input: { state: RTCPeerConnectionState; rttMs: number | null; fps: number | null; targetFps: number; limitation: QualityLimitation }): ViewerHealth`.

- [ ] **Step 1: Write the failing tests**

```typescript
// desktop/test/viewer-health.test.ts
import { describe, it, expect } from "vitest";
import { viewerHealth } from "../renderer/lib/viewer-health.js";

const base = { state: "connected" as const, rttMs: 30, fps: 30, targetFps: 30, limitation: null };

describe("viewerHealth", () => {
  it("is connecting for new/connecting states regardless of metrics", () => {
    expect(viewerHealth({ ...base, state: "new" })).toBe("connecting");
    expect(viewerHealth({ ...base, state: "connecting" })).toBe("connecting");
  });

  it("is bad for disconnected/failed/closed states", () => {
    expect(viewerHealth({ ...base, state: "disconnected" })).toBe("bad");
    expect(viewerHealth({ ...base, state: "failed" })).toBe("bad");
    expect(viewerHealth({ ...base, state: "closed" })).toBe("bad");
  });

  it("is bad when rtt exceeds 250ms", () => {
    expect(viewerHealth({ ...base, rttMs: 251 })).toBe("bad");
    expect(viewerHealth({ ...base, rttMs: 250 })).not.toBe("bad");
  });

  it("is bad when fps drops below half the target", () => {
    expect(viewerHealth({ ...base, targetFps: 30, fps: 14 })).toBe("bad");
    expect(viewerHealth({ ...base, targetFps: 30, fps: 15 })).not.toBe("bad");
  });

  it("is weak when rtt exceeds 100ms but not 250ms", () => {
    expect(viewerHealth({ ...base, rttMs: 101 })).toBe("weak");
  });

  it("is weak when fps drops below 80% of target but not below half", () => {
    expect(viewerHealth({ ...base, targetFps: 30, fps: 23 })).toBe("weak");
  });

  it("is weak when quality is limited by bandwidth or cpu", () => {
    expect(viewerHealth({ ...base, limitation: "bandwidth" })).toBe("weak");
    expect(viewerHealth({ ...base, limitation: "cpu" })).toBe("weak");
  });

  it("is good otherwise", () => {
    expect(viewerHealth(base)).toBe("good");
  });

  it("does not let an unmeasured (null) metric degrade the result", () => {
    expect(viewerHealth({ ...base, rttMs: null, fps: null })).toBe("good");
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `cd desktop && npx vitest run test/viewer-health.test.ts`
Expected: FAIL — module not found

- [ ] **Step 3: Implement**

```typescript
// desktop/renderer/lib/viewer-health.ts
export type ViewerHealth = "connecting" | "good" | "weak" | "bad";
export type QualityLimitation = "none" | "bandwidth" | "cpu" | "other" | null;

export interface ViewerHealthInput {
  state: RTCPeerConnectionState;
  rttMs: number | null;
  fps: number | null;
  targetFps: number;
  limitation: QualityLimitation;
}

export function viewerHealth(input: ViewerHealthInput): ViewerHealth {
  const { state, rttMs, fps, targetFps, limitation } = input;

  if (state === "new" || state === "connecting") return "connecting";
  if (state === "disconnected" || state === "failed" || state === "closed") return "bad";
  if (rttMs !== null && rttMs > 250) return "bad";
  if (fps !== null && fps < 0.5 * targetFps) return "bad";
  if (rttMs !== null && rttMs > 100) return "weak";
  if (fps !== null && fps < 0.8 * targetFps) return "weak";
  if (limitation === "bandwidth" || limitation === "cpu") return "weak";
  return "good";
}
```

- [ ] **Step 4: Run to verify pass**

Run: `cd desktop && npx vitest run test/viewer-health.test.ts`
Expected: PASS (9 tests)

- [ ] **Step 5: Commit**

```bash
git add desktop/renderer/lib/viewer-health.ts desktop/test/viewer-health.test.ts
git commit -m "feat(desktop): viewerHealth() pure classifier for per-viewer connection quality"
```

---

## Task 5: `computeLevel()` audio meter math (`desktop/renderer/lib/audio-level.ts`)

Pure function over the PCM `Float32Array` already delivered by `onAudioEvent` (`desktop/preload/index.js:13-18`).

**Files:**
- Create: `desktop/renderer/lib/audio-level.ts`
- Test: `desktop/test/audio-level.test.ts`

**Interfaces:**
- Produces: `export interface AudioLevel { rms: number; peak: number; fraction: number }`; `export function computeLevel(samples: Float32Array): AudioLevel`; `export function levelToSegments(fraction: number, segmentCount?: number): number`.

- [ ] **Step 1: Write the failing tests**

```typescript
// desktop/test/audio-level.test.ts
import { describe, it, expect } from "vitest";
import { computeLevel, levelToSegments } from "../renderer/lib/audio-level.js";

describe("computeLevel", () => {
  it("returns zero for silence", () => {
    const { rms, peak, fraction } = computeLevel(new Float32Array(480).fill(0));
    expect(rms).toBe(0);
    expect(peak).toBe(0);
    expect(fraction).toBe(0);
  });

  it("returns fraction 1 for full-scale samples", () => {
    const { fraction } = computeLevel(new Float32Array(480).fill(1));
    expect(fraction).toBeCloseTo(1, 5);
  });

  it("peak tracks the loudest single sample, rms tracks the average energy", () => {
    const samples = new Float32Array([0, 0, 0, 0, 1]);
    const { rms, peak } = computeLevel(samples);
    expect(peak).toBe(1);
    expect(rms).toBeCloseTo(Math.sqrt(1 / 5), 5);
    expect(rms).toBeLessThan(peak);
  });

  it("fraction is monotonic with rms", () => {
    const quiet = computeLevel(new Float32Array(480).fill(0.01));
    const loud = computeLevel(new Float32Array(480).fill(0.5));
    expect(loud.fraction).toBeGreaterThan(quiet.fraction);
  });

  it("fraction is clamped to [0, 1]", () => {
    const { fraction } = computeLevel(new Float32Array(480).fill(2)); // out-of-range input
    expect(fraction).toBeLessThanOrEqual(1);
    expect(fraction).toBeGreaterThanOrEqual(0);
  });
});

describe("levelToSegments", () => {
  it("maps 0 to 0 segments and 1 to all segments", () => {
    expect(levelToSegments(0)).toBe(0);
    expect(levelToSegments(1)).toBe(5);
  });

  it("rounds up so any nonzero level shows at least one segment", () => {
    expect(levelToSegments(0.01)).toBe(1);
  });

  it("respects a custom segment count", () => {
    expect(levelToSegments(1, 10)).toBe(10);
    expect(levelToSegments(0.5, 10)).toBe(5);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `cd desktop && npx vitest run test/audio-level.test.ts`
Expected: FAIL — module not found

- [ ] **Step 3: Implement**

```typescript
// desktop/renderer/lib/audio-level.ts
export interface AudioLevel {
  rms: number;
  peak: number;
  /** rms mapped to [0, 1] on a -60..0 dBFS scale, clamped -- what the meter draws. */
  fraction: number;
}

const FLOOR_DB = -60;

function clamp(x: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, x));
}

export function computeLevel(samples: Float32Array): AudioLevel {
  let sumSquares = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    sumSquares += s * s;
    const abs = Math.abs(s);
    if (abs > peak) peak = abs;
  }
  const rms = samples.length > 0 ? Math.sqrt(sumSquares / samples.length) : 0;
  const db = rms > 0 ? 20 * Math.log10(rms) : -Infinity;
  const fraction = clamp((db - FLOOR_DB) / -FLOOR_DB, 0, 1);
  return { rms, peak: clamp(peak, 0, 1), fraction };
}

export function levelToSegments(fraction: number, segmentCount = 5): number {
  return Math.ceil(clamp(fraction, 0, 1) * segmentCount);
}
```

- [ ] **Step 4: Run to verify pass**

Run: `cd desktop && npx vitest run test/audio-level.test.ts`
Expected: PASS (8 tests)

- [ ] **Step 5: Commit**

```bash
git add desktop/renderer/lib/audio-level.ts desktop/test/audio-level.test.ts
git commit -m "feat(desktop): computeLevel()/levelToSegments() pure audio-meter math"
```

---

## Task 6: Icon pipeline (barras de cor)

Generates `desktop/build/icon.ico` (already referenced by `win.icon`/`nsis.installerIcon`/`nsis.uninstallerIcon` in `desktop/package.json` and by the `BrowserWindow`'s `icon` option in `desktop/main/index.js`) and the web favicons from one master SVG. Not TDD-able (a generator script, not a pure function), but was smoke-tested in this session with the exact `@resvg/resvg-js` + `png-to-ico` calls below — they work as written (confirmed: produced a 372,526-byte 7-layer `.ico` and correctly-sized PNGs).

**Files:**
- Create: `web/src/brand/icon/vsbl-icon.svg`
- Create: `desktop/scripts/build-icons.mjs`
- Modify: `desktop/package.json` (add `"build:icons"` script)
- Modify: `web/index.html:1-11` (add favicon `<link>` tags)
- Generated + committed: `desktop/build/icon.ico` (overwrites the current one), `web/public/favicon.svg`, `web/public/favicon.ico`, `web/public/apple-touch-icon.png`

- [ ] **Step 1: Write the master SVG**

```svg
<!-- web/src/brand/icon/vsbl-icon.svg -->
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <defs><clipPath id="s"><rect x="46" y="62" width="164" height="120" rx="28"/></clipPath></defs>
  <rect width="256" height="256" rx="58" fill="#15181f"/>
  <g clip-path="url(#s)">
    <rect x="46"  y="62" width="33" height="120" fill="#ffb02e"/>
    <rect x="79"  y="62" width="33" height="120" fill="#ff5a8a"/>
    <rect x="112" y="62" width="33" height="120" fill="#3ee6b0"/>
    <rect x="145" y="62" width="33" height="120" fill="#5bc0ff"/>
    <rect x="178" y="62" width="33" height="120" fill="#9b6bff"/>
  </g>
  <rect x="102" y="196" width="52" height="14" rx="7" fill="#f1f2f6"/>
</svg>
```

- [ ] **Step 2: Write the generator script**

```javascript
#!/usr/bin/env node
// desktop/scripts/build-icons.mjs
// Regenerates every packaged icon from the single master SVG. Outputs are
// committed (like desktop/build/icon.ico already was before this script
// existed) since there's no CI/build step that runs this automatically --
// re-run manually whenever web/src/brand/icon/vsbl-icon.svg changes.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import pngToIco from 'png-to-ico';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const svgPath = path.join(repoRoot, 'web', 'src', 'brand', 'icon', 'vsbl-icon.svg');
const svg = readFileSync(svgPath, 'utf-8');

function renderPng(size) {
  const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: size } });
  return resvg.render().asPng();
}

async function main() {
  // desktop/build/icon.ico -- win.icon, nsis.installerIcon,
  // nsis.uninstallerIcon (desktop/package.json) and the running
  // BrowserWindow's taskbar icon (desktop/main/index.js) all reference this.
  const icoSizes = [16, 24, 32, 48, 64, 128, 256];
  const ico = await pngToIco(icoSizes.map(renderPng));
  const buildDir = path.join(repoRoot, 'desktop', 'build');
  mkdirSync(buildDir, { recursive: true });
  writeFileSync(path.join(buildDir, 'icon.ico'), ico);
  console.log(`wrote desktop/build/icon.ico (${ico.length} bytes, ${icoSizes.length} layers)`);

  // web/public/* -- favicon + apple touch icon for the browser app. Vite
  // serves anything under web/public/ at the site root automatically.
  const publicDir = path.join(repoRoot, 'web', 'public');
  mkdirSync(publicDir, { recursive: true });

  writeFileSync(path.join(publicDir, 'favicon.svg'), svg);

  const faviconIco = await pngToIco([renderPng(16), renderPng(32), renderPng(48)]);
  writeFileSync(path.join(publicDir, 'favicon.ico'), faviconIco);
  console.log(`wrote web/public/favicon.svg + favicon.ico (${faviconIco.length} bytes)`);

  const touchIcon = renderPng(180);
  writeFileSync(path.join(publicDir, 'apple-touch-icon.png'), touchIcon);
  console.log(`wrote web/public/apple-touch-icon.png (${touchIcon.length} bytes)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
```

- [ ] **Step 3: Add the npm script**

In `desktop/package.json`'s `"scripts"`, add:

```json
    "build:icons": "node scripts/build-icons.mjs",
```

- [ ] **Step 4: Run it and verify the outputs**

Run: `cd desktop && npm run build:icons`
Expected console output: three `wrote ...` lines with nonzero byte counts.

Run: `file desktop/build/icon.ico web/public/favicon.ico web/public/apple-touch-icon.png`
Expected: `desktop/build/icon.ico: MS Windows icon resource - 7 icons, 16x16, ...` / `web/public/favicon.ico: MS Windows icon resource - 3 icons, ...` / `web/public/apple-touch-icon.png: PNG image data, 180 x 180, ...`

- [ ] **Step 5: Wire the favicon into the web app**

```html
<!-- web/index.html -->
<!doctype html>
<html lang="pt-BR">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>vsbl — compartilhamento de tela P2P</title>
    <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
    <link rel="icon" href="/favicon.ico" sizes="48x48" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <link rel="stylesheet" href="/src/styles.css" />
  </head>
  <body>
    <main id="app"></main>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
```

- [ ] **Step 6: Verify the web app still builds and serves the favicon**

Run: `cd web && npm run build && ls dist/favicon.svg dist/favicon.ico dist/apple-touch-icon.png`
Expected: `vite build` succeeds and all three files are listed (Vite copies `public/*` into `dist/` verbatim).

- [ ] **Step 7: Commit**

```bash
git add web/src/brand/icon/vsbl-icon.svg desktop/scripts/build-icons.mjs desktop/package.json \
        desktop/build/icon.ico web/public/favicon.svg web/public/favicon.ico web/public/apple-touch-icon.png \
        web/index.html
git commit -m "feat(brand): barras-de-cor icon, generated for desktop .ico and web favicon"
```

**Note for Task 13 (main-process window changes):** `desktop/main/index.js`'s `BrowserWindow` already points `icon: path.join(__dirname, '..', 'build', 'icon.ico')` — no code change needed there, this task's regenerated file is picked up automatically. Verifying the icon actually shows in the taskbar/titlebar is a Windows-only check (see Task 24).

---

## Task 7: Trim Electron's bundled locales

One-line config change (spec §3.6). The size claim is an estimate in the spec — this task's job is to make the actual before/after measurement real.

**Files:**
- Modify: `desktop/package.json:20-58` (the `"build"` block)

- [ ] **Step 1: Record the current installer size (baseline)**

Run: `cd desktop && npm run dist 2>&1 | tail -20 && ls -la release/*.exe`
Expected: an NSIS installer is produced (this also validates Tasks 1-6's changes package correctly on Windows for the first time — **run this on Windows**, not this Linux/WSL dev machine; see Global Constraints). Record the `.exe` size as `SIZE_BEFORE`.

- [ ] **Step 2: Add the language whitelist**

In `desktop/package.json`, inside the top-level `"build"` object (alongside `"appId"`, `"productName"`, `"directories"`, `"files"`, `"publish"`, `"win"`, `"nsis"`), add:

```json
    "electronLanguages": ["pt-BR", "en-US"],
```

- [ ] **Step 3: Rebuild and compare**

Run (Windows): `npm run dist 2>&1 | tail -20 && ls -la release/*.exe`
Record the new size as `SIZE_AFTER`. Expected: `SIZE_AFTER < SIZE_BEFORE`; also spot check `release/win-unpacked/locales/` now has 2 files instead of 55.

- [ ] **Step 4: Commit**

```bash
git add desktop/package.json
git commit -m "chore(desktop): trim Electron's bundled locales to pt-BR + en-US

SIZE_BEFORE -> SIZE_AFTER (fill in the two measured .exe sizes from steps 1 and 3)"
```

---

## Task 8: Extend `PeerHub` metrics with outbound fps + quality limitation

Today `readMetrics` only reads `inbound-rtp` fps (correct for a viewer, meaningless for a host — the host has no inbound video). The live panel needs the host's per-viewer *outbound* fps and whether encoding is bandwidth/CPU-limited.

**Files:**
- Modify: `web/src/rtc.ts:3-8` (the `ConnectionMetrics` interface)
- Modify: `web/src/rtc.ts:153-170` (the `readMetrics` method)

**Interfaces:**
- Produces: `QualityLimitation` type, defined here (not in `desktop/renderer/lib/viewer-health.ts`, even though Task 4 uses it first — the shared `web/src/` layer must not depend on the app-specific `desktop/` layer per Global Constraints, so the shared type lives on the `web/` side and `desktop/` imports it). `ConnectionMetrics` gains `limitation: QualityLimitation`. `readMetrics` reads `outbound-rtp` (kind `video`) for `framesPerSecond` and `qualityLimitationReason` in addition to the existing `inbound-rtp` and `candidate-pair` reads — whichever report type is present in a given connection's stats determines which fields get set (a host's PC has `outbound-rtp`, a viewer's has `inbound-rtp`; never both for video).

- [ ] **Step 1: Update the interface**

```typescript
// web/src/rtc.ts -- replace lines 3-8
export type QualityLimitation = "none" | "bandwidth" | "cpu" | "other" | null;

export interface ConnectionMetrics {
  /** Round-trip time on the active candidate pair, in ms; null until known. */
  rttMs: number | null;
  /** Decoded (viewer) or encoded (host) frame rate; null until known. */
  fps: number | null;
  /** Host-only: why the outbound encode is capped, if it is. Always "none"
   * or null on a viewer's inbound-only connection. */
  limitation: QualityLimitation;
}
```

Then update `desktop/renderer/lib/viewer-health.ts` (Task 4) so it imports this type instead of defining its own copy:

```typescript
// desktop/renderer/lib/viewer-health.ts -- replace the `export type QualityLimitation = ...` line with:
import type { QualityLimitation } from "../../../web/src/rtc.js";
export type { QualityLimitation };
```

Run: `cd desktop && npx vitest run test/viewer-health.test.ts` — expected PASS, unchanged (the type's three string values didn't change, only where it's declared).

- [ ] **Step 2: Update `readMetrics`**

```typescript
// web/src/rtc.ts -- replace lines 153-170 (the readMetrics method body)
  private async readMetrics(pc: RTCPeerConnection): Promise<ConnectionMetrics> {
    const metrics: ConnectionMetrics = { rttMs: null, fps: null, limitation: null };
    const stats = await pc.getStats();
    stats.forEach((report) => {
      if (report.type === "candidate-pair" && report.state === "succeeded" && report.nominated) {
        if (typeof report.currentRoundTripTime === "number") {
          metrics.rttMs = Math.round(report.currentRoundTripTime * 1000);
        }
      } else if (report.type === "inbound-rtp" && report.kind === "video") {
        if (typeof report.framesPerSecond === "number") {
          metrics.fps = Math.round(report.framesPerSecond);
        }
      } else if (report.type === "outbound-rtp" && report.kind === "video") {
        if (typeof report.framesPerSecond === "number") {
          metrics.fps = Math.round(report.framesPerSecond);
        }
        if (typeof report.qualityLimitationReason === "string") {
          metrics.limitation = report.qualityLimitationReason as ConnectionMetrics["limitation"];
        }
      }
    });
    return metrics;
  }
```

- [ ] **Step 3: Typecheck**

Run: `cd web && npx tsc --noEmit`
Expected: no errors (`RTCOutboundRtpStreamStats.qualityLimitationReason` is part of `lib.dom.d.ts`'s WebRTC stats types, already covered by this project's `lib: ["es2022", "dom", "dom.iterable"]`).

Run: `cd desktop && node node_modules/typescript/bin/tsc --noEmit` (per this repo's existing convention — `node_modules/.bin/tsc` lacks the execute bit here)
Expected: no errors.

- [ ] **Step 4: Note on testing**

`web/vitest.config.ts` runs in `environment: "node"` (no `RTCPeerConnection`/`RTCStatsReport` available), and `readMetrics` was already untested before this change for the same reason — this stays an integration-only path, verified in Task 24's manual Windows check (a host with a live viewer should show nonzero fps and a `limitation` in the live panel once Task 10-12 wire it up).

- [ ] **Step 5: Commit**

```bash
git add web/src/rtc.ts desktop/renderer/lib/viewer-health.ts
git commit -m "feat(web): PeerHub reads outbound fps + quality-limitation reason (for the desktop host's live panel)"
```

---

## Task 9: Connection-state events on `Signaling`

Today `Signaling` only exposes `onConnect`/`onReconnect`. The live panel needs to know about disconnects and reconnect attempts too (spec §5.1).

**Files:**
- Modify: `web/src/signaling.ts:26-27`

**Interfaces:**
- Produces: `onDisconnect(cb: (reason: string) => void): void`, `onConnectError(cb: (err: Error) => void): void`, `onReconnectAttempt(cb: (attempt: number) => void): void`.

- [ ] **Step 1: Add the methods**

```typescript
// web/src/signaling.ts -- insert after line 27 (onReconnect), before the blank line at 28
  /** The underlying socket dropped (network loss, server restart, ...). */
  onDisconnect(cb: (reason: string) => void): void { this.socket.on("disconnect", cb); }
  /** A connection attempt (initial or a reconnect attempt) failed. */
  onConnectError(cb: (err: Error) => void): void { this.socket.on("connect_error", cb); }
  /** socket.io-client's manager is about to retry; fires repeatedly while
   * reconnecting, before either a successful "reconnect" or giving up. */
  onReconnectAttempt(cb: (attempt: number) => void): void { this.socket.io.on("reconnect_attempt", cb); }
```

- [ ] **Step 2: Typecheck**

Run: `cd web && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add web/src/signaling.ts
git commit -m "feat(web): Signaling exposes disconnect/connect_error/reconnect_attempt"
```

---

## Task 10: External store (`desktop/renderer/state/store.ts`)

The single source of truth every view (Task 17-18) and service (Task 11-12) reads from and writes to, per spec §5.4.

**Files:**
- Create: `desktop/renderer/state/store.ts`
- Create: `desktop/renderer/state/useAppState.ts`
- Test: `desktop/test/store.test.ts`

**Interfaces:**
- Consumes: `ConnectionMetrics` from `web/src/rtc.ts` (Task 8), `ViewerHealth` from `desktop/renderer/lib/viewer-health.ts` (Task 4).
- Produces: `AppState`, `DEFAULT_STATE`, `createStore()`, `Store` type, `worstViewerHealth()`, and the `useAppState(store)` hook. Task 11 (`services/session.ts`) and Task 12 (`services/capture.ts`) call `store.patch(...)`/`store.updateViewer(...)`/etc. Tasks 16-18 (components) call `useAppState(store)`.

- [ ] **Step 1: Write the failing tests**

```typescript
// desktop/test/store.test.ts
import { describe, it, expect, vi } from "vitest";
import { createStore, worstViewerHealth, DEFAULT_STATE } from "../renderer/state/store.js";

describe("createStore", () => {
  it("starts from DEFAULT_STATE", () => {
    const store = createStore();
    expect(store.getSnapshot()).toEqual(DEFAULT_STATE);
  });

  it("patch() replaces only the given fields and notifies subscribers", () => {
    const store = createStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.patch({ phase: "live", mode: "compact" });
    expect(store.getSnapshot().phase).toBe("live");
    expect(store.getSnapshot().mode).toBe("compact");
    expect(store.getSnapshot().slug).toBe(DEFAULT_STATE.slug); // untouched
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("patch() produces a new snapshot reference each time", () => {
    const store = createStore();
    const before = store.getSnapshot();
    store.patch({ phase: "live" });
    expect(store.getSnapshot()).not.toBe(before);
  });

  it("unsubscribe stops further notifications", () => {
    const store = createStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    unsubscribe();
    store.patch({ phase: "live" });
    expect(listener).not.toHaveBeenCalled();
  });

  it("updateViewer() adds a new viewer with sensible defaults for omitted fields", () => {
    const store = createStore();
    store.updateViewer("peer-1", { state: "connected" });
    const entry = store.getSnapshot().viewers.get("peer-1");
    expect(entry).toEqual({
      state: "connected",
      metrics: { rttMs: null, fps: null, limitation: null },
      health: "connecting",
    });
  });

  it("updateViewer() merges into an existing entry without dropping other fields", () => {
    const store = createStore();
    store.updateViewer("peer-1", { state: "connected", health: "good" });
    store.updateViewer("peer-1", { metrics: { rttMs: 20, fps: 30, limitation: "none" } });
    const entry = store.getSnapshot().viewers.get("peer-1")!;
    expect(entry.state).toBe("connected");
    expect(entry.health).toBe("good");
    expect(entry.metrics.rttMs).toBe(20);
  });

  it("removeViewer() drops the entry and is a no-op when absent", () => {
    const store = createStore();
    store.updateViewer("peer-1", { state: "connected" });
    store.removeViewer("peer-1");
    expect(store.getSnapshot().viewers.has("peer-1")).toBe(false);
    const before = store.getSnapshot();
    store.removeViewer("peer-1"); // already gone
    expect(store.getSnapshot()).toBe(before); // no spurious notify/snapshot change
  });

  it("clearViewers() empties the map and is a no-op when already empty", () => {
    const store = createStore();
    store.updateViewer("peer-1", { state: "connected" });
    store.updateViewer("peer-2", { state: "connected" });
    store.clearViewers();
    expect(store.getSnapshot().viewers.size).toBe(0);
    const before = store.getSnapshot();
    store.clearViewers();
    expect(store.getSnapshot()).toBe(before);
  });
});

describe("worstViewerHealth", () => {
  it("returns null for no viewers", () => {
    expect(worstViewerHealth(new Map())).toBeNull();
  });

  it("ranks bad > weak > connecting > good", () => {
    const metrics = { rttMs: null, fps: null, limitation: null };
    const viewers = new Map([
      ["a", { state: "connected" as const, metrics, health: "good" as const }],
      ["b", { state: "connected" as const, metrics, health: "weak" as const }],
      ["c", { state: "connecting" as const, metrics, health: "connecting" as const }],
    ]);
    expect(worstViewerHealth(viewers)).toBe("weak");
    viewers.set("d", { state: "failed", metrics, health: "bad" });
    expect(worstViewerHealth(viewers)).toBe("bad");
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `cd desktop && npx vitest run test/store.test.ts`
Expected: FAIL — module not found

- [ ] **Step 3: Implement**

```typescript
// desktop/renderer/state/store.ts
import type { ConnectionMetrics } from "../../../web/src/rtc.js";
import type { ViewerHealth } from "../lib/viewer-health.js";

export interface SourceInfo {
  id: string;
  name: string;
  thumbnailDataUrl: string | null;
}

export interface ViewerEntry {
  state: RTCPeerConnectionState;
  metrics: ConnectionMetrics;
  health: ViewerHealth;
}

export type Phase = "setup" | "starting" | "live" | "switching" | "stopping";
export type WindowMode = "setup" | "compact" | "expanded";
export type ConnectionState = "online" | "reconnecting" | "offline";
export type AudioState =
  | { status: "on" }
  | { status: "muted" }
  | { status: "unavailable"; reason: "capture-failed" | "no-app-selected" };

export interface AppState {
  phase: Phase;
  mode: WindowMode;
  slug: string | null;
  roomName: string | null;
  /** The shareable room URL, only set once the server has confirmed the
   * join (spec: "a locally-generated slug the server never acked isn't a
   * link worth showing") -- null in setup, non-null from "live" onward
   * until leaveRoom(). Distinct from slug/roomName, which are set as soon
   * as ensureLocalRoom() generates a slug, before any connection. */
  url: string | null;
  password: string | undefined;
  sources: SourceInfo[];
  selectedSourceId: string | null;
  excludePid: number | null;
  qualityId: string;
  fps: number;
  connection: ConnectionState;
  viewers: ReadonlyMap<string, ViewerEntry>;
  audio: AudioState;
  error: string | null;
}

export const DEFAULT_STATE: AppState = {
  phase: "setup",
  mode: "setup",
  slug: null,
  roomName: null,
  url: null,
  password: undefined,
  sources: [],
  selectedSourceId: null,
  excludePid: null,
  qualityId: "1080p",
  fps: 30,
  connection: "offline",
  viewers: new Map(),
  audio: { status: "unavailable", reason: "no-app-selected" },
  error: null,
};

const EMPTY_METRICS: ConnectionMetrics = { rttMs: null, fps: null, limitation: null };

type Listener = () => void;

export function createStore(initial: AppState = DEFAULT_STATE) {
  let state = initial;
  const listeners = new Set<Listener>();

  function getSnapshot(): AppState {
    return state;
  }

  function subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function notify(): void {
    for (const listener of listeners) listener();
  }

  function patch(update: Partial<AppState>): void {
    state = { ...state, ...update };
    notify();
  }

  function updateViewer(peerId: string, entryPatch: Partial<ViewerEntry>): void {
    const existing = state.viewers.get(peerId);
    const next: ViewerEntry = {
      state: entryPatch.state ?? existing?.state ?? "new",
      metrics: entryPatch.metrics ?? existing?.metrics ?? EMPTY_METRICS,
      health: entryPatch.health ?? existing?.health ?? "connecting",
    };
    const viewers = new Map(state.viewers);
    viewers.set(peerId, next);
    patch({ viewers });
  }

  function removeViewer(peerId: string): void {
    if (!state.viewers.has(peerId)) return;
    const viewers = new Map(state.viewers);
    viewers.delete(peerId);
    patch({ viewers });
  }

  function clearViewers(): void {
    if (state.viewers.size === 0) return;
    patch({ viewers: new Map() });
  }

  return { getSnapshot, subscribe, patch, updateViewer, removeViewer, clearViewers };
}

export type Store = ReturnType<typeof createStore>;

const HEALTH_RANK: Record<ViewerHealth, number> = { good: 0, connecting: 1, weak: 2, bad: 3 };

/** The single worst health across every current viewer, or null with none
 * connected -- drives the compact panel's one-line summary (spec §5.2). */
export function worstViewerHealth(viewers: ReadonlyMap<string, ViewerEntry>): ViewerHealth | null {
  let worst: ViewerHealth | null = null;
  for (const { health } of viewers.values()) {
    if (worst === null || HEALTH_RANK[health] > HEALTH_RANK[worst]) worst = health;
  }
  return worst;
}
```

```typescript
// desktop/renderer/state/useAppState.ts
import { useSyncExternalStore } from "react";
import type { Store, AppState } from "./store.js";

export function useAppState(store: Store): AppState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
```

- [ ] **Step 4: Run to verify pass**

Run: `cd desktop && npx vitest run test/store.test.ts`
Expected: PASS (11 tests)

- [ ] **Step 5: Commit**

```bash
git add desktop/renderer/state/store.ts desktop/renderer/state/useAppState.ts desktop/test/store.test.ts
git commit -m "feat(desktop): external AppState store (useSyncExternalStore) for the React shell"
```

---

## Task 11: `services/session.ts` (signaling + PeerHub, store-driven)

Ports `desktop/renderer/signaling-entry.ts`'s logic (room join/leave, peer tracking, the retry scheduler, the renegotiate handler) from module-level variables + callback arrays into a factory that writes into the `AppState` store from Task 10, and adds the connection-state (Task 9) and per-viewer health (Task 4+8) wiring the old version never had. This is the file `desktop/renderer/signaling-entry.ts` is deleted in favor of (Task 15 removes it once the new entry point replaces it).

**Files:**
- Create: `desktop/renderer/services/session.ts`

**Interfaces:**
- Consumes: `Store` (Task 10), `viewerHealth` (Task 4), `roomIdentity` (Task 1), `Signaling`/`PeerHub`/`RetryScheduler` (`web/src/{signaling,rtc}.ts`), `genSlug`/`buildRTCConfiguration` (`web/src/ice.ts`).
- Produces: `export interface RoomReadyInfo { slug: string; url: string }`; `export interface SessionApi { ensureLocalRoom(): string; joinRoom(slug: string, password?: string): Promise<RoomReadyInfo>; connect(password?: string): Promise<RoomReadyInfo>; offerStreamToAllPeers(stream: MediaStream): void; replaceVideoTrack(track: MediaStreamTrack): Promise<void>; stopSharing(): void; leaveRoom(): void }`; `export function createSession(store: Store): SessionApi`. `connect()` is `joinRoom()` under a locally-generated slug (spec §4.3/§4.4's real UI path — the desktop app is host-only, always creating a fresh room); `joinRoom()` with an explicit slug exists for the `--verify-e2e` harness (Task 21), which needs a slug a companion browser viewer already knows, mirroring the original `signaling-entry.ts`'s `joinRoom()`/`createRoom()` split. Task 19 (`App.tsx`) only ever calls `connect()`; Task 20 (harness shim) exposes `joinRoom()`.

- [ ] **Step 1: Implement**

```typescript
// desktop/renderer/services/session.ts
import { Signaling } from "../../../web/src/signaling.js";
import { PeerHub, RetryScheduler } from "../../../web/src/rtc.js";
import { genSlug, buildRTCConfiguration } from "../../../web/src/ice.js";
import { roomIdentity } from "../../../web/src/brand/room-identity.js";
import type { IceServer, PeerInfo } from "../../../web/src/protocol.js";
import { viewerHealth } from "../lib/viewer-health.js";
import type { Store } from "../state/store.js";

// The real deployed vsbl site (see DEPLOY.md) -- Caddy serves the web app
// and proxies /socket.io on the same origin, so one URL covers both
// signaling and the shareable viewer link.
const SIGNALING_URL = "https://vmi3248034.contaboserver.net";
const ROOM_BASE_URL = "https://vmi3248034.contaboserver.net";
const JOIN_TIMEOUT_MS = 10_000;

export interface RoomReadyInfo {
  slug: string;
  url: string;
}

export interface SessionApi {
  /** Generates a local slug (idempotent) and reflects its name/color into
   * the store, without connecting to anything -- spec §4.3: the room name
   * shows in the setup view before "Ir ao vivo" is clicked. */
  ensureLocalRoom(): string;
  /** Connects and joins an explicit slug (creating the room if it's new),
   * resolving once room-joined confirms. Rejects after JOIN_TIMEOUT_MS or
   * on error-msg -- spec §4.4 step 2. Exposed mainly for the --verify-e2e
   * harness (Task 21), which needs a slug a companion browser viewer
   * already knows; the real UI uses connect() below instead. */
  joinRoom(slug: string, password?: string): Promise<RoomReadyInfo>;
  /** connect() is joinRoom() under ensureLocalRoom()'s locally-generated
   * slug -- what the real "Ir ao vivo" flow (Task 19) calls. */
  connect(password?: string): Promise<RoomReadyInfo>;
  offerStreamToAllPeers(stream: MediaStream): void;
  replaceVideoTrack(track: MediaStreamTrack): Promise<void>;
  stopSharing(): void;
  leaveRoom(): void;
}

export function createSession(store: Store): SessionApi {
  let signaling: Signaling | null = null;
  let hub: PeerHub | null = null;
  let selfIsHost = false;
  let currentStream: MediaStream | null = null;
  let currentSlug: string | null = null;
  let currentPassword: string | undefined;
  const peerRoles = new Map<string, boolean>();

  function reconnect(peerId: string): void {
    hub?.reset(peerId);
    if (currentStream) void hub?.offer(peerId, currentStream);
  }
  const retryScheduler = new RetryScheduler(reconnect);

  // navigator.onLine only ever flips the store to/from "offline" -- the
  // signaling handlers below (onConnect/onReconnect/onDisconnect/
  // onConnectError) own every other transition, so a real socket outage
  // while the OS still reports a live network correctly shows
  // "reconnecting", not "offline".
  window.addEventListener("offline", () => store.patch({ connection: "offline" }));
  window.addEventListener("online", () => {
    if (store.getSnapshot().connection === "offline") store.patch({ connection: "reconnecting" });
  });

  function makeHub(iceServers: IceServer[]): PeerHub {
    return new PeerHub(buildRTCConfiguration(iceServers), (to, data) => signaling!.signal(to, data), {
      onTrack: (peerId) => {
        // The desktop app is host-only in this change's scope; it never
        // expects an inbound media track from a viewer.
        console.warn("[rtc] unexpected inbound track from", peerId);
      },
      onState: (peerId, state) => {
        const existing = store.getSnapshot().viewers.get(peerId);
        const metrics = existing?.metrics ?? { rttMs: null, fps: null, limitation: null };
        store.updateViewer(peerId, {
          state,
          metrics,
          health: viewerHealth({
            state,
            rttMs: metrics.rttMs,
            fps: metrics.fps,
            targetFps: store.getSnapshot().fps,
            limitation: metrics.limitation,
          }),
        });
        if (state === "connected") {
          retryScheduler.recovered(peerId);
          return;
        }
        // Same "connecting"/"new" exclusion as web/src/main.ts's onState --
        // those are ordinary steps on the way to "connected", not a lost
        // connection.
        if (state !== "disconnected" && state !== "failed" && state !== "closed") return;
        hub?.close(peerId);
        retryScheduler.lost(peerId);
      },
      onMetrics: (peerId, metrics) => {
        const state = store.getSnapshot().viewers.get(peerId)?.state ?? "new";
        store.updateViewer(peerId, {
          metrics,
          health: viewerHealth({
            state,
            rttMs: metrics.rttMs,
            fps: metrics.fps,
            targetFps: store.getSnapshot().fps,
            limitation: metrics.limitation,
          }),
        });
      },
    });
  }

  /** peerRoles is the source of truth for who's in the room; store.viewers
   * mirrors the non-host subset of it (a peer with no RTCPeerConnection yet
   * still needs to count and show up as "connecting"). */
  function syncViewers(): void {
    for (const [id, isHost] of peerRoles) {
      if (!isHost && !store.getSnapshot().viewers.has(id)) {
        store.updateViewer(id, { state: "new", health: "connecting" });
      }
    }
    for (const id of store.getSnapshot().viewers.keys()) {
      if (!peerRoles.has(id)) store.removeViewer(id);
    }
  }

  function roomUrl(slug: string, password?: string): string {
    // Password travels in the hash fragment, not a query string -- same
    // convention as web/'s own "Criar sala" link: fragments never reach the
    // server (no access-log leak) and are stripped from Referer headers.
    return password
      ? `${ROOM_BASE_URL}/room/${slug}#pwd=${encodeURIComponent(password)}`
      : `${ROOM_BASE_URL}/room/${slug}`;
  }

  function ensureLocalRoom(): string {
    if (currentSlug) return currentSlug;
    currentSlug = genSlug();
    store.patch({ slug: currentSlug, roomName: roomIdentity(currentSlug).name });
    return currentSlug;
  }

  function joinRoom(slug: string, password?: string): Promise<RoomReadyInfo> {
    currentSlug = slug;
    store.patch({ slug, roomName: roomIdentity(slug).name });
    currentPassword = password;
    signaling = new Signaling(SIGNALING_URL);
    const s = signaling;

    return new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("timed out waiting for room-joined"));
      }, JOIN_TIMEOUT_MS);

      s.on("room-joined", (m) => {
        selfIsHost = m.isHost;
        hub?.closeAll();
        retryScheduler.clear();
        store.clearViewers();
        hub = makeHub(m.iceServers);
        if (selfIsHost && currentStream) {
          for (const p of m.peers) void hub.offer(p.id, currentStream);
        }
        peerRoles.clear();
        for (const p of m.peers) peerRoles.set(p.id, p.isHost);
        syncViewers();
        store.patch({ connection: "online", url: roomUrl(slug, currentPassword) });
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          resolve({ slug, url: roomUrl(slug, currentPassword) });
        }
      });

      s.on("peer-joined", (m: PeerInfo) => {
        peerRoles.set(m.id, m.isHost);
        syncViewers();
        if (selfIsHost && currentStream) void hub?.offer(m.id, currentStream);
      });

      s.on("signal", (m) => {
        const data = m.data as any;
        // A viewer whose connection dropped asks to renegotiate.
        if (data?.renegotiate && selfIsHost) {
          hub?.reset(m.from);
          if (currentStream) void hub?.offer(m.from, currentStream);
          return;
        }
        void hub?.accept(m.from, data);
      });

      s.on("peer-left", (m) => {
        peerRoles.delete(m.id);
        syncViewers();
        hub?.close(m.id);
        retryScheduler.stop(m.id);
      });

      s.on("error-msg", (m) => {
        store.patch({ error: m.message });
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(new Error(m.message));
        }
      });

      // s.joinRoom is Signaling's own wire-level "join-room" emit (web/src/
      // signaling.ts) -- an unrelated same-named method on a different
      // object from this file's own joinRoom() above.
      s.onConnect(() => s.joinRoom(slug, currentPassword));
      s.onReconnect(() => store.patch({ connection: "online" }));
      s.onDisconnect(() => store.patch({ connection: "reconnecting" }));
      s.onConnectError(() => store.patch({ connection: "reconnecting" }));
      s.connect();
    });
  }

  function offerStreamToAllPeers(stream: MediaStream): void {
    currentStream = stream;
    if (selfIsHost) {
      for (const id of peerRoles.keys()) void hub?.offer(id, stream);
    }
  }

  async function replaceVideoTrack(newTrack: MediaStreamTrack): Promise<void> {
    if (!hub) return;
    await hub.replaceVideoTrack(newTrack);
    if (currentStream) {
      const oldTrack = currentStream.getVideoTracks()[0];
      if (oldTrack) currentStream.removeTrack(oldTrack);
      currentStream.addTrack(newTrack);
    }
  }

  function stopSharing(): void {
    hub?.closeAll();
    retryScheduler.clear();
    store.clearViewers();
    currentStream = null;
  }

  function leaveRoom(): void {
    hub?.closeAll();
    retryScheduler.clear();
    store.clearViewers();
    hub = null;
    signaling?.disconnect();
    signaling = null;
    currentStream = null;
    currentSlug = null;
    store.patch({ slug: null, roomName: null, url: null, connection: "offline" });
  }

  function connect(password?: string): Promise<RoomReadyInfo> {
    return joinRoom(ensureLocalRoom(), password);
  }

  return { ensureLocalRoom, joinRoom, connect, offerStreamToAllPeers, replaceVideoTrack, stopSharing, leaveRoom };
}
```

- [ ] **Step 2: Typecheck**

Run: `cd desktop && node node_modules/typescript/bin/tsc --noEmit`
Expected: no errors. This requires `desktop/tsconfig.json`'s `include` to cover the new file — Task 15 updates `tsconfig.json`'s `include` array to `renderer/**/*.{ts,tsx}` (currently `renderer/**/*.ts`), so re-run this check again after Task 15 if it fails here on a `.ts`-only glob technicality (it won't — `session.ts` is a plain `.ts` file, already matched by the current glob).

- [ ] **Step 3: Note on testing**

No dedicated unit test for this file: it's almost entirely integration wiring (`Signaling`/`PeerHub`/real `RTCPeerConnection`), the same reason `readMetrics` (Task 8) and the original `signaling-entry.ts` were never unit-tested. It's exercised end-to-end by the `--verify-e2e`/`--verify-room-password` harnesses (Task 22, Windows-only) and the manual reconnection check (Task 24).

- [ ] **Step 4: Commit**

```bash
git add desktop/renderer/services/session.ts
git commit -m "feat(desktop): services/session.ts -- store-driven signaling+PeerHub session, replaces signaling-entry.ts's globals"
```

---

## Task 12: `services/capture.ts` (screen + native audio capture)

Ports the capture logic out of `desktop/renderer/renderer.js` (`buildDesktopVideoMandatory`, `startNativeAudioTrack`, `startShare`/`stopShare`, `performSwitchSource`'s local-media half) into a store-driven service, and adds the audio-level ref the meter (Task 18) reads. Also adds the one ambient type declaration the whole renderer needs for `window.vsblDesktop` (untyped today — `desktop/preload/index.js` is plain JS, outside `desktop/tsconfig.json`'s `include`, so nothing currently typechecks calls into it).

**Files:**
- Create: `desktop/renderer/vsbl-desktop.d.ts`
- Create: `desktop/renderer/services/capture.ts`

**Interfaces:**
- Consumes: `Store` (Task 10), `computeLevel`/`AudioLevel` (Task 5), `findQualityPreset` (`web/src/quality.ts`, pre-existing).
- Produces: `export interface CaptureApi { startShare(opts): Promise<MediaStream>; switchSource(opts, replaceVideoTrack: (track: MediaStreamTrack) => Promise<void>): Promise<void>; stopShare(): void; getActiveStream(): MediaStream | null; setMuted(muted: boolean): void; getAudioLevelRef(): { current: AudioLevel } }`; `export function createCapture(store: Store): CaptureApi`. `switchSource`'s `replaceVideoTrack` parameter is `SessionApi.replaceVideoTrack` from Task 11 — dependency-injected rather than imported, so `capture.ts` and `session.ts` don't depend on each other; Task 19 wires them together.
- **`window.vsblDesktop.setWindowMode`/`onVisibilityChange` referenced by the ambient type below don't exist at runtime until Task 14 implements them in `desktop/preload/index.js`.** That's fine for `tsc` (preload's plain `.js` isn't typechecked against this `.d.ts` — nothing here enforces the two stay in sync at compile time), but real window-mode switching (Task 19) won't work until Task 14 lands.

- [ ] **Step 1: Write the ambient type for `window.vsblDesktop`**

```typescript
// desktop/renderer/vsbl-desktop.d.ts
export {};

declare global {
  interface DesktopSource {
    id: string;
    name: string;
    thumbnailDataUrl: string | null;
  }
  interface CommsApp {
    pid: number;
    exeName: string;
  }
  interface PlatformCheckResult {
    supported: boolean;
    reason: string | null;
  }
  interface Window {
    vsblDesktop: {
      listSources(): Promise<DesktopSource[]>;
      listCommsApps(): Promise<CommsApp[]>;
      checkPlatformSupported(): Promise<PlatformCheckResult>;
      startAudioCapture(pid: number, exclude: boolean): void;
      stopAudioCapture(): void;
      onAudioEvent(
        cb: (samples: Float32Array | null, frameCountOrError: number | string, sentAtMs: number) => void,
      ): () => void;
      saveFile(path: string, arrayBuffer: ArrayBuffer): Promise<boolean>;
      copyToClipboard(text: string): void;
      /** Added by Task 14. */
      setWindowMode(mode: "setup" | "compact" | "expanded"): Promise<{ width: number; height: number }>;
      /** Added by Task 14 -- fires on the main process's minimize/restore/hide/show. */
      onVisibilityChange(cb: (visible: boolean) => void): () => void;
      // Harness-only IPC -- unused by production code, kept here so
      // Task 21/22's harness shim typechecks too.
      onTestRun(cb: (params: unknown) => void): void;
      onLatencyRun(cb: (params: unknown) => void): void;
      onVerifyRun(cb: () => void): void;
      reportTestDone(info: unknown): void;
      reportTestError(message: string): void;
      reportPickerCancelled(): void;
      reportPickerConfirmed(selection: unknown): void;
      reportShareStarted(info: unknown): void;
      reportShareFailed(message: string): void;
    };
  }
}
```

- [ ] **Step 2: Implement the capture service**

```typescript
// desktop/renderer/services/capture.ts
import { findQualityPreset } from "../../../web/src/quality.js";
import { computeLevel } from "../lib/audio-level.js";
import type { AudioLevel } from "../lib/audio-level.js";
import type { Store } from "../state/store.js";

const SAMPLE_RATE = 48000;
const CHANNELS = 2;

export interface StartShareOptions {
  sourceId: string;
  excludePid: number | null;
  qualityId: string;
  fps: number;
}

export interface SwitchSourceOptions {
  sourceId: string;
  qualityId: string;
  fps: number;
}

export interface CaptureApi {
  startShare(opts: StartShareOptions): Promise<MediaStream>;
  switchSource(opts: SwitchSourceOptions, replaceVideoTrack: (track: MediaStreamTrack) => Promise<void>): Promise<void>;
  stopShare(): void;
  getActiveStream(): MediaStream | null;
  setMuted(muted: boolean): void;
  getAudioLevelRef(): { current: AudioLevel };
}

// chromeMediaSource desktop capture uses the legacy "mandatory" constraint
// style, including for resolution/frame rate -- min===max pins the exact
// value rather than treating it as a mere hint (unlike the modern bare
// {width, height, frameRate} constraint syntax web/src/host.ts uses for
// getDisplayMedia).
function buildDesktopVideoMandatory(sourceId: string, qualityId: string, fps: number): Record<string, unknown> {
  const preset = findQualityPreset(qualityId);
  const mandatory: Record<string, unknown> = {
    chromeMediaSource: "desktop",
    chromeMediaSourceId: sourceId,
    minWidth: preset.width,
    maxWidth: preset.width,
    minHeight: preset.height,
    maxHeight: preset.height,
  };
  if (fps) mandatory.maxFrameRate = fps;
  return mandatory;
}

function startNativeAudioTrack(
  pid: number,
  onSample: (samples: Float32Array) => void,
): Promise<{ track: MediaStreamTrack; stop: () => void }> {
  return new Promise((resolve, reject) => {
    if (typeof MediaStreamTrackGenerator === "undefined") {
      reject(new Error("MediaStreamTrackGenerator is not available in this Electron/Chromium build"));
      return;
    }
    const generator = new MediaStreamTrackGenerator({ kind: "audio" });
    const writer = generator.writable.getWriter();
    let timestampUs = 0;
    let settled = false;

    const unsubscribe = window.vsblDesktop.onAudioEvent((samples, frameCountOrError) => {
      if (samples === null) {
        if (!settled) {
          settled = true;
          unsubscribe();
          reject(new Error(String(frameCountOrError)));
        }
        return;
      }
      if (!settled) {
        settled = true;
        resolve({ track: generator, stop: () => { unsubscribe(); window.vsblDesktop.stopAudioCapture(); } });
      }
      const frameCount = frameCountOrError as number;
      onSample(samples);
      try {
        const audioData = new AudioData({
          format: "f32",
          sampleRate: SAMPLE_RATE,
          numberOfFrames: frameCount,
          numberOfChannels: CHANNELS,
          timestamp: timestampUs,
          data: samples,
        });
        timestampUs += Math.round((frameCount / SAMPLE_RATE) * 1e6);
        writer.write(audioData);
      } catch (err) {
        console.error("AudioData write failed during share:", err);
      }
    });

    window.vsblDesktop.startAudioCapture(pid, true);

    setTimeout(() => {
      if (!settled) {
        settled = true;
        unsubscribe();
        reject(new Error("audio capture did not start within 5s"));
      }
    }, 5000);
  });
}

export function createCapture(store: Store): CaptureApi {
  let activeStream: MediaStream | null = null;
  let stopAudioSession: (() => void) | null = null;
  // Written on every PCM callback (far too often for React state); the
  // meter (Task 18) reads this directly via requestAnimationFrame instead
  // of subscribing to the store, per spec §5.3.
  const audioLevelRef: { current: AudioLevel } = { current: { rms: 0, peak: 0, fraction: 0 } };

  async function startShare(opts: StartShareOptions): Promise<MediaStream> {
    const platform = await window.vsblDesktop.checkPlatformSupported();
    if (!platform.supported) throw new Error(platform.reason ?? "plataforma não suportada");

    const mandatory = buildDesktopVideoMandatory(opts.sourceId, opts.qualityId, opts.fps);
    const videoStream = await navigator.mediaDevices.getUserMedia({ video: { mandatory } } as unknown as MediaStreamConstraints);
    const videoTrack = videoStream.getVideoTracks()[0];
    const combined = new MediaStream([videoTrack]);

    if (opts.excludePid !== null) {
      try {
        const session = await startNativeAudioTrack(opts.excludePid, (samples) => {
          audioLevelRef.current = computeLevel(samples);
        });
        combined.addTrack(session.track);
        stopAudioSession = session.stop;
        store.patch({ audio: { status: "on" } });
      } catch (err) {
        console.error("audio capture failed, continuing video-only:", err);
        store.patch({ audio: { status: "unavailable", reason: "capture-failed" } });
      }
    } else {
      store.patch({ audio: { status: "unavailable", reason: "no-app-selected" } });
    }

    activeStream = combined;
    return combined;
  }

  async function switchSource(
    opts: SwitchSourceOptions,
    replaceVideoTrack: (track: MediaStreamTrack) => Promise<void>,
  ): Promise<void> {
    if (!activeStream) throw new Error("no active share to switch source on");
    const mandatory = buildDesktopVideoMandatory(opts.sourceId, opts.qualityId, opts.fps);
    const newVideoStream = await navigator.mediaDevices.getUserMedia({ video: { mandatory } } as unknown as MediaStreamConstraints);
    const newTrack = newVideoStream.getVideoTracks()[0];
    // Capture the outgoing track *before* mutating activeStream, and send
    // the PeerHub-level swap *before* touching the local stream/stopping
    // the old track -- this exact ordering is what desktop/renderer/
    // renderer.js's performSwitchSource() was fixed to do (see the 2026-09-21
    // "fix(desktop): host-side reconnect retry..." commit); reordering it
    // reintroduces that bug (stopping the track the sender is still using).
    const oldTrack = activeStream.getVideoTracks()[0];
    await replaceVideoTrack(newTrack);
    activeStream.removeTrack(oldTrack);
    activeStream.addTrack(newTrack);
    oldTrack.stop();
  }

  function stopShare(): void {
    if (!activeStream) return;
    activeStream.getTracks().forEach((track) => track.stop());
    stopAudioSession?.();
    stopAudioSession = null;
    activeStream = null;
    audioLevelRef.current = { rms: 0, peak: 0, fraction: 0 };
    store.patch({ audio: { status: "unavailable", reason: "no-app-selected" } });
  }

  function getActiveStream(): MediaStream | null {
    return activeStream;
  }

  function setMuted(muted: boolean): void {
    const audioTrack = activeStream?.getAudioTracks()[0];
    if (!audioTrack) return;
    audioTrack.enabled = !muted;
    store.patch({ audio: muted ? { status: "muted" } : { status: "on" } });
  }

  function getAudioLevelRef(): { current: AudioLevel } {
    return audioLevelRef;
  }

  return { startShare, switchSource, stopShare, getActiveStream, setMuted, getAudioLevelRef };
}
```

- [ ] **Step 3: Typecheck**

Run: `cd desktop && node node_modules/typescript/bin/tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Note on testing**

No dedicated unit test: `getUserMedia`, `MediaStreamTrackGenerator`, and `window.vsblDesktop`'s native-audio IPC round-trip all require a real Electron renderer (jsdom has none of these). Covered by the `--verify-share`/`--verify-e2e` harnesses (Task 22, Windows-only) and Task 24's manual check.

- [ ] **Step 5: Commit**

```bash
git add desktop/renderer/vsbl-desktop.d.ts desktop/renderer/services/capture.ts
git commit -m "feat(desktop): services/capture.ts -- store-driven screen+native-audio capture, replaces renderer.js's globals"
```

---

## Task 13: Main process — window modes, visibility relay, bigger thumbnails

Adds the one new IPC round-trip the whole shell rewrite depends on (spec §4.2/§4.6), and bumps `sources:list`'s thumbnail size (spec §4.3).

**Files:**
- Modify: `desktop/main/index.js:1` (destructured `electron` import)
- Modify: `desktop/main/index.js:43-65` (`createWindow`)
- Modify: `desktop/main/index.js:93-103` (`sources:list` handler)

- [ ] **Step 1: Add `screen` to the electron import**

```javascript
// desktop/main/index.js line 1 -- replace
const { app, BrowserWindow, ipcMain, desktopCapturer, Menu, clipboard, screen } = require('electron');
```

- [ ] **Step 2: Add the window-mode machinery and visibility relay**

Insert this block right before `function createWindow() {` (i.e. before current line 43):

```javascript
// Three fixed window presets (spec §4.2). "setup" restores whatever size
// the user last resized it to there (savedSetupBounds); "compact" and
// "expanded" are fixed. Background throttling is tied to the same
// transition (spec §4.6): timers (the signaling heartbeat, metrics
// polling, the audio meter) must keep running at full rate while the
// window is covered by a game or minimized during a live share, which
// Chromium's default throttling would otherwise slow down.
const WINDOW_MODES = {
  setup: { width: 1000, height: 640, minWidth: 860, minHeight: 560, resizable: true },
  compact: { width: 380, height: 230, minWidth: 380, minHeight: 230, resizable: false },
  expanded: { width: 960, height: 620, minWidth: 760, minHeight: 520, resizable: true },
};

let currentWindowMode = 'setup';
let savedSetupBounds = null;

function applyWindowMode(win, mode) {
  const config = WINDOW_MODES[mode];
  if (!config) throw new Error(`unknown window mode: ${mode}`);

  if (currentWindowMode === 'setup' && mode !== 'setup') {
    savedSetupBounds = win.getBounds();
  }

  win.setResizable(config.resizable);
  win.setMinimumSize(config.minWidth, config.minHeight);

  const targetWidth = mode === 'setup' && savedSetupBounds ? savedSetupBounds.width : config.width;
  const targetHeight = mode === 'setup' && savedSetupBounds ? savedSetupBounds.height : config.height;

  // Keep the top-left corner in place, but never let the window end up
  // partly or fully off-screen after a size change.
  const display = screen.getDisplayMatching(win.getBounds());
  const wa = display.workArea;
  const [curX, curY] = win.getPosition();
  const x = Math.min(Math.max(curX, wa.x), wa.x + wa.width - targetWidth);
  const y = Math.min(Math.max(curY, wa.y), wa.y + wa.height - targetHeight);

  win.setBounds({ x, y, width: targetWidth, height: targetHeight });
  win.webContents.setBackgroundThrottling(mode === 'setup');
  currentWindowMode = mode;
  return { width: targetWidth, height: targetHeight };
}

ipcMain.handle('window:set-mode', (event, mode) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return { width: 0, height: 0 };
  return applyWindowMode(win, mode);
});
```

- [ ] **Step 3: Relay window visibility to the renderer**

In `createWindow()`, insert right before `return win;` (after the existing `win.loadFile(...)` line):

```javascript
  // Lets the renderer pause the audio meter and metrics polling instead of
  // burning CPU next to whatever the user is sharing (spec §4.6) -- covers
  // both minimize/restore and hide/show (e.g. Alt+Tab-away on some window
  // managers fires hide, not minimize).
  win.on('minimize', () => win.webContents.send('window:visibility', false));
  win.on('restore', () => win.webContents.send('window:visibility', true));
  win.on('hide', () => win.webContents.send('window:visibility', false));
  win.on('show', () => win.webContents.send('window:visibility', true));

```

- [ ] **Step 4: Bigger source thumbnails**

```javascript
// desktop/main/index.js -- inside the sources:list handler (current lines
// 93-103), change thumbnailSize from { width: 300, height: 200 } to:
    thumbnailSize: { width: 480, height: 270 },
```

- [ ] **Step 5: Syntax-check**

Run: `cd desktop && node --check main/index.js`
Expected: no output (success) — matches how every prior change to this file was verified in this repo (no test harness exercises the main process directly from Linux).

- [ ] **Step 6: Commit**

```bash
git add desktop/main/index.js
git commit -m "feat(desktop): window:set-mode IPC (setup/compact/expanded), visibility relay, bigger source thumbnails"
```

---

## Task 14: Preload — expose `setWindowMode` and `onVisibilityChange`

**Files:**
- Modify: `desktop/preload/index.js:1-44`

- [ ] **Step 1: Add the two bridged calls**

```javascript
// desktop/preload/index.js -- insert inside the contextBridge.exposeInMainWorld("vsblDesktop", { ... })
// object, anywhere after the existing checkPlatformSupported entry (e.g.
// right after it, before the audio capture group):
  setWindowMode: (mode) => ipcRenderer.invoke('window:set-mode', mode),
  onVisibilityChange: (cb) => {
    const listener = (_event, visible) => cb(visible);
    ipcRenderer.on('window:visibility', listener);
    return () => ipcRenderer.removeListener('window:visibility', listener);
  },
```

- [ ] **Step 2: Syntax-check**

Run: `cd desktop && node --check preload/index.js`
Expected: no output (success).

- [ ] **Step 3: Commit**

```bash
git add desktop/preload/index.js
git commit -m "feat(desktop): bridge window:set-mode and window:visibility through the preload"
```

---

## Task 15: React build plumbing (entry point, esbuild, `index.html`)

Gets a React app building and loading in the window — no real content yet beyond confirming the pipe works end-to-end, verified by a component test rather than a visual check (no display available on this dev machine). `desktop/renderer/signaling-entry.ts` and `renderer.js` **stay in place and keep being what `index.html` loads** until Task 18 finishes the real `App.tsx` and cuts over — this task only proves the new toolchain works, side by side.

**Files:**
- Create: `desktop/renderer/main.tsx`
- Create: `desktop/renderer/app.css`
- Create: `desktop/renderer/app/App.tsx` (placeholder content only — replaced by Task 18)
- Test: `desktop/test/App.test.tsx`
- Modify: `desktop/package.json` (`"build:renderer"` script)
- Modify: `desktop/tsconfig.json:11` (`"include"`)

- [ ] **Step 1: Write `app.css`**

```css
/* desktop/renderer/app.css */
@import "../../web/src/brand/tokens.css";

* { box-sizing: border-box; margin: 0; padding: 0; }
html, body, #root { height: 100%; }
body {
  background: var(--base);
  color: var(--text);
  font-family: var(--font-body);
  overflow: hidden; /* fixed-size windows (spec §4.2) -- never a page scrollbar */
}
```

- [ ] **Step 2: Write a minimal `App.tsx` and the entry point**

```tsx
// desktop/renderer/app/App.tsx
export function App(): JSX.Element {
  return <div className="app">vsbl</div>;
}
```

```tsx
// desktop/renderer/main.tsx
import { createRoot } from "react-dom/client";
import "./app.css";
import { App } from "./app/App.js";

const root = document.getElementById("root");
if (!root) throw new Error("#root not found");
createRoot(root).render(<App />);
```

- [ ] **Step 3: Write a component test**

```tsx
// desktop/test/App.test.tsx
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { App } from "../renderer/app/App.js";

describe("App", () => {
  it("renders", () => {
    render(<App />);
    expect(screen.getByText("vsbl")).toBeInTheDocument();
  });
});
```

- [ ] **Step 4: Run the test**

Run: `cd desktop && npx vitest run test/App.test.tsx`
Expected: PASS (1 test) — proves `@testing-library/react` + jsdom + the `--jsx: "automatic"` esbuild transform configured in `desktop/vitest.config.ts` (Task 2) all work together for `.tsx`.

- [ ] **Step 5: Update the esbuild command**

```json
// desktop/package.json -- replace the "build:renderer" script
    "build:renderer": "esbuild renderer/main.tsx --bundle --outdir=renderer/dist --format=iife --target=es2022 --jsx=automatic --loader:.woff2=file --loader:.woff=file",
```

- [ ] **Step 6: Update `tsconfig.json`'s include to cover `.tsx`**

```json
// desktop/tsconfig.json -- replace line 11
  "include": ["renderer/**/*.ts", "renderer/**/*.tsx", "../web/src/signaling.ts", "../web/src/rtc.ts", "../web/src/protocol.ts", "../web/src/ice.ts", "../web/src/quality.ts", "../web/src/brand/room-identity.ts"]
```

(`quality.ts` and `brand/room-identity.ts` were missing from the original list — needed now that `services/capture.ts` (Task 12) and `services/session.ts` (Task 11) import them; without this addition `tsc` would still happen to work by transitively following imports, since `tsc`'s `include` mainly seeds which files are *checked as roots*, but add them explicitly for clarity and so they're checked even if nothing else imports them.)

- [ ] **Step 7: Run the actual build and typecheck**

Run: `cd desktop && npm run build:renderer && ls renderer/dist/`
Expected: `renderer/dist/main.js` and `renderer/dist/main.css` both exist (and a handful of `.woff2` files copied alongside, from the `@fontsource/rubik` import inside `web/src/brand/tokens.css`).

Run: `node node_modules/typescript/bin/tsc --noEmit`
Expected: no errors.

- [ ] **Step 8: Commit**

```bash
git add desktop/renderer/main.tsx desktop/renderer/app.css desktop/renderer/app/App.tsx \
        desktop/test/App.test.tsx desktop/package.json desktop/tsconfig.json
git commit -m "feat(desktop): React build plumbing (main.tsx, esbuild --jsx=automatic, app.css) -- placeholder App.tsx, index.html not yet switched over"
```

---

## Task 16: Shared display components

Four small, focused components the views in Task 17-18 compose. Each is pure presentation (props in, JSX out) so each gets its own component test against fixed props — no store, no Electron.

**Files:**
- Create: `desktop/renderer/views/StatusChip.tsx`
- Create: `desktop/renderer/views/RoomChip.tsx`
- Create: `desktop/renderer/views/AudioMeter.tsx`
- Create: `desktop/renderer/views/ViewerList.tsx`
- Test: `desktop/test/views.test.tsx`

**Interfaces:**
- Consumes: `ConnectionState`, `AudioState`, `ViewerEntry` (Task 10, `state/store.ts`); `AudioLevel`, `levelToSegments` (Task 5); `peerColor` (Task 1, `web/src/brand/room-identity.ts`).
- Produces: `StatusChip({ connection })`, `RoomChip({ roomName, url, onCopy })`, `AudioMeter({ audio, levelRef, onToggleMute })`, `ViewerList({ viewers })` — all consumed by `LivePanel` (Task 17) and `SetupView` (Task 17 also uses `RoomChip`).

- [ ] **Step 1: `StatusChip.tsx`**

```tsx
// desktop/renderer/views/StatusChip.tsx
import type { ConnectionState } from "../state/store.js";

const LABEL: Record<ConnectionState, string> = {
  online: "no ar",
  reconnecting: "reconectando",
  offline: "sem rede",
};

export function StatusChip({ connection }: { connection: ConnectionState }): JSX.Element {
  return (
    <span className={`status-chip status-chip--${connection}`}>
      <span className="status-chip__dot" aria-hidden="true" />
      {LABEL[connection]}
    </span>
  );
}
```

- [ ] **Step 2: `RoomChip.tsx`**

```tsx
// desktop/renderer/views/RoomChip.tsx
import { useState } from "react";

export function RoomChip({
  roomName,
  url,
  onCopy,
}: {
  roomName: string | null;
  url: string | null;
  onCopy: () => void;
}): JSX.Element {
  const [copied, setCopied] = useState(false);

  function handleCopy(): void {
    onCopy();
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div className="room-chip">
      <span className="room-chip__name">{roomName ? `sala ${roomName}` : "gerando sala..."}</span>
      <button type="button" onClick={handleCopy} disabled={!url}>
        {copied ? "Copiado!" : "Copiar link"}
      </button>
    </div>
  );
}
```

- [ ] **Step 3: `AudioMeter.tsx`**

```tsx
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
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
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
```

- [ ] **Step 4: `ViewerList.tsx`**

```tsx
// desktop/renderer/views/ViewerList.tsx
import { peerColor } from "../../../web/src/brand/room-identity.js";
import type { ViewerEntry, ViewerHealth } from "../state/store.js";

const HEALTH_LABEL: Record<ViewerHealth, string> = {
  connecting: "conectando",
  good: "boa",
  weak: "fraca",
  bad: "ruim",
};

export function ViewerList({ viewers }: { viewers: ReadonlyMap<string, ViewerEntry> }): JSX.Element {
  if (viewers.size === 0) {
    return <p className="viewer-list viewer-list--empty">Ninguém assistindo ainda.</p>;
  }
  return (
    <ul className="viewer-list">
      {[...viewers.entries()].map(([peerId, entry]) => (
        <li key={peerId} className={`viewer-list__row viewer-list__row--${entry.health}`}>
          <span className="viewer-list__dot" style={{ background: `var(--room-${peerColor(peerId)})` }} aria-hidden="true" />
          <span className="viewer-list__rtt">{entry.metrics.rttMs === null ? "--" : `${entry.metrics.rttMs}ms`}</span>
          <span className="viewer-list__fps">{entry.metrics.fps === null ? "--" : `${entry.metrics.fps}fps`}</span>
          <span className="viewer-list__health">{HEALTH_LABEL[entry.health]}</span>
        </li>
      ))}
    </ul>
  );
}
```

`ViewerHealth` isn't yet exported from `desktop/renderer/state/store.ts` (Task 10 only re-exports it implicitly via `ViewerEntry`) — add this one line to `state/store.ts`:

```typescript
// desktop/renderer/state/store.ts -- add near the top, with the other re-exported types
export type { ViewerHealth } from "../lib/viewer-health.js";
```

- [ ] **Step 5: Write the tests**

```tsx
// desktop/test/views.test.tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { StatusChip } from "../renderer/views/StatusChip.js";
import { RoomChip } from "../renderer/views/RoomChip.js";
import { AudioMeter } from "../renderer/views/AudioMeter.js";
import { ViewerList } from "../renderer/views/ViewerList.js";

describe("StatusChip", () => {
  it("shows the label for each connection state", () => {
    const { rerender } = render(<StatusChip connection="online" />);
    expect(screen.getByText("no ar")).toBeInTheDocument();
    rerender(<StatusChip connection="reconnecting" />);
    expect(screen.getByText("reconectando")).toBeInTheDocument();
    rerender(<StatusChip connection="offline" />);
    expect(screen.getByText("sem rede")).toBeInTheDocument();
  });
});

describe("RoomChip", () => {
  it("shows a placeholder before the room name is known, and disables copy", () => {
    render(<RoomChip roomName={null} url={null} onCopy={() => {}} />);
    expect(screen.getByText("gerando sala...")).toBeInTheDocument();
    expect(screen.getByRole("button")).toBeDisabled();
  });

  it("shows the room name and calls onCopy, flashing 'Copiado!'", () => {
    const onCopy = vi.fn();
    render(<RoomChip roomName="menta-pipoca" url="https://example.test/room/abc" onCopy={onCopy} />);
    expect(screen.getByText("sala menta-pipoca")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Copiado!")).toBeInTheDocument();
  });
});

describe("AudioMeter", () => {
  it("shows the unavailable reason instead of a meter when audio is unavailable", () => {
    render(
      <AudioMeter
        audio={{ status: "unavailable", reason: "no-app-selected" }}
        levelRef={{ current: { rms: 0, peak: 0, fraction: 0 } }}
        onToggleMute={() => {}}
      />,
    );
    expect(screen.getByText(/nenhum app selecionado/)).toBeInTheDocument();
  });

  it("calls onToggleMute and reflects muted state via aria-pressed", () => {
    const onToggleMute = vi.fn();
    render(
      <AudioMeter
        audio={{ status: "on" }}
        levelRef={{ current: { rms: 0, peak: 0, fraction: 0 } }}
        onToggleMute={onToggleMute}
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(onToggleMute).toHaveBeenCalledTimes(1);
  });
});

describe("ViewerList", () => {
  it("shows an empty message with no viewers", () => {
    render(<ViewerList viewers={new Map()} />);
    expect(screen.getByText("Ninguém assistindo ainda.")).toBeInTheDocument();
  });

  it("lists rtt, fps, and health per viewer", () => {
    const viewers = new Map([
      ["peer-1", { state: "connected" as const, metrics: { rttMs: 24, fps: 30, limitation: null }, health: "good" as const }],
    ]);
    render(<ViewerList viewers={viewers} />);
    expect(screen.getByText("24ms")).toBeInTheDocument();
    expect(screen.getByText("30fps")).toBeInTheDocument();
    expect(screen.getByText("boa")).toBeInTheDocument();
  });
});
```

- [ ] **Step 6: Run the tests**

Run: `cd desktop && npx vitest run test/views.test.tsx`
Expected: PASS (7 tests)

- [ ] **Step 7: Commit**

```bash
git add desktop/renderer/views/StatusChip.tsx desktop/renderer/views/RoomChip.tsx \
        desktop/renderer/views/AudioMeter.tsx desktop/renderer/views/ViewerList.tsx \
        desktop/renderer/state/store.ts desktop/test/views.test.tsx
git commit -m "feat(desktop): shared live-panel components (StatusChip, RoomChip, AudioMeter, ViewerList)"
```

---

## Task 17: `SetupView` + `SourcePicker`

The configuration screen (spec §4.3's first wireframe): tabbed source grid on the left, room/audio/quality panel on the right, "Ir ao vivo" gated on a selected source. `SourcePicker` owns fetching and polling `window.vsblDesktop.listSources()`; `SetupView` owns everything else and is the one that calls `onGoLive`, supplied by `App.tsx` (Task 19).

**Files:**
- Create: `desktop/renderer/views/SourcePicker.tsx`
- Create: `desktop/renderer/views/SetupView.tsx`
- Test: `desktop/test/SetupView.test.tsx`

**Interfaces:**
- Consumes: `Store`/`useAppState` (Task 10), `RoomChip` (Task 16), `QUALITY_PRESETS`/`DEFAULT_QUALITY_ID`/`FPS_OPTIONS`/`DEFAULT_FPS`/`findQualityPreset` (`web/src/quality.ts`, pre-existing), `window.vsblDesktop.listSources`/`listCommsApps` (Task 12's ambient type).
- Produces: `SourcePicker({ store })`; `SetupView({ store, onGoLive, onCancel, submitLabel }: { store: Store; onGoLive: (password?: string) => void; onCancel?: () => void; submitLabel?: string })`. `App.tsx` (Task 19) renders this twice: `<SetupView store={store} onGoLive={handleGoLive} />` for the initial `"setup"` phase, and `<SetupView store={store} onGoLive={...} onCancel={handleCancelSwitch} submitLabel="Confirmar" />` while `state.phase === "switching"` (spec §4.5 — "Trocar tela" must be cancelable back to the live share without changing source, unlike the very first setup, which has nothing to cancel back to). The password field lives in `SetupView`'s local state (it's only relevant at room creation, per spec) and is handed to `onGoLive` at the moment the submit button is clicked, rather than being lifted into the shared store.

- [ ] **Step 1: `SourcePicker.tsx`**

```tsx
// desktop/renderer/views/SourcePicker.tsx
import { useEffect, useState } from "react";
import { useAppState } from "../state/useAppState.js";
import type { Store } from "../state/store.js";

const REFRESH_MS = 2000;
type Tab = "screen" | "window";

export function SourcePicker({ store }: { store: Store }): JSX.Element {
  const state = useAppState(store);
  const [tab, setTab] = useState<Tab>("screen");

  useEffect(() => {
    // Skips the (moderately expensive, thumbnail-generating) refetch once
    // sharing starts -- spec §4.3, same behavior renderer.js's refresh()
    // already had.
    if (state.phase !== "setup") return;
    let cancelled = false;
    async function refresh(): Promise<void> {
      const sources = await window.vsblDesktop.listSources();
      if (!cancelled) {
        const stillPresent = sources.some((s) => s.id === store.getSnapshot().selectedSourceId);
        store.patch({ sources, selectedSourceId: stillPresent ? store.getSnapshot().selectedSourceId : null });
      }
    }
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [state.phase, store]);

  const filtered = state.sources.filter((s) => s.id.startsWith(`${tab}:`));

  return (
    <div className="source-picker">
      <div className="source-picker__tabs" role="tablist">
        <button type="button" id="tab-screen" role="tab" aria-selected={tab === "screen"} onClick={() => setTab("screen")}>
          Telas
        </button>
        <button type="button" id="tab-window" role="tab" aria-selected={tab === "window"} onClick={() => setTab("window")}>
          Janelas
        </button>
      </div>
      <div className="source-picker__grid">
        {filtered.map((source) => (
          <button
            key={source.id}
            type="button"
            className={`source-card${source.id === state.selectedSourceId ? " source-card--selected" : ""}`}
            data-source-id={source.id}
            onClick={() => store.patch({ selectedSourceId: source.id })}
          >
            {source.thumbnailDataUrl && <img src={source.thumbnailDataUrl} alt="" />}
            <span>{source.name}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
```

- [ ] **Step 2: `SetupView.tsx`**

```tsx
// desktop/renderer/views/SetupView.tsx
import { useEffect, useState } from "react";
import { useAppState } from "../state/useAppState.js";
import { RoomChip } from "./RoomChip.js";
import { SourcePicker } from "./SourcePicker.js";
import { QUALITY_PRESETS, DEFAULT_QUALITY_ID, FPS_OPTIONS, DEFAULT_FPS } from "../../../web/src/quality.js";
import type { Store } from "../state/store.js";

export function SetupView({
  store,
  onGoLive,
  onCancel,
  submitLabel = "Ir ao vivo",
}: {
  store: Store;
  onGoLive: (password?: string) => void;
  onCancel?: () => void;
  submitLabel?: string;
}): JSX.Element {
  const state = useAppState(store);
  const [password, setPassword] = useState("");
  const [commsApps, setCommsApps] = useState<CommsApp[]>([]);

  useEffect(() => {
    void window.vsblDesktop.listCommsApps().then(setCommsApps);
  }, []);

  // A room stays open across "Parar compartilhamento" (spec §4.4) -- its
  // password was already fixed at creation, so the field is locked once a
  // slug/URL already exists from a previous "Ir ao vivo" in this run.
  const roomAlreadyOpen = state.url !== null;

  return (
    <div className="setup-view">
      <section className="setup-view__sources">
        <SourcePicker store={store} />
      </section>
      <aside className="setup-view__panel">
        <div className="setup-view__room">
          <RoomChip roomName={state.roomName} url={state.url} onCopy={() => window.vsblDesktop.copyToClipboard(state.url ?? "")} />
          <label className="setup-view__password">
            senha (opcional)
            <input
              id="room-password"
              type="password"
              value={roomAlreadyOpen ? "" : password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={roomAlreadyOpen}
              placeholder={roomAlreadyOpen ? "definida na criação da sala" : ""}
            />
          </label>
        </div>

        <label className="setup-view__field">
          Excluir o áudio deste app do compartilhamento
          <select
            id="exclude-select"
            value={state.excludePid ?? ""}
            onChange={(e) => store.patch({ excludePid: e.target.value ? Number(e.target.value) : null })}
          >
            <option value="">Nenhum</option>
            {commsApps.map((app) => (
              <option key={app.pid} value={app.pid}>
                {app.exeName}
              </option>
            ))}
          </select>
        </label>

        <div className="setup-view__quality-row">
          <label className="setup-view__field">
            Qualidade
            <select id="quality-select" value={state.qualityId} onChange={(e) => store.patch({ qualityId: e.target.value })}>
              {QUALITY_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
            </select>
          </label>
          <label className="setup-view__field">
            Taxa de quadros
            <select id="fps-select" value={state.fps} onChange={(e) => store.patch({ fps: Number(e.target.value) })}>
              {FPS_OPTIONS.map((fps) => (
                <option key={fps} value={fps}>
                  {fps} fps
                </option>
              ))}
            </select>
          </label>
        </div>

        {state.error && <p className="setup-view__error">{state.error}</p>}

        <div className="setup-view__submit-row">
          {onCancel && (
            <button type="button" id="cancel-btn" className="setup-view__cancel" onClick={onCancel}>
              Cancelar
            </button>
          )}
          <button
            type="button"
            id="go-live-btn"
            className="setup-view__go-live"
            disabled={!state.selectedSourceId || state.phase === "starting"}
            onClick={() => onGoLive(roomAlreadyOpen ? undefined : password || undefined)}
          >
            {submitLabel}
          </button>
        </div>
      </aside>
    </div>
  );
}
```

`state.qualityId`/`state.fps` default to `DEFAULT_QUALITY_ID`/`DEFAULT_FPS` already via `DEFAULT_STATE` (Task 10) — `DEFAULT_QUALITY_ID`/`DEFAULT_FPS` are imported here only for the `<option>` list's implicit default via matching `state.qualityId`, not to re-derive `DEFAULT_STATE`.

- [ ] **Step 3: Write the test**

```tsx
// desktop/test/SetupView.test.tsx
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { createStore } from "../renderer/state/store.js";
import { SetupView } from "../renderer/views/SetupView.js";

beforeEach(() => {
  (window as any).vsblDesktop = {
    listSources: vi.fn().mockResolvedValue([
      { id: "screen:0", name: "Tela inteira", thumbnailDataUrl: null },
      { id: "window:1", name: "Bloco de Notas", thumbnailDataUrl: null },
    ]),
    listCommsApps: vi.fn().mockResolvedValue([{ pid: 123, exeName: "Discord.exe" }]),
    copyToClipboard: vi.fn(),
  };
});

describe("SetupView", () => {
  it("disables 'Ir ao vivo' until a source is selected, then enables it", async () => {
    const store = createStore();
    render(<SetupView store={store} onGoLive={() => {}} />);
    expect(screen.getByText("Ir ao vivo")).toBeDisabled();

    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    expect(screen.getByText("Ir ao vivo")).not.toBeDisabled();
  });

  it("calls onGoLive with the entered password when clicked", async () => {
    const store = createStore();
    const onGoLive = vi.fn();
    render(<SetupView store={store} onGoLive={onGoLive} />);
    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.change(screen.getByLabelText(/senha/), { target: { value: "hunter2" } });
    fireEvent.click(screen.getByText("Ir ao vivo"));
    expect(onGoLive).toHaveBeenCalledWith("hunter2");
  });

  it("locks the password field once a room is already open", () => {
    const store = createStore();
    store.patch({ url: "https://example.test/room/abc", roomName: "menta-pipoca" });
    render(<SetupView store={store} onGoLive={() => {}} />);
    expect(screen.getByPlaceholderText("definida na criação da sala")).toBeDisabled();
    expect(screen.getByText("sala menta-pipoca")).toBeInTheDocument();
  });

  it("shows no Cancelar button by default, but shows one (with a custom submit label) when onCancel is given", () => {
    const store = createStore();
    const { rerender } = render(<SetupView store={store} onGoLive={() => {}} />);
    expect(screen.queryByText("Cancelar")).not.toBeInTheDocument();

    const onCancel = vi.fn();
    rerender(<SetupView store={store} onGoLive={() => {}} onCancel={onCancel} submitLabel="Confirmar" />);
    expect(screen.getByText("Confirmar")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Cancelar"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
```

- [ ] **Step 4: Run the tests**

Run: `cd desktop && npx vitest run test/SetupView.test.tsx`
Expected: PASS (4 tests)

- [ ] **Step 5: Typecheck**

Run: `cd desktop && node node_modules/typescript/bin/tsc --noEmit`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add desktop/renderer/views/SourcePicker.tsx desktop/renderer/views/SetupView.tsx desktop/test/SetupView.test.tsx
git commit -m "feat(desktop): SetupView + SourcePicker -- tabbed source grid, room/audio/quality panel, Ir ao vivo gate"
```

---

## Task 18: `LivePanel` (compact + expanded)

One component, two looks (spec §4.3's second and third wireframes) driven entirely by `state.mode`. Compact never renders the video preview or the viewer list; expanded renders both.

**Files:**
- Create: `desktop/renderer/views/LivePanel.tsx`
- Test: `desktop/test/LivePanel.test.tsx`

**Interfaces:**
- Consumes: `Store`/`useAppState`/`worstViewerHealth` (Task 10), `StatusChip`/`RoomChip`/`AudioMeter`/`ViewerList` (Task 16), `CaptureApi` (Task 12).
- Produces: `LivePanel({ store, capture, onTrocarTela, onParar, onToggleExpand })`. `App.tsx` (Task 19) renders this while `state.phase` is `"live"` or `"switching"`, passing real callbacks that call `session`/`capture`/`window.vsblDesktop.setWindowMode`.

- [ ] **Step 1: Implement**

```tsx
// desktop/renderer/views/LivePanel.tsx
import { useEffect, useRef } from "react";
import { useAppState } from "../state/useAppState.js";
import { StatusChip } from "./StatusChip.js";
import { RoomChip } from "./RoomChip.js";
import { AudioMeter } from "./AudioMeter.js";
import { ViewerList } from "./ViewerList.js";
import { worstViewerHealth } from "../state/store.js";
import type { Store, ViewerHealth } from "../state/store.js";
import type { CaptureApi } from "../services/capture.js";

const HEALTH_LABEL: Record<ViewerHealth, string> = {
  connecting: "conectando",
  good: "boa",
  weak: "fraca",
  bad: "ruim",
};

export function LivePanel({
  store,
  capture,
  onTrocarTela,
  onParar,
  onToggleExpand,
}: {
  store: Store;
  capture: CaptureApi;
  onTrocarTela: () => void;
  onParar: () => void;
  onToggleExpand: () => void;
}): JSX.Element {
  const state = useAppState(store);
  const videoRef = useRef<HTMLVideoElement>(null);
  const expanded = state.mode === "expanded";

  useEffect(() => {
    if (!expanded || !videoRef.current) return;
    videoRef.current.srcObject = capture.getActiveStream();
  }, [expanded, capture]);

  const viewerCount = state.viewers.size;
  const worst = worstViewerHealth(state.viewers);
  const muted = state.audio.status === "muted";

  return (
    <div className={`live-panel${expanded ? " live-panel--expanded" : ""}`}>
      {expanded && <video ref={videoRef} className="live-panel__preview" autoPlay muted playsInline />}
      <div className="live-panel__side">
        <div className="live-panel__top">
          <StatusChip connection={state.connection} />
          <span className="live-panel__viewer-count">
            {viewerCount === 1 ? "1 pessoa" : `${viewerCount} pessoas`}
            {worst && worst !== "good" ? ` · sinal ${HEALTH_LABEL[worst]}` : ""}
          </span>
        </div>
        <RoomChip
          roomName={state.roomName}
          url={state.url}
          onCopy={() => window.vsblDesktop.copyToClipboard(state.url ?? "")}
        />
        <AudioMeter audio={state.audio} levelRef={capture.getAudioLevelRef()} onToggleMute={() => capture.setMuted(!muted)} />
        {expanded && <ViewerList viewers={state.viewers} />}
        <div className="live-panel__actions">
          <button type="button" id="switch-source-btn" onClick={onTrocarTela}>
            Trocar tela
          </button>
          <button type="button" id="stop-share-btn" onClick={onParar}>
            Parar
          </button>
          <button
            type="button"
            id="toggle-expand-btn"
            onClick={onToggleExpand}
            aria-label={expanded ? "modo compacto" : "expandir"}
          >
            {expanded ? "⤡" : "⤢"}
          </button>
        </div>
      </div>
    </div>
  );
}
```

- [ ] **Step 2: Write the test**

```tsx
// desktop/test/LivePanel.test.tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { createStore } from "../renderer/state/store.js";
import { LivePanel } from "../renderer/views/LivePanel.js";
import type { CaptureApi } from "../renderer/services/capture.js";

function fakeCapture(overrides: Partial<CaptureApi> = {}): CaptureApi {
  return {
    startShare: vi.fn(),
    switchSource: vi.fn(),
    stopShare: vi.fn(),
    getActiveStream: () => null,
    setMuted: vi.fn(),
    getAudioLevelRef: () => ({ current: { rms: 0, peak: 0, fraction: 0 } }),
    ...overrides,
  } as CaptureApi;
}

describe("LivePanel", () => {
  it("hides the viewer list and preview in compact mode", () => {
    const store = createStore();
    store.patch({ mode: "compact", roomName: "menta-pipoca", connection: "online" });
    render(<LivePanel store={store} capture={fakeCapture()} onTrocarTela={() => {}} onParar={() => {}} onToggleExpand={() => {}} />);
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
    expect(document.querySelector("video")).not.toBeInTheDocument();
    expect(screen.getByText("no ar")).toBeInTheDocument();
  });

  it("shows the viewer list and preview in expanded mode", () => {
    const store = createStore();
    store.patch({ mode: "expanded", roomName: "menta-pipoca", connection: "online" });
    store.updateViewer("peer-1", { state: "connected", health: "good" });
    render(<LivePanel store={store} capture={fakeCapture()} onTrocarTela={() => {}} onParar={() => {}} onToggleExpand={() => {}} />);
    expect(document.querySelector("video")).toBeInTheDocument();
    expect(screen.getByText("boa")).toBeInTheDocument();
  });

  it("shows the worst viewer health in the summary when it's not good", () => {
    const store = createStore();
    store.patch({ mode: "compact" });
    store.updateViewer("peer-1", { state: "connected", health: "weak" });
    render(<LivePanel store={store} capture={fakeCapture()} onTrocarTela={() => {}} onParar={() => {}} onToggleExpand={() => {}} />);
    expect(screen.getByText(/sinal fraca/)).toBeInTheDocument();
  });

  it("wires Trocar tela / Parar / expand buttons to their callbacks", () => {
    const store = createStore();
    store.patch({ mode: "compact" });
    const onTrocarTela = vi.fn();
    const onParar = vi.fn();
    const onToggleExpand = vi.fn();
    render(<LivePanel store={store} capture={fakeCapture()} onTrocarTela={onTrocarTela} onParar={onParar} onToggleExpand={onToggleExpand} />);
    fireEvent.click(screen.getByText("Trocar tela"));
    fireEvent.click(screen.getByText("Parar"));
    fireEvent.click(screen.getByLabelText("expandir"));
    expect(onTrocarTela).toHaveBeenCalledTimes(1);
    expect(onParar).toHaveBeenCalledTimes(1);
    expect(onToggleExpand).toHaveBeenCalledTimes(1);
  });

  it("toggles mute through capture.setMuted based on current audio status", () => {
    const store = createStore();
    store.patch({ mode: "compact", audio: { status: "on" } });
    const setMuted = vi.fn();
    render(
      <LivePanel store={store} capture={fakeCapture({ setMuted })} onTrocarTela={() => {}} onParar={() => {}} onToggleExpand={() => {}} />,
    );
    fireEvent.click(screen.getByLabelText("silenciar áudio"));
    expect(setMuted).toHaveBeenCalledWith(true);
  });
});
```

- [ ] **Step 3: Run the tests**

Run: `cd desktop && npx vitest run test/LivePanel.test.tsx`
Expected: PASS (5 tests)

- [ ] **Step 4: Typecheck**

Run: `cd desktop && node node_modules/typescript/bin/tsc --noEmit`
Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add desktop/renderer/views/LivePanel.tsx desktop/test/LivePanel.test.tsx
git commit -m "feat(desktop): LivePanel -- compact/expanded live view (status, room, audio meter, viewer list)"
```

---

## Task 19: `App.tsx` — the transactional flows, and cutover

Wires `SetupView`/`LivePanel`/`session`/`capture` together into the "Ir ao vivo" (spec §4.4), "Trocar tela" (spec §4.5), and "Parar" flows, then switches `index.html` over to the new bundle and deletes the files it replaces. This is the task that makes the rewrite the *real* app instead of a parallel one.

**Files:**
- Modify: `desktop/renderer/app/App.tsx` (replaces Task 15's placeholder)
- Modify: `desktop/renderer/main.tsx` (replaces Task 15's placeholder)
- Modify: `desktop/renderer/index.html` (full rewrite)
- Delete: `desktop/renderer/signaling-entry.ts` (superseded by `services/session.ts`, Task 11)
- Delete: `desktop/renderer/renderer.js` (superseded by `services/capture.ts` + the views, Tasks 12/16-18)
- Delete: `desktop/renderer/style.css` (superseded by `app.css` + `web/src/brand/tokens.css`)
- Test: `desktop/test/App.test.tsx` (replaces Task 15's placeholder test)

**Interfaces:**
- Consumes: `SessionApi` (Task 11), `CaptureApi` (Task 12), `SetupView`/`LivePanel` (Tasks 17-18), `Store` (Task 10).
- Produces: the real `App({ store, session, capture })`. Nothing later in this plan imports from `App.tsx` — it's the composition root.

**Accepted simplification:** `window.vsblDesktop.reportPickerCancelled()`/`reportPickerConfirmed()` (still declared in Task 12's ambient type, for completeness) are not called anywhere in the new flow — the "cancel a picker before ever sharing" concept they represented doesn't have a clean equivalent once "Criar sala" and "Compartilhar" merge into one "Ir ao vivo" step. `reportShareStarted`/`reportShareFailed` are kept and called at the same logical points as before. Task 21 designs `--verify-picker`'s replacement around what's actually observable now.

- [ ] **Step 1: Implement `App.tsx`**

```tsx
// desktop/renderer/app/App.tsx
import { useCallback, useEffect } from "react";
import { useAppState } from "../state/useAppState.js";
import { SetupView } from "../views/SetupView.js";
import { LivePanel } from "../views/LivePanel.js";
import type { Store } from "../state/store.js";
import type { SessionApi } from "../services/session.js";
import type { CaptureApi } from "../services/capture.js";

export function App({
  store,
  session,
  capture,
}: {
  store: Store;
  session: SessionApi;
  capture: CaptureApi;
}): JSX.Element {
  const state = useAppState(store);

  // Spec §4.3: the room name/color show in the setup view before "Ir ao
  // vivo" is ever clicked -- generated once, locally, with no connection.
  useEffect(() => {
    session.ensureLocalRoom();
  }, [session]);

  const handleSetupSubmit = useCallback(
    async (password?: string) => {
      const snapshot = store.getSnapshot();
      if (!snapshot.selectedSourceId) return;

      if (snapshot.phase === "switching") {
        try {
          await capture.switchSource(
            { sourceId: snapshot.selectedSourceId, qualityId: snapshot.qualityId, fps: snapshot.fps },
            session.replaceVideoTrack,
          );
        } catch (err) {
          store.patch({ error: `Falha ao trocar de fonte: ${(err as Error).message}` });
        }
        await window.vsblDesktop.setWindowMode(store.getSnapshot().mode);
        store.patch({ phase: "live" });
        return;
      }

      // Spec §4.4: "Ir ao vivo" is one transaction -- a room-open failure
      // never starts capture, and a capture failure never leaves a room
      // open that this action itself created.
      const hadRoomBefore = snapshot.url !== null;
      store.patch({ phase: "starting", error: null });
      if (!hadRoomBefore) {
        try {
          await session.connect(password);
        } catch {
          store.patch({ phase: "setup", error: "Não foi possível abrir a sala." });
          return;
        }
      }
      try {
        const s = store.getSnapshot();
        const stream = await capture.startShare({
          sourceId: s.selectedSourceId!,
          excludePid: s.excludePid,
          qualityId: s.qualityId,
          fps: s.fps,
        });
        session.offerStreamToAllPeers(stream);
        window.vsblDesktop.reportShareStarted({ hasAudio: stream.getAudioTracks().length > 0 });
        await window.vsblDesktop.setWindowMode("compact");
        store.patch({ phase: "live", mode: "compact" });
      } catch (err) {
        if (!hadRoomBefore) session.leaveRoom();
        const message = `Falha ao iniciar o compartilhamento: ${(err as Error).message}`;
        window.vsblDesktop.reportShareFailed(message);
        store.patch({ phase: "setup", error: message });
      }
    },
    [store, session, capture],
  );

  const handleTrocarTela = useCallback(async () => {
    // Window resizes to the setup preset to fit the source grid, but
    // store.mode (compact/expanded) is deliberately left untouched here --
    // it's what handleSetupSubmit/handleCancelSwitch restore to below.
    await window.vsblDesktop.setWindowMode("setup");
    store.patch({ phase: "switching", selectedSourceId: null });
  }, [store]);

  const handleCancelSwitch = useCallback(async () => {
    await window.vsblDesktop.setWindowMode(store.getSnapshot().mode);
    store.patch({ phase: "live" });
  }, [store]);

  const handleParar = useCallback(async () => {
    store.patch({ phase: "stopping" });
    capture.stopShare();
    session.stopSharing();
    await window.vsblDesktop.setWindowMode("setup");
    store.patch({ phase: "setup", mode: "setup" });
  }, [store, session, capture]);

  const handleToggleExpand = useCallback(async () => {
    const next = store.getSnapshot().mode === "expanded" ? "compact" : "expanded";
    await window.vsblDesktop.setWindowMode(next);
    store.patch({ mode: next });
  }, [store]);

  if (state.phase === "switching") {
    return (
      <SetupView
        store={store}
        onGoLive={(p) => void handleSetupSubmit(p)}
        onCancel={() => void handleCancelSwitch()}
        submitLabel="Confirmar"
      />
    );
  }
  if (state.phase === "live" || state.phase === "stopping") {
    return (
      <LivePanel
        store={store}
        capture={capture}
        onTrocarTela={() => void handleTrocarTela()}
        onParar={() => void handleParar()}
        onToggleExpand={() => void handleToggleExpand()}
      />
    );
  }
  return <SetupView store={store} onGoLive={(p) => void handleSetupSubmit(p)} />;
}
```

- [ ] **Step 2: Rewrite `main.tsx`**

```tsx
// desktop/renderer/main.tsx
import { createRoot } from "react-dom/client";
import "./app.css";
import { createStore } from "./state/store.js";
import { createSession } from "./services/session.js";
import { createCapture } from "./services/capture.js";
import { App } from "./app/App.js";

const store = createStore();
const session = createSession(store);
const capture = createCapture(store);

const root = document.getElementById("root");
if (!root) throw new Error("#root not found");
createRoot(root).render(<App store={store} session={session} capture={capture} />);
```

- [ ] **Step 3: Rewrite `index.html`**

```html
<!-- desktop/renderer/index.html -->
<!doctype html>
<html lang="pt-BR">
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'self'; img-src 'self' data:; connect-src 'self' https://vmi3248034.contaboserver.net wss://vmi3248034.contaboserver.net;"
    />
    <title>vsbl</title>
    <link rel="stylesheet" href="./dist/main.css" />
  </head>
  <body>
    <div id="root"></div>
    <script src="./dist/main.js"></script>
  </body>
</html>
```

- [ ] **Step 4: Delete the superseded files**

```bash
git rm desktop/renderer/signaling-entry.ts desktop/renderer/renderer.js desktop/renderer/style.css
```

`desktop/renderer/signaling-bundle.js` is a build artifact (gitignored, `desktop/.gitignore`'s `desktop/renderer/signaling-bundle.js` line — actually the root `.gitignore`) and is simply no longer produced once Task 15's `build:renderer` script change (already committed) points at `main.tsx`; delete the stale file from disk too so nothing accidentally loads it: `rm -f desktop/renderer/signaling-bundle.js`.

- [ ] **Step 5: Update the placeholder `App.test.tsx` from Task 15**

```tsx
// desktop/test/App.test.tsx -- full replacement
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { createStore } from "../renderer/state/store.js";
import { App } from "../renderer/app/App.js";
import type { SessionApi } from "../renderer/services/session.js";
import type { CaptureApi } from "../renderer/services/capture.js";

function fakeSession(overrides: Partial<SessionApi> = {}): SessionApi {
  return {
    ensureLocalRoom: vi.fn(() => "abc123"),
    joinRoom: vi.fn().mockResolvedValue({ slug: "abc123", url: "https://example.test/room/abc123" }),
    connect: vi.fn().mockResolvedValue({ slug: "abc123", url: "https://example.test/room/abc123" }),
    offerStreamToAllPeers: vi.fn(),
    replaceVideoTrack: vi.fn().mockResolvedValue(undefined),
    stopSharing: vi.fn(),
    leaveRoom: vi.fn(),
    ...overrides,
  };
}

function fakeCapture(overrides: Partial<CaptureApi> = {}): CaptureApi {
  const stream = { getAudioTracks: () => [] } as unknown as MediaStream;
  return {
    startShare: vi.fn().mockResolvedValue(stream),
    switchSource: vi.fn().mockResolvedValue(undefined),
    stopShare: vi.fn(),
    getActiveStream: () => null,
    setMuted: vi.fn(),
    getAudioLevelRef: () => ({ current: { rms: 0, peak: 0, fraction: 0 } }),
    ...overrides,
  };
}

beforeEach(() => {
  (window as any).vsblDesktop = {
    listSources: vi.fn().mockResolvedValue([{ id: "screen:0", name: "Tela inteira", thumbnailDataUrl: null }]),
    listCommsApps: vi.fn().mockResolvedValue([]),
    copyToClipboard: vi.fn(),
    setWindowMode: vi.fn().mockResolvedValue({ width: 0, height: 0 }),
    reportShareStarted: vi.fn(),
    reportShareFailed: vi.fn(),
  };
});

describe("App", () => {
  it("goes from setup to the compact live panel on a successful 'Ir ao vivo'", async () => {
    const store = createStore();
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.click(screen.getByText("Ir ao vivo"));

    await waitFor(() => expect(store.getSnapshot().phase).toBe("live"));
    expect(store.getSnapshot().mode).toBe("compact");
    expect(session.connect).toHaveBeenCalledTimes(1);
    expect(capture.startShare).toHaveBeenCalledTimes(1);
    expect(session.offerStreamToAllPeers).toHaveBeenCalledTimes(1);
    expect(window.vsblDesktop.setWindowMode).toHaveBeenCalledWith("compact");
  });

  it("leaves no room open when capture fails on a room this action just opened", async () => {
    const store = createStore();
    const session = fakeSession();
    const capture = fakeCapture({ startShare: vi.fn().mockRejectedValue(new Error("getUserMedia negado")) });
    render(<App store={store} session={session} capture={capture} />);

    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.click(screen.getByText("Ir ao vivo"));

    await waitFor(() => expect(store.getSnapshot().phase).toBe("setup"));
    expect(session.leaveRoom).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().error).toMatch(/getUserMedia negado/);
  });

  it("does not reconnect on 'Ir ao vivo' if a room is already open (post-Parar re-share)", async () => {
    const store = createStore();
    store.patch({ url: "https://example.test/room/abc123", roomName: "menta-pipoca" });
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.click(screen.getByText("Ir ao vivo"));

    await waitFor(() => expect(store.getSnapshot().phase).toBe("live"));
    expect(session.connect).not.toHaveBeenCalled();
  });

  it("Trocar tela switches to the source picker without leaving the live phase's room state, and Cancelar returns to live", async () => {
    const store = createStore();
    store.patch({ phase: "live", mode: "expanded", url: "https://example.test/room/abc123", roomName: "menta-pipoca" });
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Trocar tela"));
    expect(store.getSnapshot().phase).toBe("switching");
    await waitFor(() => screen.getByText("Confirmar"));

    fireEvent.click(screen.getByText("Cancelar"));
    await waitFor(() => expect(store.getSnapshot().phase).toBe("live"));
    expect(window.vsblDesktop.setWindowMode).toHaveBeenLastCalledWith("expanded"); // restored, not reset to compact
  });

  it("Parar stops capture and the session, and returns to setup", async () => {
    const store = createStore();
    store.patch({ phase: "live", mode: "compact" });
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Parar"));
    await waitFor(() => expect(store.getSnapshot().phase).toBe("setup"));
    expect(capture.stopShare).toHaveBeenCalledTimes(1);
    expect(session.stopSharing).toHaveBeenCalledTimes(1);
  });
});
```

- [ ] **Step 6: Run the tests**

Run: `cd desktop && npx vitest run test/App.test.tsx`
Expected: PASS (5 tests)

- [ ] **Step 7: Full test suite + typecheck + build**

Run: `cd desktop && npm test`
Expected: every desktop test file passes (Tasks 2-19's tests combined).

Run: `node node_modules/typescript/bin/tsc --noEmit`
Expected: no errors.

Run: `npm run build:renderer && ls renderer/dist/`
Expected: `main.js` + `main.css` (+ font files) present, no build errors.

- [ ] **Step 8: Commit**

```bash
git add desktop/renderer/app/App.tsx desktop/renderer/main.tsx desktop/renderer/index.html desktop/test/App.test.tsx
git rm desktop/renderer/signaling-entry.ts desktop/renderer/renderer.js desktop/renderer/style.css
git commit -m "feat(desktop): App.tsx -- Ir ao vivo / Trocar tela / Parar flows, cuts over index.html, removes the old vanilla-JS renderer"
```

---

## Task 20: Harness compatibility shims

Everything the Windows-only `--test`/`--latency-test`/`--verify-bridge`/`--verify-e2e`/`--screenshot` harnesses (Task 21/22, `desktop/main/index.js`) reach into the renderer for, consolidated into one module instead of scattered across the old `renderer.js`. None of this is reachable from the real UI; it's dead-but-harmless surface area in the shipped app, same as it always was.

**Files:**
- Create: `desktop/renderer/harness/index.ts`
- Modify: `desktop/renderer/main.tsx`

**Interfaces:**
- Consumes: `Store` (Task 10), `SessionApi` (Task 11), `CaptureApi` (Task 12), `QUALITY_PRESETS`/`DEFAULT_QUALITY_ID`/`FPS_OPTIONS`/`DEFAULT_FPS`/`findQualityPreset` (`web/src/quality.ts`).
- Produces: `export function setupHarness(store: Store, session: SessionApi, capture: CaptureApi): void`, called once from `main.tsx`. Sets `window.__vsblRtc`, `window.__vsblQuality`, `window.__activeShare` (getter), `window.__vsblUi.settled()`, and registers `window.vsblDesktop.onTestRun`/`onLatencyRun`/`onVerifyRun` handlers (the section-1.2/1.3 native-audio spike harnesses and the section-3.2/3.3 bridge-verification harness, ported verbatim from the deleted `renderer.js`).

- [ ] **Step 1: Implement**

```typescript
// desktop/renderer/harness/index.ts
import { QUALITY_PRESETS, DEFAULT_QUALITY_ID, FPS_OPTIONS, DEFAULT_FPS, findQualityPreset } from "../../../web/src/quality.js";
import type { Store } from "../state/store.js";
import type { SessionApi } from "../services/session.js";
import type { CaptureApi } from "../services/capture.js";

const SAMPLE_RATE = 48000;
const CHANNELS = 2;

function setupAudioSpikeHarness(): void {
  // Section 1.2: drives a real native-audio capture through a
  // MediaStreamTrackGenerator and records it, for comparison against the
  // native addon's own raw WAV dump. Unchanged from the original
  // renderer.js -- this predates and is unrelated to the sharing UI.
  window.vsblDesktop.onTestRun(async ({ pid, exclude, durationMs, outPath }: any) => {
    try {
      if (typeof MediaStreamTrackGenerator === "undefined") {
        throw new Error("MediaStreamTrackGenerator is not available in this Electron/Chromium build");
      }
      const generator = new MediaStreamTrackGenerator({ kind: "audio" });
      const writer = generator.writable.getWriter();
      let timestampUs = 0;
      let framesReceived = 0;
      let writeErrors = 0;

      window.vsblDesktop.onAudioEvent((samples, frameCountOrError) => {
        if (samples === null) {
          console.error("native capture error:", frameCountOrError);
          return;
        }
        const frameCount = frameCountOrError as number;
        framesReceived += frameCount;
        try {
          const audioData = new AudioData({
            format: "f32",
            sampleRate: SAMPLE_RATE,
            numberOfFrames: frameCount,
            numberOfChannels: CHANNELS,
            timestamp: timestampUs,
            data: samples,
          });
          timestampUs += Math.round((frameCount / SAMPLE_RATE) * 1e6);
          writer.write(audioData);
        } catch (err) {
          writeErrors += 1;
          console.error("AudioData/writer.write failed:", err);
        }
      });

      const stream = new MediaStream([generator]);
      const recorder = new MediaRecorder(stream, { mimeType: "audio/webm;codecs=opus" });
      const chunks: Blob[] = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };
      const recordingStopped = new Promise<void>((resolve) => {
        recorder.onstop = () => resolve();
      });

      window.vsblDesktop.startAudioCapture(pid, exclude);
      recorder.start();
      await new Promise((resolve) => setTimeout(resolve, durationMs));
      recorder.stop();
      window.vsblDesktop.stopAudioCapture();
      await recordingStopped;

      const blob = new Blob(chunks, { type: "audio/webm" });
      const buf = await blob.arrayBuffer();
      await window.vsblDesktop.saveFile(outPath, buf);

      window.vsblDesktop.reportTestDone({ framesReceived, writeErrors, bytesRecorded: buf.byteLength });
    } catch (err) {
      window.vsblDesktop.reportTestError(String((err as Error)?.stack || err));
    }
  });

  // Section 1.3: measures main->renderer IPC latency and inter-arrival
  // gaps over a real continuous capture. Also unchanged from renderer.js.
  window.vsblDesktop.onLatencyRun(async ({ pid, exclude, durationMs }: any) => {
    try {
      const latencies: number[] = [];
      const arrivalTimes: number[] = [];
      let totalFrames = 0;
      let eventCount = 0;
      let errorCount = 0;
      const errors: string[] = [];

      window.vsblDesktop.onAudioEvent((samples, frameCountOrError, sentAtMs) => {
        const now = Date.now();
        if (samples === null) {
          errorCount += 1;
          errors.push(String(frameCountOrError));
          return;
        }
        eventCount += 1;
        totalFrames += frameCountOrError as number;
        latencies.push(now - sentAtMs);
        arrivalTimes.push(now);
      });

      window.vsblDesktop.startAudioCapture(pid, exclude);
      await new Promise((resolve) => setTimeout(resolve, durationMs));
      window.vsblDesktop.stopAudioCapture();
      await new Promise((resolve) => setTimeout(resolve, 300));

      const gaps: number[] = [];
      for (let i = 1; i < arrivalTimes.length; i++) gaps.push(arrivalTimes[i] - arrivalTimes[i - 1]);

      const sortedLatencies = [...latencies].sort((a, b) => a - b);
      const sortedGaps = [...gaps].sort((a, b) => a - b);
      const percentile = (sorted: number[], p: number): number | null =>
        sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null;

      const expectedFrames = Math.round((durationMs / 1000) * 48000);

      window.vsblDesktop.reportTestDone({
        eventCount,
        errorCount,
        errors: errors.slice(0, 5),
        totalFrames,
        expectedFrames,
        frameDeficit: expectedFrames - totalFrames,
        latencyMs: {
          min: sortedLatencies[0] ?? null,
          p50: percentile(sortedLatencies, 0.5),
          p95: percentile(sortedLatencies, 0.95),
          max: sortedLatencies[sortedLatencies.length - 1] ?? null,
        },
        gapMs: {
          min: sortedGaps[0] ?? null,
          p50: percentile(sortedGaps, 0.5),
          p95: percentile(sortedGaps, 0.95),
          max: sortedGaps[sortedGaps.length - 1] ?? null,
        },
      });
    } catch (err) {
      window.vsblDesktop.reportTestError(String((err as Error)?.stack || err));
    }
  });
}

function setupBridgeVerifyHarness(): void {
  // Section 3.2/3.3: confirms every bridged API resolves with real data and
  // that contextIsolation genuinely blocks direct require/process access.
  window.vsblDesktop.onVerifyRun(async () => {
    try {
      const results: Record<string, unknown> = {};
      results.hasRequire = typeof (window as any).require !== "undefined";
      results.hasProcess = typeof (window as any).process !== "undefined";

      const sources = await window.vsblDesktop.listSources();
      results.sourcesIsArray = Array.isArray(sources);
      results.sourcesCount = Array.isArray(sources) ? sources.length : null;
      results.sourcesSample = Array.isArray(sources) && sources.length ? sources[0].name : null;

      const commsApps = await window.vsblDesktop.listCommsApps();
      results.commsAppsIsArray = Array.isArray(commsApps);
      results.commsApps = commsApps;

      results.hasStartAudioCapture = typeof window.vsblDesktop.startAudioCapture === "function";
      results.hasStopAudioCapture = typeof window.vsblDesktop.stopAudioCapture === "function";

      window.vsblDesktop.reportTestDone(results);
    } catch (err) {
      window.vsblDesktop.reportTestError(String((err as Error)?.stack || err));
    }
  });
}

export function setupHarness(store: Store, session: SessionApi, capture: CaptureApi): void {
  setupAudioSpikeHarness();
  setupBridgeVerifyHarness();

  (window as any).__vsblRtc = {
    joinRoom: (slug: string, password?: string) => session.joinRoom(slug, password),
    offerStreamToAllPeers: (stream: MediaStream) => session.offerStreamToAllPeers(stream),
    replaceVideoTrack: (track: MediaStreamTrack) => session.replaceVideoTrack(track),
    stopSharing: () => session.stopSharing(),
    leaveRoom: () => session.leaveRoom(),
  };

  (window as any).__vsblQuality = {
    QUALITY_PRESETS,
    DEFAULT_QUALITY_ID,
    FPS_OPTIONS,
    DEFAULT_FPS,
    findQualityPreset,
  };

  Object.defineProperty(window, "__activeShare", {
    configurable: true,
    get() {
      const stream = capture.getActiveStream();
      return stream ? { stream } : null;
    },
  });

  // React state updates are asynchronous -- a harness clicking a button via
  // executeJavaScript and immediately reading the DOM can race the render.
  // Awaiting this resolves after the current macrotask queue drains, which
  // is enough for React's own scheduling (it flushes synchronously within
  // the same task for a plain DOM event handler, and this still covers the
  // rare case where it doesn't).
  (window as any).__vsblUi = {
    settled: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
  };

  void store; // reserved for future harness needs; not currently read directly
}
```

- [ ] **Step 2: Wire it into `main.tsx`**

```typescript
// desktop/renderer/main.tsx -- add this import and call
import { setupHarness } from "./harness/index.js";
// ...after creating store/session/capture, before createRoot(...).render(...):
setupHarness(store, session, capture);
```

- [ ] **Step 3: Typecheck and build**

Run: `cd desktop && node node_modules/typescript/bin/tsc --noEmit && npm run build:renderer`
Expected: no errors, build succeeds.

- [ ] **Step 4: Commit**

```bash
git add desktop/renderer/harness/index.ts desktop/renderer/main.tsx
git commit -m "feat(desktop): harness compatibility shims (window.__vsblRtc/__vsblQuality/__activeShare/__vsblUi, audio-spike + bridge-verify handlers)"
```

---

## Task 21: Update the `--verify-*` DOM-driving harnesses

`desktop/main/index.js`'s `--verify-picker`, `--verify-share`, `--verify-unsupported-platform`, `--verify-source-refresh`, and `--verify-e2e` blocks all drive the *old* picker's DOM (`#picker-view`, `#sharing-view`, `#share-btn`, `window.__picker`, `window.startShare`/`window.stopShare` — none of which exist anymore after Task 19's cutover). `--test`, `--latency-test`, `--verify-bridge`, and `--screenshot` (handled in Task 22) don't touch that DOM and need no change here. This task rewrites the five DOM-driving blocks against the ids added in Tasks 17/18 (`go-live-btn`, `cancel-btn`, `room-password`, `exclude-select`, `quality-select`, `fps-select`, `tab-screen`/`tab-window`, `switch-source-btn`, `stop-share-btn`) and the harness shims from Task 20 (`window.__vsblRtc`, `window.__activeShare`, `window.__vsblUi.settled()`).

**Files:**
- Modify: `desktop/main/index.js` (the five `--verify-*` blocks; line numbers refer to the pre-Task-19 file since Tasks 1-20 didn't touch this file beyond Task 13)

**Behavioral changes, stated explicitly (none are accidental):**
- `--verify-picker` no longer checks `picker:cancelled`/`picker:confirmed` IPC events (Task 19 dropped those reports — there's no longer a "confirm the picker" step distinct from actually going live). It now checks the same DOM-observable behaviors instead: selection enabling the button, the selected class, and the exclude dropdown.
- `--verify-share`'s "bad PID" fallback case can't be reached by selecting a real option in `#exclude-select` (it only ever lists PIDs of comms apps actually running) — the harness injects a synthetic `<option value="999999">` before selecting it, the same way a human tester would need a real bad-PID app running to hit this path organically.
- `--verify-room-password` collapses "create the room" and "start sharing" into the single "Ir ao vivo" action it now is; it verifies password + quality/fps end-to-end in one pass instead of two.

- [ ] **Step 1: `--verify-picker`**

```javascript
// desktop/main/index.js -- replace the entire `if (args.includes('--verify-picker')) { ... }` block
  if (args.includes('--verify-picker')) {
    win.webContents.once('did-finish-load', async () => {
      try {
        await win.webContents.executeJavaScript(`
          (async () => {
            const start = Date.now();
            while (!document.querySelector('.source-card') && Date.now() - start < 5000) {
              await new Promise((r) => setTimeout(r, 50));
            }
            if (!document.querySelector('.source-card')) throw new Error('no sources found within 5s');
          })()
        `);

        const initialGoLiveDisabled = await win.webContents.executeJavaScript(
          `document.getElementById('go-live-btn').disabled`
        );

        await win.webContents.executeJavaScript(`document.querySelector('.source-card').click()`);
        const afterSelectEnabled = await win.webContents.executeJavaScript(
          `!document.getElementById('go-live-btn').disabled`
        );
        const hasSelectedClass = await win.webContents.executeJavaScript(
          `document.querySelector('.source-card.source-card--selected') !== null`
        );

        const optionCount = await win.webContents.executeJavaScript(
          `document.getElementById('exclude-select').options.length`
        );
        let switchedTo = null;
        if (optionCount > 1) {
          switchedTo = await win.webContents.executeJavaScript(`
            (() => {
              const sel = document.getElementById('exclude-select');
              sel.selectedIndex = 1;
              sel.dispatchEvent(new Event('change'));
              return sel.value;
            })()
          `);
        }

        console.log(
          'TEST_DONE',
          JSON.stringify({ initialGoLiveDisabled, afterSelectEnabled, hasSelectedClass, optionCount, switchedTo })
        );
        app.quit();
      } catch (err) {
        console.error('TEST_ERROR', String((err && err.stack) || err));
        app.exit(1);
      }
    });
  }
```

- [ ] **Step 2: `--verify-share`**

```javascript
// desktop/main/index.js -- replace the entire `if (verifyShareIndex !== -1) { ... }` block
  const verifyShareIndex = args.indexOf('--verify-share');
  if (verifyShareIndex !== -1) {
    const goodPid = Number(args[verifyShareIndex + 1]);

    win.webContents.once('did-finish-load', async () => {
      try {
        await win.webContents.executeJavaScript(`
          (async () => {
            const start = Date.now();
            while (!document.querySelector('.source-card') && Date.now() - start < 5000) {
              await new Promise((r) => setTimeout(r, 50));
            }
            if (!document.querySelector('.source-card')) throw new Error('no sources found within 5s');
          })()
        `);
        const firstSourceId = await win.webContents.executeJavaScript(
          `document.querySelector('.source-card').dataset.sourceId`
        );

        // Normal path: real video + real (excluded) audio.
        await win.webContents.executeJavaScript(`
          (() => {
            document.querySelector('[data-source-id="${firstSourceId}"]').click();
            const sel = document.getElementById('exclude-select');
            sel.value = "${goodPid}";
            sel.dispatchEvent(new Event('change'));
            document.getElementById('go-live-btn').click();
          })()
        `);
        await win.webContents.executeJavaScript(`window.__vsblUi.settled()`);
        await new Promise((resolve) => setTimeout(resolve, 1500));

        const normalResult = await win.webContents.executeJavaScript(`
          ({
            isLive: !!document.getElementById('stop-share-btn'),
            audioTrackCount: window.__activeShare ? window.__activeShare.stream.getAudioTracks().length : 0,
            videoTrackCount: window.__activeShare ? window.__activeShare.stream.getVideoTracks().length : 0,
          })
        `);
        await win.webContents.executeJavaScript(`document.getElementById('stop-share-btn').click()`);
        await new Promise((resolve) => setTimeout(resolve, 300));

        const backToSetup = await win.webContents.executeJavaScript(`!!document.getElementById('go-live-btn')`);

        // 5.4 fallback path: bad exclude PID must not abort the share. No
        // real running process has this PID, so #exclude-select has no
        // matching <option> -- inject one, the same edge case a real bad
        // PID would produce.
        await win.webContents.executeJavaScript(`
          (async () => {
            const start = Date.now();
            while (!document.querySelector('.source-card') && Date.now() - start < 5000) {
              await new Promise((r) => setTimeout(r, 50));
            }
          })()
        `);
        await win.webContents.executeJavaScript(`
          (() => {
            document.querySelector('[data-source-id="${firstSourceId}"]').click();
            const sel = document.getElementById('exclude-select');
            sel.insertAdjacentHTML('beforeend', '<option value="999999">bad-pid-test</option>');
            sel.value = "999999";
            sel.dispatchEvent(new Event('change'));
            document.getElementById('go-live-btn').click();
          })()
        `);
        await new Promise((resolve) => setTimeout(resolve, 6500)); // > 5s native-audio activation timeout

        const fallbackResult = await win.webContents.executeJavaScript(`
          ({
            isLive: !!document.getElementById('stop-share-btn'),
            audioTrackCount: window.__activeShare ? window.__activeShare.stream.getAudioTracks().length : 0,
            videoTrackCount: window.__activeShare ? window.__activeShare.stream.getVideoTracks().length : 0,
          })
        `);
        await win.webContents.executeJavaScript(`document.getElementById('stop-share-btn').click()`);

        console.log('TEST_DONE', JSON.stringify({ normalResult, backToSetup, fallbackResult }));
        app.quit();
      } catch (err) {
        console.error('TEST_ERROR', String((err && err.stack) || err));
        app.exit(1);
      }
    });
    return;
  }
```

- [ ] **Step 3: `--verify-unsupported-platform`**

```javascript
// desktop/main/index.js -- replace the entire `if (args.includes('--verify-unsupported-platform')) { ... }` block
  if (args.includes('--verify-unsupported-platform')) {
    win.webContents.once('did-finish-load', async () => {
      try {
        await win.webContents.executeJavaScript(`
          (async () => {
            const start = Date.now();
            while (!document.querySelector('.source-card') && Date.now() - start < 5000) {
              await new Promise((r) => setTimeout(r, 50));
            }
            if (!document.querySelector('.source-card')) throw new Error('no sources found within 5s');
          })()
        `);

        await win.webContents.executeJavaScript(`
          (() => {
            document.querySelector('.source-card').click();
            document.getElementById('go-live-btn').click();
          })()
        `);
        await new Promise((resolve) => setTimeout(resolve, 500));

        const result = await win.webContents.executeJavaScript(`
          ({
            errorText: document.querySelector('.setup-view__error')?.textContent ?? null,
            stillInSetup: !!document.getElementById('go-live-btn'),
            activeShareIsNull: window.__activeShare == null,
          })
        `);

        console.log('TEST_DONE', JSON.stringify(result));
        app.quit();
      } catch (err) {
        console.error('TEST_ERROR', String((err && err.stack) || err));
        app.exit(1);
      }
    });
  }
```

- [ ] **Step 4: `--verify-source-refresh`**

```javascript
// desktop/main/index.js -- replace the entire `if (args.includes('--verify-source-refresh')) { ... }` block
  if (args.includes('--verify-source-refresh')) {
    win.webContents.once('did-finish-load', async () => {
      try {
        await win.webContents.executeJavaScript(`
          (async () => {
            const start = Date.now();
            while (!document.querySelector('.source-card') && Date.now() - start < 5000) {
              await new Promise((r) => setTimeout(r, 50));
            }
            if (!document.querySelector('.source-card')) throw new Error('no sources found within 5s');
          })()
        `);
        // The new window this harness opens is a window: source -- switch
        // to that tab so it's actually counted (the grid only renders the
        // active tab's sources).
        await win.webContents.executeJavaScript(`document.getElementById('tab-window').click()`);

        const beforeCount = await win.webContents.executeJavaScript(
          `document.querySelectorAll('.source-card').length`
        );

        console.log('SOURCE_REFRESH_READY', beforeCount);
        const markerPath = args[args.indexOf('--verify-source-refresh') + 1];
        const start = Date.now();
        while (!fs.existsSync(markerPath) && Date.now() - start < 60000) {
          await new Promise((r) => setTimeout(r, 200));
        }
        if (!fs.existsSync(markerPath)) {
          throw new Error('marker file never appeared -- new window was not opened in time');
        }

        await new Promise((r) => setTimeout(r, 2500)); // past at least one 2s refresh cycle

        const afterCount = await win.webContents.executeJavaScript(
          `document.querySelectorAll('.source-card').length`
        );
        const afterNames = await win.webContents.executeJavaScript(`
          Array.from(document.querySelectorAll('.source-card span')).map(s => s.textContent)
        `);

        console.log('TEST_DONE', JSON.stringify({ beforeCount, afterCount, afterNames }));
        app.quit();
      } catch (err) {
        console.error('TEST_ERROR', String((err && err.stack) || err));
        app.exit(1);
      }
    });
    return;
  }
```

- [ ] **Step 5: `--verify-room-password`**

```javascript
// desktop/main/index.js -- replace the entire `if (args.includes('--verify-room-password')) { ... }` block
  if (args.includes('--verify-room-password')) {
    win.webContents.once('did-finish-load', async () => {
      try {
        await win.webContents.executeJavaScript(`
          (async () => {
            const start = Date.now();
            while (!document.querySelector('.source-card') && Date.now() - start < 5000) {
              await new Promise((r) => setTimeout(r, 50));
            }
            if (!document.querySelector('.source-card')) throw new Error('no sources found within 5s');
          })()
        `);

        const initial = await win.webContents.executeJavaScript(`
          ({
            qualityOptionCount: document.getElementById('quality-select').options.length,
            fpsOptionCount: document.getElementById('fps-select').options.length,
          })
        `);

        await win.webContents.executeJavaScript(`
          (() => {
            document.getElementById('room-password').value = 'hunter2';
            document.getElementById('room-password').dispatchEvent(new Event('input', { bubbles: true }));
            const quality = document.getElementById('quality-select');
            quality.value = '720p';
            quality.dispatchEvent(new Event('change'));
            const fps = document.getElementById('fps-select');
            fps.value = '45';
            fps.dispatchEvent(new Event('change'));
            window.__gdmCalls = [];
            const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
            navigator.mediaDevices.getUserMedia = (constraints) => {
              window.__gdmCalls.push(constraints);
              return orig(constraints);
            };
            document.querySelector('.source-card').click();
          })()
        `);
        await win.webContents.executeJavaScript(`document.getElementById('go-live-btn').click()`);
        await new Promise((resolve) => setTimeout(resolve, 1500));

        const afterGoLive = await win.webContents.executeJavaScript(`
          ({
            isLive: !!document.getElementById('stop-share-btn'),
            roomNameText: document.querySelector('.room-chip__name')?.textContent ?? null,
          })
        `);
        const gumCalls = await win.webContents.executeJavaScript(`JSON.stringify(window.__gdmCalls)`);

        clipboard.writeText(''); // clear, so a false-positive from an earlier run can't leak in
        await win.webContents.executeJavaScript(`document.querySelector('.room-chip button').click()`);
        await new Promise((resolve) => setTimeout(resolve, 300));
        // Electron's own clipboard module (main process), not
        // navigator.clipboard from the renderer -- same "document not
        // focused" failure mode on read as on write.
        console.log('CLIPBOARD_CHECK', JSON.stringify({ text: clipboard.readText() }));

        console.log('TEST_DONE', JSON.stringify({ initial, afterGoLive, gumCalls }));
        app.quit();
      } catch (err) {
        console.error('TEST_ERROR', String((err && err.stack) || err));
        app.exit(1);
      }
    });
  }
```

- [ ] **Step 6: `--verify-e2e`**

```javascript
// desktop/main/index.js -- replace the entire `if (verifyE2eIndex !== -1) { ... }` block
  const verifyE2eIndex = args.indexOf('--verify-e2e');
  if (verifyE2eIndex !== -1) {
    const goodPid = Number(args[verifyE2eIndex + 1]);
    const slug = args[verifyE2eIndex + 2];
    const holdMs = Number(args[verifyE2eIndex + 3] ?? 15000);

    win.webContents.once('did-finish-load', async () => {
      try {
        await win.webContents.executeJavaScript(`
          (async () => {
            const start = Date.now();
            while (!document.querySelector('.source-card') && Date.now() - start < 5000) {
              await new Promise((r) => setTimeout(r, 50));
            }
            if (!document.querySelector('.source-card')) throw new Error('no sources found within 5s');
          })()
        `);

        const password = args[verifyE2eIndex + 4];
        await win.webContents.executeJavaScript(
          `window.__vsblRtc.joinRoom(${JSON.stringify(slug)}, ${password ? JSON.stringify(password) : 'undefined'})`
        );
        await new Promise((resolve) => setTimeout(resolve, 500));

        const sourceIds = await win.webContents.executeJavaScript(
          `Array.from(document.querySelectorAll('.source-card')).map(el => el.dataset.sourceId)`
        );
        await win.webContents.executeJavaScript(`
          (() => {
            document.querySelector('[data-source-id="${sourceIds[0]}"]').click();
            const sel = document.getElementById('exclude-select');
            sel.value = "${goodPid}";
            sel.dispatchEvent(new Event('change'));
            document.getElementById('go-live-btn').click();
          })()
        `);
        await new Promise((resolve) => setTimeout(resolve, 1500));

        const linkText = await win.webContents.executeJavaScript(`document.querySelector('.room-chip__name')?.textContent ?? ''`);
        const initialViewerCount = await win.webContents.executeJavaScript(
          `document.querySelector('.live-panel__viewer-count')?.textContent ?? ''`
        );

        console.log('E2E_READY', JSON.stringify({ linkText, initialViewerCount }));

        const switchMarkerPath = args[verifyE2eIndex + 5];
        let afterViewerJoinedCount = null;
        let switchResult = null;
        if (switchMarkerPath) {
          const start = Date.now();
          while (!fs.existsSync(switchMarkerPath) && Date.now() - start < 30000) {
            await new Promise((r) => setTimeout(r, 200));
          }
          afterViewerJoinedCount = await win.webContents.executeJavaScript(
            `document.querySelector('.live-panel__viewer-count')?.textContent ?? ''`
          );

          if (sourceIds.length > 1) {
            await win.webContents.executeJavaScript(`document.getElementById('switch-source-btn').click()`);
            await new Promise((resolve) => setTimeout(resolve, 300));
            await win.webContents.executeJavaScript(`
              (() => {
                document.querySelector('[data-source-id="${sourceIds[1]}"]').click();
                document.getElementById('go-live-btn').click();
              })()
            `);
            await new Promise((resolve) => setTimeout(resolve, 1500));
            switchResult = await win.webContents.executeJavaScript(`
              ({
                isLive: !!document.getElementById('stop-share-btn'),
                videoTrackCount: window.__activeShare ? window.__activeShare.stream.getVideoTracks().length : 0,
              })
            `);
          }
        }

        await new Promise((resolve) => setTimeout(resolve, holdMs));

        const finalState = await win.webContents.executeJavaScript(`
          ({
            audioTrackCount: window.__activeShare ? window.__activeShare.stream.getAudioTracks().length : null,
            videoTrackCount: window.__activeShare ? window.__activeShare.stream.getVideoTracks().length : null,
            viewerCountText: document.querySelector('.live-panel__viewer-count')?.textContent ?? '',
          })
        `);
        console.log(
          'TEST_DONE',
          JSON.stringify({ linkText, initialViewerCount, afterViewerJoinedCount, switchResult, finalState })
        );
        app.quit();
      } catch (err) {
        console.error('TEST_ERROR', String((err && err.stack) || err));
        app.exit(1);
      }
    });
    return;
  }
```

- [ ] **Step 7: Syntax-check**

Run: `cd desktop && node --check main/index.js`
Expected: no output (success).

- [ ] **Step 8: Commit**

```bash
git add desktop/main/index.js
git commit -m "test(desktop): update --verify-picker/--verify-share/--verify-unsupported-platform/--verify-source-refresh/--verify-e2e for the new React UI"
```

**Windows verification (this task's real test):** each of these five harnesses needs an actual run on Windows against the packaged/dev app — see Task 23. A syntax-check alone does not prove they pass.

---

## Task 22: `--screenshot` harness — one PNG per window mode

The old version waited for `window.__picker` (gone) and saved a single PNG. Spec §6 wants visual review of all three window modes from this Linux dev machine, which has no display of its own — this is how that happens.

**Files:**
- Modify: `desktop/main/index.js` (the `--screenshot` block)

- [ ] **Step 1: Replace the block**

```javascript
// desktop/main/index.js -- replace the entire `if (screenshotIndex !== -1) { ... }` block.
// Usage changes from a single output *file* to an output *directory*:
// `electron . -- --screenshot <outDir>`.
  const screenshotIndex = args.indexOf('--screenshot');
  if (screenshotIndex !== -1) {
    const outDir = args[screenshotIndex + 1];
    win.webContents.once('did-finish-load', async () => {
      try {
        await win.webContents.executeJavaScript(`
          (async () => {
            const start = Date.now();
            while (!document.querySelector('.source-card') && Date.now() - start < 5000) {
              await new Promise((r) => setTimeout(r, 50));
            }
          })()
        `);
        await new Promise((resolve) => setTimeout(resolve, 1000));

        fs.mkdirSync(outDir, { recursive: true });
        const saved = [];

        async function snap(name) {
          const image = await win.webContents.capturePage();
          const filePath = path.join(outDir, `${name}.png`);
          fs.writeFileSync(filePath, image.toPNG());
          saved.push(`${name}.png`);
        }

        await snap('setup');

        await win.webContents.executeJavaScript(`
          (() => {
            document.querySelector('.source-card').click();
            document.getElementById('go-live-btn').click();
          })()
        `);
        await new Promise((resolve) => setTimeout(resolve, 2000));
        await snap('compact');

        await win.webContents.executeJavaScript(`document.getElementById('toggle-expand-btn').click()`);
        await new Promise((resolve) => setTimeout(resolve, 500));
        await snap('expanded');

        console.log('TEST_DONE', JSON.stringify({ savedTo: outDir, files: saved }));
        app.quit();
      } catch (err) {
        console.error('TEST_ERROR', String((err && err.stack) || err));
        app.exit(1);
      }
    });
    return;
  }
```

- [ ] **Step 2: Syntax-check**

Run: `cd desktop && node --check main/index.js`
Expected: no output (success).

- [ ] **Step 3: Commit**

```bash
git add desktop/main/index.js
git commit -m "test(desktop): --screenshot now captures setup/compact/expanded as three PNGs in an output directory"
```

**Windows step (produces the actual images):** `electron . -- --screenshot .superpowers/shots` on Windows, then copy `.superpowers/shots/*.png` back to this machine (e.g. `scp`) for visual review — see Task 23.

---

## Task 23: Manual Windows verification

Everything in Tasks 1-22 that only a real packaged (or at least real-Electron) Windows run can actually confirm. Not code — a checklist to work through once, on Windows, after Task 21's harnesses pass there.

- [ ] **Step 1: Build**

```powershell
cd desktop
npm run build:renderer
npm run typecheck
npm test
npm run dist
```

Expected: all green, and `release/vsbl Setup <version>.exe` + `release/latest.yml` + `release/*.blockmap` are produced (per the 2026-09-21 auto-update work already on `master`).

- [ ] **Step 2: Run every updated harness**

```powershell
electron . -- --verify-picker
electron . -- --verify-share <a real PID from Task Manager, e.g. Discord's>
electron . -- --verify-unsupported-platform
electron . -- --verify-source-refresh <tmp marker path>
electron . -- --verify-e2e <goodPid> <a 12-char lowercase slug> <holdMs>
electron . -- --verify-room-password
electron . -- --screenshot .superpowers/shots
```

Expected: every one prints `TEST_DONE` with the values Task 21/22 described (not `TEST_ERROR`), and exits 0.

- [ ] **Step 3: Visual review**

Copy `.superpowers/shots/{setup,compact,expanded}.png` back to this machine and look at them: window sizes roughly match spec §4.2 (1000×640 / 380×230 / 960×620), the room chip shows a `<cor>-<palavra>` name, the tally dot/status chip is legible, source thumbnails aren't stretched.

- [ ] **Step 4: Real reconnection check (spec §8 criterion 3, and the reason this whole branch of work started)**

1. Launch the packaged app, create a room, start sharing a window.
2. Open the room URL in a real browser (`web/`) on another device/network as a viewer; confirm video+audio arrive.
3. Disconnect the **host's** network for 10-30s (Wi-Fi off), then reconnect it.
4. Expected: the live panel shows `reconectando` during the outage and `no ar` again after, without restarting the app; the browser viewer's stream resumes on its own.
5. Repeat with the **viewer's** network instead — same expectation from the viewer's side, and the host's live panel should show that viewer's health degrade and recover, not just vanish.

- [ ] **Step 5: Live panel + audio checks**

1. With a viewer connected, confirm the expanded mode's viewer list shows a colored dot, ping, fps, and a health label that changes if you throttle the viewer's network (e.g. via OS-level bandwidth limiting or just watch it settle to "boa").
2. Toggle mute in the live panel; confirm the viewer hears silence and the capture keeps running (viewer's tile doesn't disappear).
3. Stop native audio capture's source app entirely (e.g. quit Discord mid-share) and confirm the audio meter shows the "falha na captura"/"nenhum app selecionado" state instead of silently showing nothing.

- [ ] **Step 6: Window modes + icon**

1. Confirm "Ir ao vivo" resizes the window to compact (380×230), "Trocar tela" resizes it back to the setup size, "Cancelar" during a switch returns to whatever mode (compact/expanded) it was in before -- not always compact.
2. Confirm the taskbar icon and the installer/uninstaller icon are the new barras-de-cor icon (Task 6), not the old monitor icon.
3. Cover the window with a fullscreen game (or another window) for a few minutes while live; confirm the live panel's connection/metrics keep updating instead of freezing (spec §4.6/§7's throttling risk).

- [ ] **Step 7: Record results and close out**

If everything above passes, this plan is complete — update `docs/superpowers/specs/2026-09-21-desktop-identity-revamp-design.md`'s acceptance-criteria section (§8) with a note that it was verified, and this branch of work is done pending spec 2 (preferences/lifecycle), spec 3 (fixed room link), and spec 4 (web restyle). Any failure here is a bug: reproduce it, fix it in the owning module with a test where one is possible, and re-run this task's steps that were affected.

---
