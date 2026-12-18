#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Unit tests for row 05 (shell-edit): run_shell and edit_file through
 * executeTool, exactly as the loop calls them. tools.ts pulls in files.ts,
 * which imports electron at module level, so 'electron' is mapped to a stub
 * (the pattern of scripts/test-memory.mjs / test-projects.mjs).
 *
 * Everything runs in temporary directories; the owner's real purr profile is
 * never touched. Every check has a positive control where an empty pass would
 * be possible. Zero external dependencies. Run: node scripts/test-shell-edit.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { promises as fs, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const scriptDir = fileURLToPath(new URL('.', import.meta.url))

/* electron stub: only for the tools.ts -> files.ts module-level import
   (dialog / BrowserWindow); the tests never call them. */
const STUB = `
${fakeSecretStorageSource}
export const app = { getPath: () => '/tmp/purr-stub-userdata' }
export const dialog = {}
export const BrowserWindow = { fromWebContents: () => null, getAllWindows: () => [] }
export const ipcMain = { handle: () => {}, on: () => {} }
export const ipcRenderer = { send: () => {}, on: () => {}, invoke: async () => null }
export const contextBridge = { exposeInMainWorld: () => {} }
`
const stubUrl = 'data:text/javascript;base64,' + Buffer.from(STUB).toString('base64')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: stubUrl, shortCircuit: true }
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        try {
          return nextResolve(specifier + '.ts', context)
        } catch {
          /* let the original error propagate */
        }
      }
      throw e
    }
  },
})

