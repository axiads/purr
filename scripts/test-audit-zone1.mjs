#!/usr/bin/env node
import { fakeSecretStorageSource } from './fake-secret-storage.mjs'
/**
 * Row 55 (audit fixes, zone 1: security, containment, guards, undo).
 * Regression tests for the confirmed findings of AUDIT-1-security.md:
 *
 *   Z1-F1  read_document, extract_table, search_in_documents, move_file,
 *          rename_file and write_report refuse a path crossing a symlink
 *          below the work folder (the row-40 rule of read_file/edit_file);
 *          sibling: start_process refuses a cwd through a symlink.
 *   Z1-F2  undo verifies the backup's own sha256 before restoring it: a
 *          tampered backup is skipped, never written over the user's file.
 *   Z1-F3  the .purr gate (run_shell argv, resolveContainedPath and
 *          isInternalPath) compares segments case-insensitively and ignores
 *          trailing dots (case-insensitive / Windows file systems).
 *   Z1-F4  fs:write-file only writes a dialog-approved path or a path inside
 *          an approved work folder, never inside .purr.
 *
 * Every check has a positive control. Temporary directories only; the
 * owner's purr profile is never touched; no network. Zero dependencies.
 * Run: node scripts/test-audit-zone1.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { promises as fs, existsSync, readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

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

const { executeTool } = await import('../src/main/domains/agent-runtime/internal/tools.ts')
const { processRegistry } = await import('../src/main/domains/agent-runtime/internal/processes.ts')
const { RunCheckpoint, undoRun, isInternalPath } = await import('../src/main/domains/safety/internal/checkpoints.ts')
const { assertShellArgv, tokenizeCommand, resolveContainedPath } = await import('../src/main/domains/safety/internal/guards.ts')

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

const freshDir = (prefix) => fs.mkdtemp(join(tmpdir(), prefix))
const ctxCode = (workFolder) => ({ workFolder, attachedFiles: [], mode: 'code' })
const call = (name, args) => ({ id: 'c-' + name, name, args })
async function rm(...dirs) {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
}

/** work/ with real files, outside/ with the secrets, work/link -> outside. */
async function makeFixture() {
  const work = await freshDir('purr-z1-work-')
  const outside = await freshDir('purr-z1-out-')
  await fs.writeFile(join(outside, 'secret.txt'), 'TOP-SECRET-Z1\n', 'utf8')
  await fs.writeFile(join(outside, 'table.csv'), 'a,b\n1,2\n', 'utf8')
  await fs.writeFile(join(outside, 'movable.txt'), 'MOVABLE\n', 'utf8')
  await fs.writeFile(join(work, 'notes.txt'), 'INSIDE-NOTE\n', 'utf8')
  await fs.writeFile(join(work, 'table.csv'), 'x,y\n3,4\n', 'utf8')
  await fs.writeFile(join(work, 'own.txt'), 'OWN\n', 'utf8')
  await fs.mkdir(join(work, 'sub'))
  await fs.writeFile(join(work, 'sub', 'inner.txt'), 'INNER needle\n', 'utf8')
  symlinkSync(outside, join(work, 'link'), 'dir')
  return { work, outside }
}

/* ================= Z1-F1: the six file tools and symlinks ================= */

await check('Z1-F1a: read_document, extract_table and search_in_documents refuse a path through a symlink', async () => {
  const { work, outside } = await makeFixture()
  try {
    const rd = await executeTool(call('read_document', { path: 'link/secret.txt' }), ctxCode(work))
    assert.equal(rd.ok, false, rd.observation)
    assert.ok(rd.observation.includes('crosses a symlink'), rd.observation)
    assert.ok(!rd.observation.includes('TOP-SECRET-Z1'), 'the secret leaked')
    const et = await executeTool(call('extract_table', { path: 'link/table.csv' }), ctxCode(work))
    assert.equal(et.ok, false, et.observation)
    assert.ok(et.observation.includes('crosses a symlink'), et.observation)
    const sd = await executeTool(call('search_in_documents', { query: 'TOP-SECRET', path: 'link' }), ctxCode(work))
    assert.equal(sd.ok, false, sd.observation)
    assert.ok(sd.observation.includes('crosses a symlink'), sd.observation)
    // positive controls: real files read, tabulate and search fine
    const ok1 = await executeTool(call('read_document', { path: 'notes.txt' }), ctxCode(work))
    assert.equal(ok1.ok, true, ok1.observation)
    assert.ok(ok1.observation.includes('INSIDE-NOTE'), ok1.observation)
    const ok2 = await executeTool(call('extract_table', { path: 'table.csv' }), ctxCode(work))
    assert.equal(ok2.ok, true, ok2.observation)
    const ok3 = await executeTool(call('search_in_documents', { query: 'needle', path: 'sub' }), ctxCode(work))
    assert.equal(ok3.ok, true, ok3.observation)
    assert.ok(ok3.observation.includes('inner.txt:1'), ok3.observation)
  } finally {
    await rm(work, outside)
  }
})

