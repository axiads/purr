import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectCsvSeparator, parseCsv } from '../src/main/domains/documents/internal/parsers/csv.ts'
import { buildDocDigest } from '../src/main/domains/documents/internal/parsers/digest.ts'
import { walkTree } from '../src/main/domains/documents/internal/codeTools.ts'

function originalSeparator(text) {
  const lines = text.split(/\r\n|\r|\n/).slice(0, 20)
  let best = ','
  let bestCount = -1
  for (const candidate of [',', ';', '\t']) {
    let count = 0
    for (const line of lines) {
      let quoted = false
      for (const char of line) {
        if (char === '"') quoted = !quoted
        else if (!quoted && char === candidate) count++
      }
    }
    if (count > bestCount) { best = candidate; bestCount = count }
  }
  return best
}

function originalDigest(text) {
  const lines = []
  for (const raw of text.split('\n')) {
    const line = raw.trim().replace(/\s+/g, ' ')
    if (!line) continue
    lines.push(line)
    if (lines.length >= 8) break
  }
  return lines.join(' ').slice(0, 600)
}

test('CSV sampling preserves the first twenty physical lines and quoted separator behavior', () => {
  for (const ending of ['\n', '\r\n', '\r']) {
    for (const separator of [',', ';', '\t']) {
      const head = Array.from({ length: 20 }, (_, i) => `${i}${separator}"quoted,;\tvalue"`).join(ending)
      const text = head + ending + 'a,b,c,d,e,f,g,h,i,j'.repeat(5000)
      assert.equal(detectCsvSeparator(text), originalSeparator(text))
      assert.equal(detectCsvSeparator(text), separator)
    }
  }
  for (const text of ['', 'a', '"a,b";c\n"d\ne";f', 'a;b\r\nc;d', 'a,b;c']) {
    assert.equal(detectCsvSeparator(text), originalSeparator(text))
  }
  assert.deepEqual(parseCsv('a;"b\nc"\r\nd;"e;f"'), [['a', 'b\nc'], ['d', 'e;f']])
})

test('document digests preserve empty-line handling, Unicode whitespace and truncation', () => {
  for (const text of ['', '\n\n\r\n', '   ', '\n\t Heading\u00a0 words\r\n\nSecond line', 'a'.repeat(1000), '\n'.repeat(10000) + 'last', Array.from({ length: 10000 }, (_, i) => i % 3 ? `Paragraph ${i}\t words` : ' ').join('\n')]) {
    assert.equal(buildDocDigest(text), originalDigest(text))
  }
})

test('search walks omit sizes while retaining ordering, exclusions, symlinks and caps', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'purr-search-walk-'))
  try {
    await mkdir(join(dir, 'src'))
    await mkdir(join(dir, 'node_modules'))
    await writeFile(join(dir, 'node_modules', 'excluded.ts'), 'never searched')
    await writeFile(join(dir, 'src', 'a.ts'), 'export const value = 42')
    await writeFile(join(dir, 'src', 'b.md'), 'Document')
    await writeFile(join(dir, 'src', 'c.png'), 'binary')
    if (process.platform !== 'win32') await symlink(join(dir, 'src'), join(dir, 'linked'))
    const normalize = (walk) => ({ ...walk, entries: walk.entries.map(({ size, ...entry }) => entry) })
    for (const maxEntries of [1, 100]) {
      const opts = { fileFilter: 'code', sniffFiles: false, maxEntries }
      const listing = await walkTree(dir, opts)
      const search = await walkTree(dir, { ...opts, includeSizes: false })
      assert.deepEqual(normalize(search), normalize(listing))
      assert.ok(search.entries.every((entry) => entry.size === undefined))
      if (maxEntries === 100) {
        assert.ok(listing.entries.find((entry) => entry.rel === 'src/a.ts').size > 0)
        assert.ok(search.entries.every((entry) => !entry.rel.includes('excluded') && !entry.rel.endsWith('.png')))
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})