const tools = await import('../src/main/domains/agent-runtime/internal/tools.ts')
const { executeTool, RUN_SHELL_MAX_OUTPUT_BYTES, EDIT_FILE_MAX_BYTES, RUN_SHELL_TIMEOUT_MS } = tools
const { RunCheckpoint, UNDO_MAX_FILE_BYTES } = await import('../src/main/domains/safety/internal/checkpoints.ts')
const { TRUNCATION_MARKER } = await import('../src/shared/truncate.ts')

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e.message}`)
  }
}

/** A fresh temporary work folder for one group of checks. */
async function freshDir(prefix) {
  const dir = await fs.mkdtemp(join(tmpdir(), prefix))
  return dir
}
const ctxFor = (workFolder, attachedFiles = []) => ({ workFolder, attachedFiles })
const call = (name, args) => ({ id: 'c-' + name, name, args })

/** The node binary, quoted so tokenizing it is safe wherever it lives. */
const NODE = `"${process.execPath}"`

/* ================= edit_file ================= */

await check('E1: edit_file replaces the single occurrence on disk (happy path)', async () => {
  const dir = await freshDir('purr-edit-')
  await fs.writeFile(join(dir, 'notes.md'), 'line one\nTARGET line\nline three\n', 'utf8')
  const r = await executeTool(call('edit_file', { path: 'notes.md', oldText: 'TARGET line', newText: 'EDITED line' }), ctxFor(dir))
  assert.equal(r.ok, true, `expected ok, got: ${r.observation}`)
  assert.equal(await fs.readFile(join(dir, 'notes.md'), 'utf8'), 'line one\nEDITED line\nline three\n')
  assert.ok(r.observation.includes('notes.md'), 'the observation names the file')
  // positive control: the very same read finds the OLD text nowhere and the
  // new text exactly once
  const after = await fs.readFile(join(dir, 'notes.md'), 'utf8')
  assert.ok(!after.includes('TARGET'))
  assert.equal(after.split('EDITED line').length - 1, 1)
  await fs.rm(dir, { recursive: true, force: true })
})

await check('E2: oldText not found -> error, file left untouched', async () => {
  const dir = await freshDir('purr-edit-')
  const original = 'line one\nline two\n'
  await fs.writeFile(join(dir, 'notes.md'), original, 'utf8')
  const r = await executeTool(call('edit_file', { path: 'notes.md', oldText: 'NOWHERE', newText: 'x' }), ctxFor(dir))
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('oldText not found'), `observation: ${r.observation}`)
  assert.equal(await fs.readFile(join(dir, 'notes.md'), 'utf8'), original)
  await fs.rm(dir, { recursive: true, force: true })
})

await check('E3: oldText not unique -> the exact N-occurrences error, file untouched', async () => {
  const dir = await freshDir('purr-edit-')
  const original = 'dup one\ndup two\n'
  await fs.writeFile(join(dir, 'notes.md'), original, 'utf8')
  const r = await executeTool(call('edit_file', { path: 'notes.md', oldText: 'dup', newText: 'x' }), ctxFor(dir))
  assert.equal(r.ok, false)
  assert.equal(r.observation, 'TOOL ERROR: oldText is not unique: 2 occurrences; include more surrounding context')
  assert.equal(await fs.readFile(join(dir, 'notes.md'), 'utf8'), original)
  // positive control: three occurrences report 3, not 2
  await fs.writeFile(join(dir, 'three.md'), 'dup\n\ndup\n\ndup\n', 'utf8')
  const r3 = await executeTool(call('edit_file', { path: 'three.md', oldText: 'dup', newText: 'x' }), ctxFor(dir))
  assert.ok(r3.observation.includes('3 occurrences'), r3.observation)
  await fs.rm(dir, { recursive: true, force: true })
})

await check('E4: occurrences are counted OVERLAPPING (indexOf from the previous hit + 1)', async () => {
  const dir = await freshDir('purr-edit-')
  // 'aaa' contains 'aa' twice when overlapping (0 and 1), once when not
  await fs.writeFile(join(dir, 'overlap.txt'), 'aaa\n', 'utf8')
  const r = await executeTool(call('edit_file', { path: 'overlap.txt', oldText: 'aa', newText: 'x' }), ctxFor(dir))
  assert.equal(r.ok, false, 'overlapping double hit must be refused as not unique')
  assert.ok(r.observation.includes('2 occurrences'), r.observation)
  assert.equal(await fs.readFile(join(dir, 'overlap.txt'), 'utf8'), 'aaa\n')
  // positive control: a genuinely unique single occurrence still replaces
  await fs.writeFile(join(dir, 'unique.txt'), 'aab\n', 'utf8')
  const r2 = await executeTool(call('edit_file', { path: 'unique.txt', oldText: 'aa', newText: 'x' }), ctxFor(dir))
  assert.equal(r2.ok, true)
  // 'aab' -> the 'aa' at index 0 is replaced: '' + 'x' + 'b'
  assert.equal(await fs.readFile(join(dir, 'unique.txt'), 'utf8'), 'xb\n')
  await fs.rm(dir, { recursive: true, force: true })
})

await check('E5: empty oldText refused; empty newText allowed', async () => {
  const dir = await freshDir('purr-edit-')
  await fs.writeFile(join(dir, 'notes.md'), 'keep me\n', 'utf8')
  const empty = await executeTool(call('edit_file', { path: 'notes.md', oldText: '', newText: 'x' }), ctxFor(dir))
  assert.equal(empty.ok, false)
  assert.ok(empty.observation.includes('empty'), empty.observation)
  assert.equal(await fs.readFile(join(dir, 'notes.md'), 'utf8'), 'keep me\n')
  // empty newText deletes the snippet
  await fs.writeFile(join(dir, 'del.md'), 'a TARGET b\n', 'utf8')
  const del = await executeTool(call('edit_file', { path: 'del.md', oldText: ' TARGET', newText: '' }), ctxFor(dir))
  assert.equal(del.ok, true, del.observation)
  // 'a TARGET b' minus ' TARGET' leaves 'a' + ' b'
  assert.equal(await fs.readFile(join(dir, 'del.md'), 'utf8'), 'a b\n')
  await fs.rm(dir, { recursive: true, force: true })
})

await check('E6: oldText/newText are read RAW - no trim (checked-before-launch (d))', async () => {
  const dir = await freshDir('purr-edit-')
  await fs.writeFile(join(dir, 'raw.txt'), 'a x b\n', 'utf8')
  // raw ' x ' (with the spaces) matches once; a trimmed 'x' would replace a
  // different span and leave 'a  Z  b' behind
  const r = await executeTool(call('edit_file', { path: 'raw.txt', oldText: ' x ', newText: 'Z' }), ctxFor(dir))
  assert.equal(r.ok, true, r.observation)
  assert.equal(await fs.readFile(join(dir, 'raw.txt'), 'utf8'), 'aZb\n')
  // and a trailing space that the file does not have is NOT found
  await fs.writeFile(join(dir, 'raw2.txt'), 'abc\n', 'utf8')
  const r2 = await executeTool(call('edit_file', { path: 'raw2.txt', oldText: 'abc ', newText: 'z' }), ctxFor(dir))
  assert.equal(r2.ok, false)
  assert.ok(r2.observation.includes('oldText not found'), r2.observation)
  await fs.rm(dir, { recursive: true, force: true })
})

await check('E7: newText keeps $& / $1 literal - the replace is slicing, never String.replace', async () => {
  const dir = await freshDir('purr-edit-')
  await fs.writeFile(join(dir, 'dollar.txt'), 'target line\n', 'utf8')
  const weird = '$& and $1 and $`'
  const r = await executeTool(call('edit_file', { path: 'dollar.txt', oldText: 'target', newText: weird }), ctxFor(dir))
  assert.equal(r.ok, true, r.observation)
  // String.replace with a string would expand $& to the match ('target');
  // slicing must leave the dollars exactly as given
  assert.equal(await fs.readFile(join(dir, 'dollar.txt'), 'utf8'), `${weird} line\n`)
  await fs.rm(dir, { recursive: true, force: true })
})

