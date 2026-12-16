// Generates build/icon.ico and build/icon.icns from build/icon.svg.
//
// Rendering and the ICO container use ImageMagick (RSVG delegate, already
// present on the build machine); the ICNS container is assembled here with
// pure Node built-ins, so the generator adds no runtime dependency.
// The generated binaries are committed: regenerating them is only needed
// when build/icon.svg changes.
//
// Usage: node scripts/make-icons.mjs
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const svg = join(root, 'build', 'icon.svg');
const tmp = join(root, 'build', '.icon-tmp');

const MAGICK = ['magick', 'convert'].find((c) => {
  try { execFileSync(c, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; }
});
if (!MAGICK) { console.error('ImageMagick (magick/convert) not found'); process.exit(1); }

rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });

// '-background none' must come BEFORE the SVG is read: placed after it, the
// SVG is rasterised on the default white canvas and the rounded corners come
// out opaque white (seen on macOS in 0.1.1 and 0.1.2).
// macOS icons follow Apple's grid: the artwork is 824 px inside a 1024 px
// canvas (about 10% transparent margin), so purr is not drawn larger than
// the other apps in the Dock and Finder.
function renderPng(size, macGrid = false) {
  const out = join(tmp, `icon-${size}${macGrid ? '-mac' : ''}.png`);
  const art = macGrid ? Math.round((size * 824) / 1024) : size;
  execFileSync(MAGICK, ['-background', 'none', svg, '-resize', `${art}x${art}`, '-gravity', 'center', '-extent', `${size}x${size}`, 'PNG32:' + out], { stdio: 'ignore' });
  return readFileSync(out);
}

// ---------- ICO: written by ImageMagick's native ICO encoder ----------
// NSIS rejects .ico files whose image payloads are raw PNGs, so the ICO is
// produced by ImageMagick (BMP-encoded payloads); only the ICNS container
// is assembled here with pure Node built-ins.
{
  execFileSync(MAGICK, ['-background', 'none', svg, '-define', 'icon:auto-resize=16,24,32,48,64,128,256', join(root, 'build', 'icon.ico')], { stdio: 'ignore' });
  console.log('wrote build/icon.ico (16, 24, 32, 48, 64, 128, 256 px, ImageMagick ICO)');
}

// ---------- ICNS: 'icns' magic + total size, then type/length/PNG entries ----------
// ic07=128, ic08=256, ic09=512, ic10=512@2x (1024). PNG payloads are accepted
// by macOS for these types (the standard png2icns layout).
const ICNS_ENTRIES = [
  ['ic07', 128],
  ['ic08', 256],
  ['ic09', 512],
  ['ic10', 1024],
];
{
  const entries = ICNS_ENTRIES.map(([type, size]) => ({ type, data: renderPng(size, true) }));
  const total = 8 + entries.reduce((n, e) => n + 8 + e.data.length, 0);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'ascii');
  head.writeUInt32BE(total, 4);
  const parts = [head];
  for (const e of entries) {
    const t = Buffer.alloc(8);
    t.write(e.type, 0, 'ascii');
    t.writeUInt32BE(8 + e.data.length, 4);
    parts.push(t, e.data);
  }
  writeFileSync(join(root, 'build', 'icon.icns'), Buffer.concat(parts));
  console.log(`wrote build/icon.icns (${ICNS_ENTRIES.map((e) => e[1]).join(', ')} px)`);
}

rmSync(tmp, { recursive: true, force: true });