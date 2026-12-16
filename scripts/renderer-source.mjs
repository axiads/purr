// Row 53 (renderer domains refactor): src/renderer/src/main.ts is now the
// composition root, and the code it used to hold lives under
// src/renderer/src/shell/ and src/renderer/src/domains/. The source-pinning
// checks that read main.ts read this instead: main.ts followed by every
// .ts file of shell/ and domains/ (sorted, so the order is stable).
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '../src/renderer/src')

function walk(dir) {
  let out = []
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out = out.concat(walk(p))
    else if (name.endsWith('.ts')) out.push(p)
  }
  return out
}

export function rendererMainFiles() {
  const files = [join(SRC, 'main.ts')]
  for (const sub of ['shell', 'domains']) {
    try { files.push(...walk(join(SRC, sub))) } catch { /* not there yet */ }
  }
  return files
}

export function rendererMainSource() {
  return rendererMainFiles().map((f) => readFileSync(f, 'utf8')).join('\n')
}