await check('E8: only .md/.csv/.txt/.json are editable', async () => {
  const dir = await freshDir('purr-edit-')
  await fs.writeFile(join(dir, 'data.csv'), 'a,b\n1,2\n', 'utf8')
  const csv = await executeTool(call('edit_file', { path: 'data.csv', oldText: '1,2', newText: '3,4' }), ctxFor(dir))
  assert.equal(csv.ok, true, csv.observation)
  assert.equal(await fs.readFile(join(dir, 'data.csv'), 'utf8'), 'a,b\n3,4\n')
  const bad = await executeTool(call('edit_file', { path: 'run.exe', oldText: 'x', newText: 'y' }), ctxFor(dir))
  assert.equal(bad.ok, false)
  assert.ok(bad.observation.includes('.md, .csv, .txt or .json'), bad.observation)
  // positive control: the extension check really runs - a .pdf that EXISTS is
  // refused on the extension, not on a missing file
  await fs.writeFile(join(dir, 'doc.pdf'), '%PDF-1.4\n', 'utf8')
  const pdf = await executeTool(call('edit_file', { path: 'doc.pdf', oldText: 'PDF', newText: 'x' }), ctxFor(dir))
  assert.equal(pdf.ok, false)
  assert.ok(pdf.observation.includes('.md, .csv, .txt or .json'), pdf.observation)
  await fs.rm(dir, { recursive: true, force: true })
})

await check('E9: a file over 1 MB is refused; over-1 MB new content is refused and the file is untouched', async () => {
  const dir = await freshDir('purr-edit-')
  await fs.writeFile(join(dir, 'big.txt'), 'x'.repeat(EDIT_FILE_MAX_BYTES + 10), 'utf8')
  const tooBig = await executeTool(call('edit_file', { path: 'big.txt', oldText: 'x', newText: 'y' }), ctxFor(dir))
  assert.equal(tooBig.ok, false)
  assert.ok(tooBig.observation.includes('too large'), tooBig.observation)
  // new content over the cap: the refusal names the cap and leaves the file
  await fs.writeFile(join(dir, 'small.txt'), 'start end\n', 'utf8')
  const grow = await executeTool(call('edit_file', { path: 'small.txt', oldText: 'end', newText: 'y'.repeat(EDIT_FILE_MAX_BYTES) }), ctxFor(dir))
  assert.equal(grow.ok, false)
  assert.ok(grow.observation.includes('Edited content too large'), grow.observation)
  assert.equal(await fs.readFile(join(dir, 'small.txt'), 'utf8'), 'start end\n')
  // positive control: content just under the cap is accepted
  await fs.writeFile(join(dir, 'just.txt'), 'start end\n', 'utf8')
  const ok = await executeTool(call('edit_file', { path: 'just.txt', oldText: 'end', newText: 'y'.repeat(EDIT_FILE_MAX_BYTES - 10) }), ctxFor(dir))
  assert.equal(ok.ok, true, ok.observation)
  await fs.rm(dir, { recursive: true, force: true })
})