await check('Z1-F1b: move_file (source and destination), rename_file and write_report refuse a path through a symlink', async () => {
  const { work, outside } = await makeFixture()
  try {
    const mv = await executeTool(call('move_file', { from: 'link/movable.txt', to: 'moved.txt' }), ctxCode(work))
    assert.equal(mv.ok, false, mv.observation)
    assert.ok(mv.observation.includes('crosses a symlink'), mv.observation)
    assert.equal(existsSync(join(outside, 'movable.txt')), true, 'the outside file was moved away')
    const mv2 = await executeTool(call('move_file', { from: 'own.txt', to: 'link/own.txt' }), ctxCode(work))
    assert.equal(mv2.ok, false, mv2.observation)
    assert.ok(mv2.observation.includes('crosses a symlink'), mv2.observation)
    assert.equal(existsSync(join(outside, 'own.txt')), false, 'a file was moved out through the symlink')
    const rn = await executeTool(call('rename_file', { path: 'link/movable.txt', newName: 'gone.txt' }), ctxCode(work))
    assert.equal(rn.ok, false, rn.observation)
    assert.ok(rn.observation.includes('crosses a symlink'), rn.observation)
    assert.equal(existsSync(join(outside, 'movable.txt')), true, 'the outside file was renamed')
    const wr = await executeTool(call('write_report', { path: 'link/new.md', content: '# pwned\n' }), ctxCode(work))
    assert.equal(wr.ok, false, wr.observation)
    assert.ok(wr.observation.includes('crosses a symlink'), wr.observation)
    assert.equal(existsSync(join(outside, 'new.md')), false, 'a report was written through the symlink')
    // positive controls inside the work folder
    const okMv = await executeTool(call('move_file', { from: 'own.txt', to: 'sub/own.txt' }), ctxCode(work))
    assert.equal(okMv.ok, true, okMv.observation)
    const okRn = await executeTool(call('rename_file', { path: 'sub/own.txt', newName: 'own2.txt' }), ctxCode(work))
    assert.equal(okRn.ok, true, okRn.observation)
    const okWr = await executeTool(call('write_report', { path: 'sub/report.md', content: '# ok\n' }), ctxCode(work))
    assert.equal(okWr.ok, true, okWr.observation)
    assert.equal(readFileSync(join(work, 'sub', 'report.md'), 'utf8'), '# ok\n')
  } finally {
    await rm(work, outside)
  }
})

await check('Z1-F1c (sibling): start_process refuses a cwd through a symlink, accepts a real subfolder', async () => {
  const { work, outside } = await makeFixture()
  const sid = 's-z1-proc'
  try {
    assert.throws(
      () => processRegistry.start({ sessionId: sid, command: `${JSON.stringify(process.execPath)} -e 0`, workFolder: work, cwdRel: 'link' }),
      /symlink/,
    )
    const e = processRegistry.start({ sessionId: sid, command: `${JSON.stringify(process.execPath)} -e 0`, workFolder: work, cwdRel: 'sub' })
    assert.ok(e && e.cwd.endsWith('sub'), JSON.stringify(e?.cwd))
  } finally {
    processRegistry.stopSession(sid)
    await rm(work, outside)
  }
})

/* ================= Z1-F2: backup integrity on undo ================= */

const RUN_A = 'run-11111111-2222-4333-8444-555555555555'
const RUN_B = 'run-11111111-2222-4333-8444-666666666666'

async function editRun(work, runId, name) {
  const f = join(work, name)
  await fs.writeFile(f, 'pre-run\n', 'utf8')
  const cp = new RunCheckpoint(work, runId)
  await cp.beforeWrite(f)
  await fs.writeFile(f, 'by-the-run\n', 'utf8')
  await cp.afterWrite(f)
  await cp.commit()
  return f
}

await check('Z1-F2: a tampered backup is skipped by undo; an intact one restores (positive control)', async () => {
  const work = await freshDir('purr-z1-undo-')
  try {
    const f = await editRun(work, RUN_A, 'd.txt')
    const dir = join(work, '.purr', 'undo', RUN_A)
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
    const entry = manifest.entries[0]
    assert.equal(typeof entry.sha256Backup, 'string', `no backup hash in the manifest: ${JSON.stringify(entry)}`)
    await fs.writeFile(join(dir, entry.backup), 'TAMPERED-BACKUP\n', 'utf8')
    const r = await undoRun(work, RUN_A)
    assert.equal(readFileSync(f, 'utf8'), 'by-the-run\n', 'the tampered backup was restored over the file')
    assert.ok(r.skipped.some((s) => /backup/.test(s.reason)), JSON.stringify(r))
    // positive control: an untouched backup restores the pre-run content
    const g = await editRun(work, RUN_B, 'e.txt')
    const r2 = await undoRun(work, RUN_B)
    assert.equal(readFileSync(g, 'utf8'), 'pre-run\n', JSON.stringify(r2))
    assert.deepEqual(r2.skipped, [])
  } finally {
    await rm(work)
  }
})

