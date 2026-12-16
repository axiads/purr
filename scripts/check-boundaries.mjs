#!/usr/bin/env node
/**
 * Domain boundary gate (refactor C, phase 5). Zero dependencies: reads every
 * src/**\/*.ts file, extracts its relative import specifiers (static import /
 * export ... from, side-effect imports, dynamic import() and inline
 * import('...').Type expressions) and checks two rules for the domains under
 * any `domains/<name>/` folder (src/main/domains/*, src/renderer/src/domains/*):
 *
 *   1. no file outside a domain imports anything inside that domain's
 *      internal/ folder (a domain is used through its root files: index.ts and
 *      the narrow root entries such as pure.ts / browser.ts / ipc.ts);
 *   2. the graph of imports between domains has no cycle. In src/main type-only
 *      imports count too (a type cycle is still a design cycle); in the
 *      renderer only runtime imports count, because its domains route their
 *      back edges through the shell's UI bus or a hook the composition root
 *      sets and keep only erased `import type` edges back (row 53, C1 design);
 *      renderer type-only cycles are printed as information;
 *   3. src/renderer/src/shell/ never imports a domain (the domains build on
 *      the shell);
 *   4. every domain folder has its public index.ts.
 *
 * Row 53 integration: this one gate replaces the renderer-only
 * check-renderer-boundaries.mjs of track C1 (same rules, folded in).
 *
 * The rules are first run on synthetic samples (positive and negative
 * controls), so a scanner that silently finds nothing fails the gate.
 *
 * Run: node scripts/check-boundaries.mjs   (exit 1 on any violation)
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, dirname, resolve, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Relative imports of one source text: [{ spec, typeOnly }]. Type-only:
 * `import type` / `export type`, `import { type A, type B }`, and an inline
 * `import('...').T` type expression (a dynamic `import('...')` call is runtime).
 */
export function importEdges(source) {
  const out = []
  const fromRe = /\b(import|export)\s+(type\s+)?([^'"`;]*?)\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]/g
  for (const m of source.matchAll(fromRe)) {
    let typeOnly = !!m[2]
    const clause = m[3].trim()
    if (!typeOnly && /^\{[\s\S]*\}$/.test(clause)) {
      const names = clause.slice(1, -1).split(',').map((n) => n.trim()).filter(Boolean)
      typeOnly = names.length > 0 && names.every((n) => n.startsWith('type '))
    }
    out.push({ spec: m[4], typeOnly })
  }
  for (const m of source.matchAll(/^\s*import\s*['"](\.{1,2}\/[^'"]+)['"]/gm)) out.push({ spec: m[1], typeOnly: false })
  for (const m of source.matchAll(/\bimport\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)(\s*\.\s*(\w+))?/g)) {
    out.push({ spec: m[1], typeOnly: !!m[3] && m[3] !== 'then' && m[3] !== 'catch' })
  }
  return out
}

/** Relative specifiers of one source text. */
export function importSpecifiers(source) {
  return importEdges(source).map((e) => e.spec)
}

const isRenderer = (p) => p.startsWith('src/renderer/')
const SHELL_DIR = 'src/renderer/src/shell/'

/** The domain a path belongs to: { key, internal } or null. */
export function domainOf(relPath) {
  const parts = relPath.split(/[\\/]/)
  const i = parts.lastIndexOf('domains')
  if (i < 0 || i + 2 >= parts.length) return null
  return { key: parts.slice(0, i + 2).join('/'), internal: parts[i + 2] === 'internal' && i + 3 < parts.length }
}

/**
 * Checks a module graph. `edges` is a list of { from, to, typeOnly? } repo-relative paths.
 * Returns { internalViolations, shellViolations, cycles, typeCycles, domainEdges }.
 */
export function checkGraph(edges) {
  const internalViolations = []
  const shellViolations = []
  const domainEdges = new Map()
  const allDomainEdges = new Map()
  const add = (map, a, b, e) => {
    if (!map.has(a)) map.set(a, new Map())
    if (!map.get(a).has(b)) map.get(a).set(b, e)
  }
  for (const { from, to, typeOnly } of edges) {
    const df = domainOf(from)
    const dt = domainOf(to)
    if (!dt) continue
    if (dt.internal && (!df || df.key !== dt.key)) internalViolations.push(`${from} -> ${to}`)
    if (from.startsWith(SHELL_DIR)) shellViolations.push(`${from} -> ${to}`)
    if (df && df.key !== dt.key) {
      add(allDomainEdges, df.key, dt.key, `${from} -> ${to}`)
      if (!(typeOnly && isRenderer(from))) add(domainEdges, df.key, dt.key, `${from} -> ${to}`)
    }
  }
  const cycles = sccCycles(domainEdges)
  const typeCycles = sccCycles(allDomainEdges).filter((c) => !cycles.some((k) => k.join() === c.join()))
  return { internalViolations, shellViolations, cycles, typeCycles, domainEdges, allDomainEdges }
}

/** Tarjan's strongly connected components; every component of more than one node is a cycle. */
function sccCycles(domainEdges) {
  const nodes = new Set([...domainEdges.keys(), ...[...domainEdges.values()].flatMap((m) => [...m.keys()])])
  let index = 0
  const idx = new Map()
  const low = new Map()
  const stack = []
  const onStack = new Set()
  const cycles = []
  const strong = (v) => {
    idx.set(v, index); low.set(v, index); index++
    stack.push(v); onStack.add(v)
    for (const w of domainEdges.get(v)?.keys() ?? []) {
      if (!idx.has(w)) { strong(w); low.set(v, Math.min(low.get(v), low.get(w))) }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v), idx.get(w)))
    }
    if (low.get(v) === idx.get(v)) {
      const comp = []
      let w
      do { w = stack.pop(); onStack.delete(w); comp.push(w) } while (w !== v)
      if (comp.length > 1) cycles.push(comp.sort())
    }
  }
  for (const v of [...nodes].sort()) if (!idx.has(v)) strong(v)
  return cycles
}