await check('E10: containment - no work folder, ../ escape and an attached file outside it are all refused', async () => {
  const dir = await freshDir('purr-edit-')
  const outside = await freshDir('purr-edit-out-')
  await fs.writeFile(join(outside, 'secret.txt'), 'secret\n', 'utf8')
  await fs.writeFile(join(dir, 'notes.md'), 'body\n', 'utf8')
  // no work folder at all
  const noWork = await executeTool(call('edit_file', { path: 'notes.md', oldText: 'body', newText: 'x' }), ctxFor(null))
  assert.equal(noWork.ok, false)
  assert.ok(noWork.observation.includes('work folder'), noWork.observation)
  // ../ escape: refused by the containment guard
  const escape = await executeTool(call('edit_file', { path: '../purr-edit-escape.txt', oldText: 'a', newText: 'b' }), ctxFor(dir))
  assert.equal(escape.ok, false)
  assert.ok(/rejected|work folder/i.test(escape.observation), escape.observation)
  // an attached file OUTSIDE the work folder: refused, exactly like write_report
  const attached = await executeTool(call('edit_file', { path: join(outside, 'secret.txt'), oldText: 'secret', newText: 'x' }), ctxFor(dir, [join(outside, 'secret.txt')]))
  assert.equal(attached.ok, false)
  assert.ok(attached.observation.includes('outside the work folder'), attached.observation)
  assert.equal(await fs.readFile(join(outside, 'secret.txt'), 'utf8'), 'secret\n')
  // positive control: the very same attached path IS readable through
  // read_document when it is attached (the attachment itself works)
  const rd = await executeTool(call('read_document', { path: join(outside, 'secret.txt') }), ctxFor(dir, [join(outside, 'secret.txt')]))
  assert.equal(rd.ok, true, rd.observation)
  await fs.rm(dir, { recursive: true, force: true })
  await fs.rm(outside, { recursive: true, force: true })
})

await check('E11: a missing file is an error observation, not a crash', async () => {
  const dir = await freshDir('purr-edit-')
  const r = await executeTool(call('edit_file', { path: 'nope.txt', oldText: 'a', newText: 'b' }), ctxFor(dir))
  assert.equal(r.ok, false)
  assert.ok(r.observation.startsWith('TOOL ERROR:'), r.observation)
  await fs.rm(dir, { recursive: true, force: true })
})