await check('Z1-F2b: a manifest written before the backup hash existed still restores (backward compatible)', async () => {
  const work = await freshDir('purr-z1-undo-old-')
  try {
    const f = await editRun(work, RUN_A, 'd.txt')
    const mpath = join(work, '.purr', 'undo', RUN_A, 'manifest.json')
    const m = JSON.parse(readFileSync(mpath, 'utf8'))
    for (const e of m.entries) delete e.sha256Backup
    await fs.writeFile(mpath, JSON.stringify(m), 'utf8')
    const r = await undoRun(work, RUN_A)
    assert.equal(readFileSync(f, 'utf8'), 'pre-run\n', JSON.stringify(r))
  } finally {
    await rm(work)
  }
})

/* ================= Z1-F3: the .purr gate and letter case ================= */

await check('Z1-F3a: run_shell refuses .PURR, .PuRr and .purr. spellings; positive controls still pass', async () => {
  for (const cmd of ['rm -rf .PURR/undo', 'cat .PuRr/undo/x/manifest.json', 'ls .purr./undo', 'rm -rf .purr/undo']) {
    assert.throws(() => assertShellArgv(tokenizeCommand(cmd)), /purr internal folder/, cmd)
  }
  for (const cmd of ['ls purr-notes', 'cat .purrx/a', 'cat notes/purr.md', 'ls .purr-old']) {
    assert.doesNotThrow(() => assertShellArgv(tokenizeCommand(cmd)), cmd)
  }
})

await check('Z1-F3b: resolveContainedPath and isInternalPath refuse .PURR/undo spellings; .purrx stays allowed', async () => {
  const work = '/tmp/purr-z1-case-work'
  const ctx = { workFolder: work, attachedFiles: [] }
  for (const p of ['.PURR/undo/x', '.Purr', 'sub/../.PuRR/undo', '.purr./undo']) {
    assert.throws(() => resolveContainedPath(p, ctx), /purr internal folder/, p)
    assert.equal(isInternalPath(work, join(work, p)), true, p)
  }
  for (const p of ['.purrx/a', 'purr/.x', 'sub/.purr-notes']) {
    assert.doesNotThrow(() => resolveContainedPath(p, ctx), p)
    assert.equal(isInternalPath(work, join(work, p)), false, p)
  }
})

/* ================= Z1-F4: the fs:write-file gate ================= */

await check('Z1-F4: the write gate admits dialog paths and approved work folders only, never .purr', async () => {
  const { WriteGate } = await import('../src/main/domains/documents/internal/writeGate.ts')
  const gate = new WriteGate()
  const work = '/tmp/purr-z1-gate/work'
  gate.approveFile('/tmp/purr-z1-gate/chosen/export.csv')
  gate.approveRoot('/tmp/purr-z1-gate/picked')
  // dialog-approved file, an approved root, a persisted root
  assert.equal(gate.allows('/tmp/purr-z1-gate/chosen/export.csv', []), true)
  assert.equal(gate.allows('/tmp/purr-z1-gate/picked/a.md', []), true)
  assert.equal(gate.allows(`${work}/report.csv`, [work]), true)
  // refusals: anywhere else, a sibling of the dialog path, traversal, .purr, the root itself, relative
  assert.equal(gate.allows('/tmp/purr-z1-gate/chosen/other.csv', []), false)
  assert.equal(gate.allows('/home/someone/.bashrc', [work]), false)
  assert.equal(gate.allows(`${work}/../escape.txt`, [work]), false)
  assert.equal(gate.allows(`${work}/.purr/undo/x`, [work]), false)
  assert.equal(gate.allows(`${work}/.PURR/undo/x`, [work]), false)
  assert.equal(gate.allows(work, [work]), false)
  assert.equal(gate.allows('relative.txt', [work]), false)
  assert.equal(gate.allows(`${work}-other/x.txt`, [work]), false)
  // the wiring: fs:write-file asks the gate; the dialogs feed it
  const main = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
  const wf = main.slice(main.indexOf("ipcMain.handle('fs:write-file'"), main.indexOf("ipcMain.handle('dialog:save'"))
  assert.ok(/writeGate\.allows\(/.test(wf), 'fs:write-file does not consult the write gate')
  const ds = main.slice(main.indexOf("ipcMain.handle('dialog:save'"))
  assert.ok(/writeGate\.approveFile\(/.test(ds.slice(0, 400)), 'dialog:save does not approve its path')
  const pf = main.slice(main.indexOf("ipcMain.handle('fs:pick-folder'"))
  // row 59 part 2: through approvalActions (both gates and main's persisted record)
  assert.ok(/approvePickedFolder\(picked\)/.test(pf.slice(0, 700)), 'fs:pick-folder does not approve its folder')
  const aa = readFileSync(new URL('../src/main/domains/documents/internal/approvalActions.ts', import.meta.url), 'utf8')
  assert.ok(/writeGate\.approveRoot\(p\)/.test(aa), 'approvePickedFolder does not reach the write gate')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log('AUDIT_ZONE1_TESTS_FAILED')
  process.exit(1)
}
console.log('ALL_AUDIT_ZONE1_TESTS_PASSED')
process.exit(0)