function selfTest() {
  const failures = []
  const expect = (cond, msg) => { if (!cond) failures.push(msg) }
  const specs = importSpecifiers([
    "import { a } from './x'",
    "import type { T } from '../y/index'",
    "export { b } from './z'",
    "export * from './w'",
    "import {\n  c,\n  d,\n} from '../multi'",
    "import './side'",
    "const m = await import('./dyn')",
    "let t: import('../inline').T",
    "import { readFileSync } from 'node:fs'",
  ].join('\n'))
  for (const s of ['./x', '../y/index', './z', './w', '../multi', './side', './dyn', '../inline']) expect(specs.includes(s), `scanner misses ${s}`)
  expect(!specs.includes('node:fs'), 'scanner reports a bare package specifier')
  const bad = checkGraph([
    { from: 'src/main/domains/a/internal/x.ts', to: 'src/main/domains/b/internal/y.ts' },
    { from: 'src/main/domains/b/index.ts', to: 'src/main/domains/a/index.ts' },
    { from: 'src/main/index.ts', to: 'src/main/domains/c/internal/z.ts' },
  ])
  expect(bad.internalViolations.length === 2, 'positive control: two internal/ imports from outside must be flagged')
  expect(bad.cycles.length === 1 && bad.cycles[0].join() === 'src/main/domains/a,src/main/domains/b', 'positive control: the a <-> b cycle must be flagged')
  const good = checkGraph([
    { from: 'src/main/domains/a/internal/x.ts', to: 'src/main/domains/a/internal/y.ts' },
    { from: 'src/main/domains/a/internal/x.ts', to: 'src/main/domains/b/index.ts' },
    { from: 'src/main/domains/b/pure.ts', to: 'src/main/domains/b/internal/q.ts' },
    { from: 'src/main/index.ts', to: 'src/main/domains/a/index.ts' },
  ])
  expect(good.internalViolations.length === 0 && good.cycles.length === 0, 'negative control: a clean graph must pass')
  const typeSpecs = importEdges([
    "import type { A } from './ta'",
    "import { type B, type C } from './tb'",
    "import { type D, e } from './rc'",
    "let x: import('./ti').T",
    "const y = await import('./rd')",
  ].join('\n'))
  const typeOf = (s) => typeSpecs.find((e) => e.spec === s)?.typeOnly
  expect(typeOf('./ta') === true && typeOf('./tb') === true && typeOf('./ti') === true, 'scanner must mark type-only imports')
  expect(typeOf('./rc') === false && typeOf('./rd') === false, 'scanner must mark runtime imports')
  const r = 'src/renderer/src/domains/'
  const rTypeBack = checkGraph([
    { from: r + 'a/internal/x.ts', to: r + 'b/index.ts' },
    { from: r + 'b/internal/y.ts', to: r + 'a/index.ts', typeOnly: true },
  ])
  expect(rTypeBack.cycles.length === 0 && rTypeBack.typeCycles.length === 1, 'renderer: a type-only back edge is information, not a cycle')
  const rRuntime = checkGraph([
    { from: r + 'a/internal/x.ts', to: r + 'b/index.ts' },
    { from: r + 'b/internal/y.ts', to: r + 'a/index.ts' },
  ])
  expect(rRuntime.cycles.length === 1, 'positive control: a renderer runtime cycle must be flagged')
  const mType = checkGraph([
    { from: 'src/main/domains/a/internal/x.ts', to: 'src/main/domains/b/index.ts' },
    { from: 'src/main/domains/b/internal/y.ts', to: 'src/main/domains/a/index.ts', typeOnly: true },
  ])
  expect(mType.cycles.length === 1, 'positive control: a src/main type cycle must be flagged')
  const shell = checkGraph([{ from: 'src/renderer/src/shell/bus.ts', to: r + 'a/index.ts', typeOnly: true }])
  expect(shell.shellViolations.length === 1, 'positive control: shell/ importing a domain must be flagged')
  return failures
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) { if (name !== 'node_modules') walk(p, out) }
    else if (name.endsWith('.ts')) out.push(p)
  }
  return out
}

