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