await check('E12 (review 1): a file that is not valid UTF-8 is refused and its bytes stay untouched', async () => {
  const dir = await freshDir('purr-edit-')
  // a Latin-1 CSV: 0xE9 is "e acute" there and an invalid byte in UTF-8; a
  // lossy decode + rewrite would turn it into U+FFFD (EF BF BD) on disk
  const latin1 = Buffer.from([0x6e, 0x61, 0x6d, 0x65, 0x3b, 0x63, 0x61, 0x66, 0xe9, 0x0a, 0x61, 0x3b, 0x62, 0x0a])
  await fs.writeFile(join(dir, 'data.csv'), latin1)
  const r = await executeTool(call('edit_file', { path: 'data.csv', oldText: 'a;b', newText: 'a;c' }), ctxFor(dir))
  assert.equal(r.ok, false, `a non-UTF-8 file was edited: ${r.observation}`)
  assert.ok(r.observation.includes('UTF-8'), r.observation)
  assert.ok(Buffer.compare(await fs.readFile(join(dir, 'data.csv')), latin1) === 0, 'the file bytes changed')
  // positive control: the same edit on the UTF-8 spelling of the file applies
  // and keeps the accented character intact
  await fs.writeFile(join(dir, 'data.csv'), 'name;café\na;b\n', 'utf8')
  const ok = await executeTool(call('edit_file', { path: 'data.csv', oldText: 'a;b', newText: 'a;c' }), ctxFor(dir))
  assert.equal(ok.ok, true, ok.observation)
  assert.equal(await fs.readFile(join(dir, 'data.csv'), 'utf8'), 'name;café\na;c\n')
  // a UTF-8 BOM (Excel CSVs) survives the strict decode and the write-back
  await fs.writeFile(join(dir, 'bom.csv'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a;b\n')]))
  const bom = await executeTool(call('edit_file', { path: 'bom.csv', oldText: 'a;b', newText: 'a;c' }), ctxFor(dir))
  assert.equal(bom.ok, true, bom.observation)
  assert.ok(Buffer.compare(await fs.readFile(join(dir, 'bom.csv')), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a;c\n')])) === 0, 'the BOM was lost')
  await fs.rm(dir, { recursive: true, force: true })
})

/* ================= run_shell ================= */

await check('S1: run_shell without a work folder is refused', async () => {
  const r = await executeTool(call('run_shell', { command: 'echo hi' }), ctxFor(null))
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('work folder'), r.observation)
})

await check('S2: an empty command is an error observation and nothing spawns', async () => {
  const dir = await freshDir('purr-shell-')
  const empty = await executeTool(call('run_shell', { command: '   ' }), ctxFor(dir))
  assert.equal(empty.ok, false)
  assert.ok(empty.observation.includes('empty'), empty.observation)
  // positive control that NOTHING spawned: the command below carries a real
  // side effect behind an unterminated quote; if the tokenizer had let it
  // through, spawned.txt would exist
  const bad = await executeTool(
    call('run_shell', { command: `${NODE} -e "require('fs').writeFileSync('spawned.txt','x')` }),
    ctxFor(dir),
  )
  assert.equal(bad.ok, false)
  assert.ok(bad.observation.includes('unterminated'), bad.observation)
  assert.ok(!existsSync(join(dir, 'spawned.txt')), 'something spawned despite the unterminated quote')
  await fs.rm(dir, { recursive: true, force: true })
})

await check('S3: run_shell runs a tokenized command and reports the exit code', async () => {
  const dir = await freshDir('purr-shell-')
  const r = await executeTool(call('run_shell', { command: `${NODE} -e "console.log('hello from node')"` }), ctxFor(dir))
  assert.equal(r.ok, true, r.observation)
  assert.ok(r.observation.includes('run_shell exited with code 0.'), r.observation)
  assert.ok(r.observation.includes('hello from node'), r.observation)
  // positive control: a non-zero exit is still an observation (ok:true), not
  // a tool failure
  const nz = await executeTool(call('run_shell', { command: `${NODE} -e "process.exit(3)"` }), ctxFor(dir))
  assert.equal(nz.ok, false)
  assert.equal(nz.executed, true)
  assert.equal(nz.exitCode, 3)
  assert.ok(nz.observation.includes('exited with code 3'), nz.observation)
  await fs.rm(dir, { recursive: true, force: true })
})

await check('S4: the cwd is always the session work folder', async () => {
  const dir = await freshDir('purr-shell-')
  const r = await executeTool(
    call('run_shell', { command: `${NODE} -e "require('fs').writeFileSync('made.txt','x'); console.log(process.cwd())"` }),
    ctxFor(dir),
  )
  assert.equal(r.ok, true, r.observation)
  assert.ok(r.observation.includes(dir), `the printed cwd is not the work folder: ${r.observation}`)
  assert.ok(existsSync(join(dir, 'made.txt')), 'the file written relative to the cwd is not in the work folder')
  await fs.rm(dir, { recursive: true, force: true })
})

await check('S5: the 8192-byte cap cuts stdout+stderr with TRUNCATION_MARKER only when cut', async () => {
  const dir = await freshDir('purr-shell-')
  const big = await executeTool(
    call('run_shell', { command: `${NODE} -e "process.stdout.write('x'.repeat(${RUN_SHELL_MAX_OUTPUT_BYTES + 2000}))"` }),
    ctxFor(dir),
  )
  assert.equal(big.ok, true, big.observation)
  assert.ok(big.observation.includes(TRUNCATION_MARKER), 'the cut output lacks the marker')
  assert.ok(big.observation.includes('x'.repeat(RUN_SHELL_MAX_OUTPUT_BYTES)), 'the body was not kept up to the cap')
  assert.ok(!big.observation.includes('x'.repeat(RUN_SHELL_MAX_OUTPUT_BYTES + 1)), 'more than 8192 output bytes survived')
  // positive control: small output carries NO marker
  const small = await executeTool(call('run_shell', { command: `${NODE} -e "console.log('tiny')"` }), ctxFor(dir))
  assert.ok(!small.observation.includes(TRUNCATION_MARKER), 'small output got the marker anyway')
  // stdout AND stderr are both collected (membership; arrival order across
  // two pipes is not part of the contract)
  const both = await executeTool(
    call('run_shell', { command: `${NODE} -e "console.error('to-stderr'); console.log('to-stdout')"` }),
    ctxFor(dir),
  )
  assert.ok(both.observation.includes('to-stderr') && both.observation.includes('to-stdout'), both.observation)
  await fs.rm(dir, { recursive: true, force: true })
})

await check('S6: a spawn error is the observation (command not found)', async () => {
  const dir = await freshDir('purr-shell-')
  const r = await executeTool(call('run_shell', { command: 'purr-definitely-not-a-command-xyz' }), ctxFor(dir))
  assert.equal(r.ok, false)
  assert.ok(r.observation.includes('could not start the command'), r.observation)
  await fs.rm(dir, { recursive: true, force: true })
})

await check('S7: shell injection is structurally impossible - ; > and $() stay literal', async () => {
  const dir = await freshDir('purr-shell-')
  // echo receives '>' and 'out-literal.txt' as ordinary arguments: it prints
  // them and creates no file (the row's V13 correction, at unit scale)
  const r = await executeTool(call('run_shell', { command: 'echo hello > out-literal.txt' }), ctxFor(dir))
  assert.equal(r.ok, true, r.observation)
  assert.ok(r.observation.includes('hello > out-literal.txt'), `the payload was not literal: ${r.observation}`)
  assert.ok(!existsSync(join(dir, 'out-literal.txt')), 'the literal ">" created a file')
  // $() and backticks are literal too
  const sub = await executeTool(call('run_shell', { command: 'echo $(whoami) `id`' }), ctxFor(dir))
  assert.equal(sub.ok, true, sub.observation)
  assert.ok(sub.observation.includes('$(whoami)'), sub.observation)
  await fs.rm(dir, { recursive: true, force: true })
})

await check('S9 (review 1): stdin is closed, so a command reading it ends at once; a self-inflicted signal is not called the timeout', async () => {
  const dir = await freshDir('purr-shell-')
  const t0 = Date.now()
  const r = await executeTool(
    call('run_shell', { command: `${NODE} -e "process.stdin.resume(); process.stdin.on('end', () => console.log('stdin-eof'))"` }),
    ctxFor(dir),
  )
  assert.equal(r.ok, true, r.observation)
  assert.ok(r.observation.includes('stdin-eof'), r.observation)
  assert.ok(Date.now() - t0 < 10_000, `the stdin reader hung for ${Date.now() - t0} ms`)
  const sig = await executeTool(call('run_shell', { command: `${NODE} -e "process.kill(process.pid, 'SIGTERM')"` }), ctxFor(dir))
  assert.ok(sig.observation.includes('killed by signal SIGTERM.'), sig.observation)
  assert.ok(!sig.observation.includes('timeout'), sig.observation)
  await fs.rm(dir, { recursive: true, force: true })
})

await check('S8: constants - the cap is 8192 bytes, the edit cap 1 MB, the timeout 30 s', () => {
  assert.equal(RUN_SHELL_MAX_OUTPUT_BYTES, 8192)
  assert.equal(EDIT_FILE_MAX_BYTES, 1024 * 1024)
  // the 30 s kill is Node's spawn timeout option; it is pinned here instead of
  // waited out live (the report records that as inferred, not run)
  assert.equal(RUN_SHELL_TIMEOUT_MS, 30_000)
})

/* ================= row 10: no checkpoint, no change (§4.2, R03) ================= */

await check('U1: write_report whose undo checkpoint cannot be saved does not write (no checkpoint, no change)', async () => {
  const dir = await freshDir('purr-undo-')
  try {
    // an existing file over the 5 MB undo checkpoint limit: beforeWrite
    // refuses to snapshot it and throws, so the tool must NOT write and must
    // NOT record anything (the refusal fires before ensureDirs)
    await fs.writeFile(join(dir, 'big.txt'), Buffer.alloc(UNDO_MAX_FILE_BYTES + 1, 120))
    const cp = new RunCheckpoint(dir, 'run-00000000-0000-0000-0000-000000000001')
    const r = await executeTool(
      call('write_report', { path: 'big.txt', content: 'small replacement\n' }),
      ctxFor(dir),
      cp,
    )
    assert.equal(r.ok, false, `expected the refusal, got: ${r.observation}`)
    assert.ok(r.observation.startsWith('TOOL ERROR: could not save an undo checkpoint:'), r.observation)
    assert.ok(r.observation.includes('undo checkpoint limit'), r.observation)
    // the file is untouched: neither the new content nor a truncated file
    const after = await fs.readFile(join(dir, 'big.txt'))
    assert.equal(after.length, UNDO_MAX_FILE_BYTES + 1)
    assert.ok(!after.includes('small replacement'))
    // and nothing was recorded: no .purr/ folder at all
    assert.equal(existsSync(join(dir, '.purr')), false, 'a refused write still created the undo folder')
    // positive control: the same call WITHOUT the checkpoint problem (a small
    // file) does write, so the refusal above is the checkpoint, not the tool
    const r2 = await executeTool(
      call('write_report', { path: 'report.txt', content: 'small report\n' }),
      ctxFor(dir),
      cp,
    )
    assert.equal(r2.ok, true, `expected ok, got: ${r2.observation}`)
    assert.equal(await fs.readFile(join(dir, 'report.txt'), 'utf8'), 'small report\n')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

await check('U2: run_shell marks shellRan when the command was spawned, whatever its exit code; a refused .purr argv spawns nothing (§4.5 item 5)', async () => {
  const dir = await freshDir('purr-undo-')
  try {
    // a command that exits non-zero still ran: it marks the run
    const cp = new RunCheckpoint(dir, 'run-00000000-0000-0000-0000-000000000002')
    const r = await executeTool(call('run_shell', { command: `${NODE} -e "process.exit(3)"` }), ctxFor(dir), cp)
    assert.equal(r.ok, false, `expected a failed command result, got: ${r.observation}`)
    assert.ok(r.observation.includes('exited with code 3'), r.observation)
    assert.equal(cp.didRunShell, true, 'a spawned command must mark shellRan whatever its exit code')
    // a refused .purr argv: refused BEFORE any spawn, so nothing is marked
    const cp2 = new RunCheckpoint(dir, 'run-00000000-0000-0000-0000-000000000003')
    const r2 = await executeTool(call('run_shell', { command: 'cat .purr/undo/manifest.json' }), ctxFor(dir), cp2)
    assert.equal(r2.ok, false)
    assert.ok(r2.observation.includes('run_shell refused: purr internal folder'), r2.observation)
    assert.equal(cp2.didRunShell, false, 'a refused argv must not spawn nor mark')
    assert.equal(existsSync(join(dir, '.purr')), false, 'a refused argv still created the undo folder')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

await check('U3: move_file and rename_file need a work folder and refuse a source, destination or new name outside it or in .purr/ (row 10 §4.5 item 1)', async () => {
  const dir = await freshDir('purr-move-')
  const outside = await freshDir('purr-out-')
  try {
    await fs.writeFile(join(dir, 'a.txt'), 'alpha\n')
    await fs.writeFile(join(outside, 'secret.txt'), 'secret\n')
    // move_file without a work folder: a relative source needs one
    const noWork = await executeTool(call('move_file', { from: 'a.txt', to: 'b.txt' }), ctxFor(null))
    assert.equal(noWork.ok, false)
    assert.ok(/work folder/i.test(noWork.observation), noWork.observation)
    // move_file whose source is an ATTACHED file outside the work folder:
    // resolveContainedPath allows it (read), but a move would remove it from
    // there, so the new work-folder check refuses (row 10 §4.5 item 1)
    const srcAttached = await executeTool(
      call('move_file', { from: join(outside, 'secret.txt'), to: join(dir, 'stolen.txt') }),
      ctxFor(dir, [join(outside, 'secret.txt')]),
    )
    assert.equal(srcAttached.ok, false)
    assert.ok(/outside the work folder/i.test(srcAttached.observation), srcAttached.observation)
    assert.equal(await fs.readFile(join(outside, 'secret.txt'), 'utf8'), 'secret\n', 'the attached source must stay')
    assert.equal(existsSync(join(dir, 'stolen.txt')), false)
    // move_file whose destination is outside the work folder -> refused, nothing moves
    const dstOut = await executeTool(call('move_file', { from: 'a.txt', to: join(outside, 'moved.txt') }), ctxFor(dir))
    assert.equal(dstOut.ok, false)
    assert.equal(existsSync(join(outside, 'moved.txt')), false)
    assert.equal(await fs.readFile(join(dir, 'a.txt'), 'utf8'), 'alpha\n', 'a.txt must stay')
    // move_file into .purr/ -> refused (purr internal folder)
    const intoPurr = await executeTool(call('move_file', { from: 'a.txt', to: '.purr/x.txt' }), ctxFor(dir))
    assert.equal(intoPurr.ok, false)
    assert.ok(/purr internal folder/i.test(intoPurr.observation), intoPurr.observation)
    // rename_file without a work folder -> refused
    const renameNoWork = await executeTool(call('rename_file', { path: 'a.txt', newName: 'c.txt' }), ctxFor(null))
    assert.equal(renameNoWork.ok, false)
    assert.ok(/work folder/i.test(renameNoWork.observation), renameNoWork.observation)
    // rename_file whose newName lands in .purr -> refused
    const renamePurr = await executeTool(call('rename_file', { path: 'a.txt', newName: '.purr' }), ctxFor(dir))
    assert.equal(renamePurr.ok, false)
    assert.ok(/purr internal folder/i.test(renamePurr.observation), renamePurr.observation)
    // positive controls: the same tools inside the work folder still work
    const okMove = await executeTool(call('move_file', { from: 'a.txt', to: 'moved.txt' }), ctxFor(dir))
    assert.equal(okMove.ok, true, okMove.observation)
    assert.equal(existsSync(join(dir, 'moved.txt')), true)
    assert.equal(existsSync(join(dir, 'a.txt')), false)
    const okRename = await executeTool(call('rename_file', { path: 'moved.txt', newName: 'final.txt' }), ctxFor(dir))
    assert.equal(okRename.ok, true, okRename.observation)
    assert.equal(existsSync(join(dir, 'final.txt')), true)
    assert.equal(existsSync(join(dir, 'moved.txt')), false)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
    await fs.rm(outside, { recursive: true, force: true })
  }
})

await check('U4 (row 10 review): rename_file and move_file never move the work folder itself out of it', async () => {
  const base = await freshDir('purr-wf-')
  const dir = join(base, 'work')
  await fs.mkdir(dir)
  try {
    await fs.writeFile(join(dir, 'a.txt'), 'alpha\n')
    const cp = new RunCheckpoint(dir, 'run-00000000-0000-0000-0000-000000000004')
    const r = await executeTool(call('rename_file', { path: '.', newName: 'gone' }), ctxFor(dir), cp)
    assert.equal(r.ok, false, r.observation)
    assert.ok(/outside the work folder/.test(r.observation), r.observation)
    assert.equal(existsSync(join(dir, 'a.txt')), true, 'the work folder was renamed away')
    assert.equal(existsSync(join(base, 'gone')), false)
    const r2 = await executeTool(call('move_file', { from: '.', to: 'sub' }), ctxFor(dir), cp)
    assert.equal(r2.ok, false, r2.observation)
    assert.ok(/outside the work folder/.test(r2.observation), r2.observation)
    assert.equal(cp.hasEntries, false)
    // positive control: a plain file inside it still renames
    const ok = await executeTool(call('rename_file', { path: 'a.txt', newName: 'b.txt' }), ctxFor(dir), cp)
    assert.equal(ok.ok, true, ok.observation)
    assert.equal(existsSync(join(dir, 'b.txt')), true)
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

await check('U5 (row 10 review): move_file and rename_file refuse a taken destination - no checkpoint, no change', async () => {
  const dir = await freshDir('purr-dst-')
  try {
    await fs.writeFile(join(dir, 'a.txt'), 'A\n')
    await fs.writeFile(join(dir, 'b.txt'), 'B precious\n')
    const cp = new RunCheckpoint(dir, 'run-00000000-0000-0000-0000-000000000005')
    const m = await executeTool(call('move_file', { from: 'a.txt', to: 'b.txt' }), ctxFor(dir), cp)
    assert.equal(m.ok, false, m.observation)
    assert.ok(/Destination already exists/.test(m.observation), m.observation)
    const r = await executeTool(call('rename_file', { path: 'a.txt', newName: 'b.txt' }), ctxFor(dir), cp)
    assert.equal(r.ok, false, r.observation)
    assert.ok(/Destination already exists/.test(r.observation), r.observation)
    // both files untouched, nothing recorded
    assert.equal(await fs.readFile(join(dir, 'a.txt'), 'utf8'), 'A\n')
    assert.equal(await fs.readFile(join(dir, 'b.txt'), 'utf8'), 'B precious\n')
    assert.equal(cp.hasEntries, false)
    // positive control: a free destination moves and is recorded
    const ok = await executeTool(call('move_file', { from: 'a.txt', to: 'c.txt' }), ctxFor(dir), cp)
    assert.equal(ok.ok, true, ok.observation)
    assert.equal(cp.hasEntries, true)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log('SHELL_EDIT_TESTS_FAILED')
  process.exit(1)
}
console.log('ALL_SHELL_EDIT_TESTS_PASSED')
// Exit explicitly: Node's spawn-timeout timer (30 s) is NOT cleared when a
// spawn fails with ENOENT (S6 above), so the loop would otherwise linger for
// the full timeout after the last check. Every child here has already exited
// and console.log is synchronous, so exiting now is safe. (Production is
// unaffected: the stray timer fires a no-op kill and the app keeps running.)
process.exit(0)