function resolveSpec(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec)
  for (const c of [base, base + '.ts', join(base, 'index.ts')]) if (existsSync(c) && statSync(c).isFile()) return c
  return null
}

const selfFailures = selfTest()
if (selfFailures.length) {
  for (const f of selfFailures) console.error('FAIL  self-test: ' + f)
  process.exit(1)
}

const edges = []
const unresolved = []
for (const file of walk(join(root, 'src'))) {
  const from = relative(root, file).split(sep).join('/')
  for (const { spec, typeOnly } of importEdges(readFileSync(file, 'utf8'))) {
    const target = resolveSpec(file, spec)
    if (!target) { if (!/\.(json|css|html|svg|png)$/.test(spec)) unresolved.push(`${from}: ${spec}`); continue }
    edges.push({ from, to: relative(root, target).split(sep).join('/'), typeOnly })
  }
}
const { internalViolations, shellViolations, cycles, typeCycles, domainEdges, allDomainEdges } = checkGraph(edges)
const shortName = (k) => (isRenderer(k) ? 'renderer:' : 'main:') + k.split('/').pop()
for (const [d, out] of [...domainEdges].sort()) console.log(`${shortName(d)} -> ${[...out.keys()].map(shortName).sort().join(', ')}`)
let failed = false
const missingIndex = []
for (const dir of ['src/main/domains', 'src/renderer/src/domains']) {
  const abs = join(root, dir)
  if (!existsSync(abs)) continue
  for (const d of readdirSync(abs)) {
    if (statSync(join(abs, d)).isDirectory() && !existsSync(join(abs, d, 'index.ts'))) missingIndex.push(`${dir}/${d}`)
  }
}
for (const v of internalViolations) { console.error('FAIL  import into another domain\'s internal/: ' + v); failed = true }
for (const v of shellViolations) { console.error('FAIL  renderer shell/ imports a domain: ' + v); failed = true }
for (const d of missingIndex) { console.error('FAIL  domain without its public index.ts: ' + d); failed = true }
for (const c of typeCycles) console.log(`info: renderer type-only domain cycle (erased at build): ${c.map(shortName).join(' <-> ')}`)
for (const c of cycles) {
  const detail = c.map((d) => [...(domainEdges.get(d) ?? new Map())].filter(([t]) => c.includes(t)).map(([, e]) => e)).flat()
  console.error(`FAIL  domain cycle: ${c.join(' <-> ')}\n        ${detail.join('\n        ')}`)
  failed = true
}
for (const u of unresolved) console.warn('WARN  unresolved import: ' + u)
console.log(`${edges.length} imports scanned, ${allDomainEdges.size} domains with outgoing edges, ${internalViolations.length} internal/ violations, ${shellViolations.length} shell violations, ${missingIndex.length} domains without index.ts, ${cycles.length} cycles`)
if (failed) process.exit(1)
console.log('BOUNDARIES_OK')
