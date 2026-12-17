#!/usr/bin/env node
/**
 * Unit tests for row 43 (explorer-editor): the tree builder (skip list,
 * dimmed folders, .purr hidden, symlinks never followed, lazy listing),
 * the save path (containment refusals, checkpoint written, Undo covers
 * it), the git porcelain parser, the agent-changed-file mapping, the
 * read path's notices and the fileIcon mapping table (part 5).
 *
 * explorer.ts is a pure module (node builtins + the REUSED row 40
 * containment and row 10 checkpoint rules); fileIcons.ts is pure too
 * (no DOM at import time). Everything runs in temporary directories;
 * the owner's real purr profile is never touched. Every check has a
 * positive control where an empty pass would be possible. Zero
 * external dependencies.
 * Run: node scripts/test-explorer.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { promises as fs, existsSync, readFileSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'

const scriptDir = fileURLToPath(new URL('.', import.meta.url))

/* .ts resolution for the extensionless relative imports inside the
   TypeScript sources (the pattern of scripts/test-code-tools.mjs). No
   electron stub is needed: explorer.ts and fileIcons.ts pull in only
   node builtins and pure modules. */
registerHooks({
  resolve(specifier, context, nextResolve) {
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

const explorer = await import('../src/main/domains/documents/internal/explorer.ts')
const {
  EXPLORER_DIM_FOLDERS, EXPLORER_HIDDEN_FOLDER, EDITOR_MAX_BYTES,
  listExplorerDir, explorerLangFor, readExplorerFile, saveExplorerFile,
  parseGitPorcelainZ, gitStatus, agentChangedFiles,
} = explorer
const { CODE_SKIP_FOLDERS } = await import('../src/main/domains/documents/internal/codeTools.ts')
const { RUN_ID_PATTERN, undoRun } = await import('../src/main/domains/safety/internal/checkpoints.ts')
const fileIcons = await import('../src/renderer/src/fileIcons.ts')
const { fileIcon, folderIcon, fileIconSvg, treeChevronSvg, chatBubbleIcon } = fileIcons

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ok  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}`)
    console.log(`      ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n      ') : e}`)
  }
}

/* ---------------- fixtures ---------------- */

const root = await fs.mkdtemp(join(tmpdir(), 'purr-test-explorer-'))
/** A directory OUTSIDE the work folder: every symlink in the fixture
    points here, so following one would be visible in the listing. */
const outside = await fs.mkdtemp(join(tmpdir(), 'purr-test-explorer-outside-'))
writeFileSync(join(outside, 'secret.txt'), 'outside secret')
mkdirSync(join(outside, 'sub'), { recursive: true })
writeFileSync(join(outside, 'sub', 'deep.txt'), 'deep')

const wf = join(root, 'work')
async function buildWorkFolder() {
  // the tree fixture (part 1): folders, files, the hidden .purr, the
  // dimmed skip-list folders and symlinks out of the folder
  await fs.mkdir(join(wf, 'src', 'layouts'), { recursive: true })
  writeFileSync(join(wf, 'src', 'main.ts'), 'console.log(1)\n')
  writeFileSync(join(wf, 'src', 'layouts', 'Layout.astro'), '<html></html>\n')
  await fs.mkdir(join(wf, 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(join(wf, 'node_modules', 'pkg', 'index.js'), '')
  await fs.mkdir(join(wf, '.git'), { recursive: true })
  writeFileSync(join(wf, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await fs.mkdir(join(wf, 'dist'), { recursive: true })
  await fs.mkdir(join(wf, 'out'), { recursive: true })
  await fs.mkdir(join(wf, 'release'), { recursive: true })
  await fs.mkdir(join(wf, '.astro'), { recursive: true })
  await fs.mkdir(join(wf, '.purr'), { recursive: true })
  writeFileSync(join(wf, '.purr', 'hidden.txt'), 'never listed')
  writeFileSync(join(wf, 'README.md'), '# hi\n')
  writeFileSync(join(wf, 'package.json'), '{}\n')
  // a mixed-case folder to prove the case-insensitive sort
  await fs.mkdir(join(wf, 'Beta'), { recursive: true })
  // symlinks: a folder and a file, both out of the work folder
  symlinkSync(outside, join(wf, 'link-dir'))
  symlinkSync(join(outside, 'secret.txt'), join(wf, 'link-file.txt'))
}
await buildWorkFolder()

const cleanup = async () => {
  for (const dir of [root, outside]) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

/* ---------------- part 1 + part 6: the tree builder ---------------- */

await check('dim set is the row 40 skip list plus release', () => {
  for (const name of CODE_SKIP_FOLDERS) {
    assert.ok(EXPLORER_DIM_FOLDERS.has(name), `${name} must be in the dim set`)
  }
  assert.ok(EXPLORER_DIM_FOLDERS.has('release'), 'release is in the dim set (row 43)')
  assert.equal(EXPLORER_HIDDEN_FOLDER, '.purr')
})

await check('root listing: one level, dirs first, case-insensitive, .purr hidden', async () => {
  const entries = await listExplorerDir(wf, '')
  const names = entries.map((e) => e.name)
  // positive control: the fixture's folders and files are all there
  assert.ok(names.includes('src'), 'src listed')
  assert.ok(names.includes('README.md'), 'README.md listed')
  assert.ok(names.includes('link-dir'), 'the symlink is listed')
  assert.ok(names.includes('link-file.txt'), 'the file symlink is listed')
  // .purr never reaches the tree
  assert.ok(!names.includes('.purr'), '.purr is hidden')
  // dirs first, then everything else (symlinks sort with the files: the
  // renderer never offers them an expand)
  const realDirs = ['src', 'Beta', 'node_modules', '.git', 'dist', 'out', 'release', '.astro']
  const firstNonDir = names.findIndex((n) => !realDirs.includes(n))
  const lastDir = Math.max(...realDirs.map((n) => names.indexOf(n)))
  assert.ok(lastDir < firstNonDir, `folders first: last dir at ${lastDir}, first non-dir at ${firstNonDir}`)
  // case-insensitive sort inside each kind: Beta (dir) before node_modules etc.
  const dirs = entries.filter((e) => e.kind === 'dir').map((e) => e.name)
  assert.deepEqual(dirs, [...dirs].sort((a, b) => a.toLowerCase() < b.toLowerCase() ? -1 : 1))
  // rel paths are '/'-separated and relative to the work folder
  const src = entries.find((e) => e.name === 'src')
  assert.equal(src.rel, 'src')
})

await check('skip-list folders are dimmed, normal folders are not', async () => {
  const entries = await listExplorerDir(wf, '')
  const byName = new Map(entries.map((e) => [e.name, e]))
  for (const name of ['node_modules', '.git', 'dist', 'out', 'release', '.astro']) {
    assert.equal(byName.get(name)?.dimmed, true, `${name} dimmed`)
  }
  assert.equal(byName.get('src')?.dimmed, undefined, 'src not dimmed')
  assert.equal(byName.get('Beta')?.dimmed, undefined, 'Beta not dimmed')
})

await check('symlinks are listed as kind symlink and never followed', async () => {
  const entries = await listExplorerDir(wf, '')
  const byName = new Map(entries.map((e) => [e.name, e]))
  assert.equal(byName.get('link-dir')?.kind, 'symlink')
  assert.equal(byName.get('link-file.txt')?.kind, 'symlink')
  // descending INTO the symlinked folder is refused (the guards reject
  // any path with a symlink segment below the work folder)
  await assert.rejects(() => listExplorerDir(wf, 'link-dir'), /symlink/i)
  // and the listing of the work folder itself never shows the outside
  // folder's contents under the symlink
  assert.ok(!entries.some((e) => e.name === 'secret.txt'), 'outside content never listed')
})

await check('listing is lazy: one level per call', async () => {
  const src = await listExplorerDir(wf, 'src')
  assert.deepEqual(src.map((e) => e.name).sort(), ['layouts', 'main.ts'])
  const layouts = await listExplorerDir(wf, 'src/layouts')
  assert.deepEqual(layouts.map((e) => e.name), ['Layout.astro'])
  // a listing never recurses: 'src' does not contain Layout.astro
  assert.ok(!src.some((e) => e.name === 'Layout.astro'), 'no recursion')
})

await check('listing a missing folder or a file errors clearly', async () => {
  await assert.rejects(() => listExplorerDir(wf, 'no-such-dir'), /no longer exists/i)
  await assert.rejects(() => listExplorerDir(wf, 'README.md'), /not a folder/i)
})

/* ---------------- part 2: the read path ---------------- */

await check('read: text with the highlight language', async () => {
  const res = await readExplorerFile(wf, 'src/main.ts')
  assert.equal(res.kind, 'text')
  assert.equal(res.lang, 'ts')
  assert.equal(res.text, 'console.log(1)\n')
  const astro = await readExplorerFile(wf, 'src/layouts/Layout.astro')
  assert.equal(astro.kind, 'text')
  // astro has no grammar of its own in highlight.ts: it opens as HTML
  assert.equal(astro.lang, 'html')
})

await check('read: image as data URL (existing preview set)', async () => {
  writeFileSync(join(wf, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  const res = await readExplorerFile(wf, 'photo.png')
  assert.equal(res.kind, 'image')
  assert.ok(res.dataUrl.startsWith('data:image/png;base64,'), 'png data URL')
})

await check('read: gif/webp open in the image preview, svg stays code (review 1 F9)', async () => {
  writeFileSync(join(wf, 'anim.gif'), Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00', 'latin1'))
  const gif = await readExplorerFile(wf, 'anim.gif')
  assert.equal(gif.kind, 'image')
  assert.ok(gif.dataUrl.startsWith('data:image/gif;base64,'))
  writeFileSync(join(wf, 'pic.webp'), Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0]))
  const webp = await readExplorerFile(wf, 'pic.webp')
  assert.equal(webp.kind, 'image')
  assert.ok(webp.dataUrl.startsWith('data:image/webp;base64,'))
  writeFileSync(join(wf, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>')
  const svg = await readExplorerFile(wf, 'logo.svg')
  assert.equal(svg.kind, 'text')
})

await check('read: over 2 MB is a notice, never the bytes', async () => {
  writeFileSync(join(wf, 'big.txt'), 'x'.repeat(EDITOR_MAX_BYTES + 1))
  const res = await readExplorerFile(wf, 'big.txt')
  assert.equal(res.kind, 'notice')
  assert.equal(res.reason, 'too-large')
  assert.ok(!('text' in res), 'no bytes in the result')
  // positive control: just under the cap still reads as text
  writeFileSync(join(wf, 'ok-size.txt'), 'x'.repeat(64))
  const ok = await readExplorerFile(wf, 'ok-size.txt')
  assert.equal(ok.kind, 'text')
})

await check('read: binary is a notice (extension and NUL sniff)', async () => {
  writeFileSync(join(wf, 'blob.bin'), Buffer.from([1, 2, 3]))
  const byExt = await readExplorerFile(wf, 'blob.bin')
  assert.equal(byExt.kind, 'notice')
  assert.equal(byExt.reason, 'binary')
  // a .txt full of NULs is binary whatever the extension says
  writeFileSync(join(wf, 'sneaky.txt'), Buffer.from([0x61, 0x00, 0x62]))
  const sniffed = await readExplorerFile(wf, 'sneaky.txt')
  assert.equal(sniffed.kind, 'notice')
  assert.equal(sniffed.reason, 'binary')
})

await check('read: containment refusals and missing files', async () => {
  const outside = await readExplorerFile(wf, '../purr-test-explorer-outside-none/secret.txt')
  assert.equal(outside.kind, 'notice')
  assert.equal(outside.reason, 'rejected')
  const purr = await readExplorerFile(wf, '.purr/hidden.txt')
  assert.equal(purr.kind, 'notice')
  assert.equal(purr.reason, 'rejected')
  const missing = await readExplorerFile(wf, 'no-such.txt')
  assert.equal(missing.kind, 'error')
  const dir = await readExplorerFile(wf, 'src')
  assert.equal(dir.kind, 'error')
})

await check('explorerLangFor maps extensions (case-insensitive, unknown empty)', () => {
  assert.equal(explorerLangFor('a.tsx'), 'tsx')
  assert.equal(explorerLangFor('A.MD'), 'md')
  assert.equal(explorerLangFor('x.astro'), 'html')
  assert.equal(explorerLangFor('noext'), '')
  assert.equal(explorerLangFor('a.unknownext'), '')
})

/* ---------------- part 3: the save path ---------------- */

await check('save: writes the file and records a checkpoint Undo covers', async () => {
  writeFileSync(join(wf, 'notes.txt'), 'original\n')
  const res = await saveExplorerFile(wf, 'notes.txt', 'changed\n')
  assert.equal(res.ok, true, `save refused: ${res.error}`)
  assert.ok(res.runId && RUN_ID_PATTERN.test(res.runId), `run id shape: ${res.runId}`)
  assert.equal(readFileSync(join(wf, 'notes.txt'), 'utf8'), 'changed\n')
  // the checkpoint manifest exists under .purr/undo/<runId> with an edit
  // entry and a backup of the original content
  const manifestPath = join(wf, '.purr', 'undo', res.runId, 'manifest.json')
  assert.ok(existsSync(manifestPath), 'manifest.json written')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const edit = manifest.entries.find((e) => e.op === 'edit')
  assert.ok(edit, 'an edit entry')
  assert.ok(edit.path.endsWith('notes.txt'), `entry path: ${edit.path}`)
  const backupPath = join(wf, '.purr', 'undo', res.runId, edit.backup)
  assert.ok(existsSync(backupPath), 'the backup file exists')
  assert.equal(readFileSync(backupPath, 'utf8'), 'original\n')
  // the session's existing undo restores the original content
  const undo = await undoRun(wf, res.runId)
  assert.equal(undo.ok, true, `undo refused: ${undo.error}`)
  assert.ok(undo.restored >= 1, 'something restored')
  assert.equal(readFileSync(join(wf, 'notes.txt'), 'utf8'), 'original\n')
})

await check('save: a new file is a create entry and Undo removes it', async () => {
  const res = await saveExplorerFile(wf, 'brand-new.txt', 'hello\n')
  assert.equal(res.ok, true, `save refused: ${res.error}`)
  assert.ok(res.runId)
  const manifest = JSON.parse(readFileSync(join(wf, '.purr', 'undo', res.runId, 'manifest.json'), 'utf8'))
  const create = manifest.entries.find((e) => e.op === 'create')
  assert.ok(create, 'a create entry')
  const undo = await undoRun(wf, res.runId)
  assert.equal(undo.ok, true)
  assert.ok(!existsSync(join(wf, 'brand-new.txt')), 'undo removed the new file')
})

await check('save: editor saves keep the undo retention of agent runs (review 1 F8)', async () => {
  const wf2 = join(root, 'prune-wf')
  await fs.mkdir(wf2, { recursive: true })
  const { UNDO_KEEP_RUNS } = await import('../src/main/domains/safety/internal/checkpoints.ts')
  for (let i = 0; i < UNDO_KEEP_RUNS + 3; i++) {
    const res = await saveExplorerFile(wf2, 'note.txt', `v${i}\n`)
    assert.ok(res.ok, res.error)
  }
  const runs = (await fs.readdir(join(wf2, '.purr', 'undo'))).filter((n) => RUN_ID_PATTERN.test(n))
  assert.equal(runs.length, UNDO_KEEP_RUNS)
})

await check('save: containment refusals (never throws, always ok:false)', async () => {
  const cases = [
    ['../escape.txt', 'x', /outside|rejected/i],
    ['.purr/inside.txt', 'x', /internal|rejected/i],
    ['link-dir/through.txt', 'x', /symlink|rejected/i],
    ['link-file.txt', 'x', /symlink|rejected/i],
  ]
  for (const [rel, content, pattern] of cases) {
    const res = await saveExplorerFile(wf, rel, content)
    assert.equal(res.ok, false, `${rel} must be refused`)
    assert.ok(res.error && pattern.test(res.error), `${rel} error: ${res.error}`)
  }
  // positive control: the same paths WERE writable before the guards
  // existed - assert a plain inside path still saves
  const ok = await saveExplorerFile(wf, 'writable.txt', 'yes\n')
  assert.equal(ok.ok, true)
  assert.equal(readFileSync(join(wf, 'writable.txt'), 'utf8'), 'yes\n')
})

await check('save: invalid content, too large, and folders are refused', async () => {
  const notString = await saveExplorerFile(wf, 'x.txt', 42)
  assert.equal(notString.ok, false)
  const tooBig = await saveExplorerFile(wf, 'x.txt', 'x'.repeat(EDITOR_MAX_BYTES + 1))
  assert.equal(tooBig.ok, false)
  const folder = await saveExplorerFile(wf, 'src', 'x')
  assert.equal(folder.ok, false)
  // none of the refusals wrote anything
  assert.ok(!existsSync(join(wf, 'x.txt')), 'no file written by a refusal')
})

/* ---------------- part 6: git colouring ---------------- */

await check('porcelain parser: modified, untracked, deleted', () => {
  const out = ' M mod.txt\0?? new.txt\0 D gone.txt\0'
  const changes = parseGitPorcelainZ(out)
  // row 45 part 10 (owner addition): the '?'+'?' record keeps the
  // untracked flag so the Explorer row can show U instead of A
  assert.deepEqual(changes, [
    { path: 'mod.txt', status: 'modified' },
    { path: 'new.txt', status: 'added', untracked: true },
    { path: 'gone.txt', status: 'deleted' },
  ])
})

await check('porcelain parser: rename is coloured at its destination (-z reverses the fields)', () => {
  // review 1 F2: with -z git writes "R  <to>\0<from>\0" (the field order is
  // reversed against the short format's "from -> to"); the old path is a
  // separate NUL field, consumed, never parsed as a record of its own
  const changes = parseGitPorcelainZ('R  new.txt\0old.txt\0 M other.txt\0')
  assert.deepEqual(changes, [
    { path: 'new.txt', status: 'renamed' },
    { path: 'other.txt', status: 'modified' },
  ])
  // row 45 part 10 (owner addition) + review 1 F2: 'C' is a COPY (it reads
  // like a rename); the conflict C letter belongs to the unmerged pairs
  assert.deepEqual(parseGitPorcelainZ('C  copy.txt\0base.txt\0'), [
    { path: 'copy.txt', status: 'renamed' },
  ])
  assert.deepEqual(parseGitPorcelainZ('UU both.txt\0AA added.txt\0DD gone.txt\0UD ud.txt\0'), [
    { path: 'both.txt', status: 'modified', conflicted: true },
    { path: 'added.txt', status: 'added', conflicted: true },
    { path: 'gone.txt', status: 'deleted', conflicted: true },
    { path: 'ud.txt', status: 'deleted', conflicted: true },
  ])
})

await check('porcelain parser: untracked folder slash, ignored, empty', () => {
  assert.deepEqual(parseGitPorcelainZ('?? dir/\0'), [{ path: 'dir', status: 'added', untracked: true }])
  assert.deepEqual(parseGitPorcelainZ('!! ignored.txt\0'), [])
  // positive control: the same parser finds the changes above, so the
  // empty results are not a pattern that matches nothing
  assert.ok(parseGitPorcelainZ(' M x\0').length === 1)
  assert.deepEqual(parseGitPorcelainZ(''), [])
})

await check('gitStatus: a real repository reports the fixture changes', async () => {
  const repo = join(root, 'repo')
  await fs.mkdir(repo, { recursive: true })
  const git = (args) => execFileSync('git', ['-c', 'user.email=t@t.local', '-c', 'user.name=t', ...args], { cwd: repo, encoding: 'utf8' })
  git(['init', '-q', '-b', 'main'])
  writeFileSync(join(repo, 'tracked.txt'), 'v1\n')
  writeFileSync(join(repo, 'doomed.txt'), 'bye\n')
  git(['add', '-A'])
  git(['commit', '-qm', 'init'])
  writeFileSync(join(repo, 'tracked.txt'), 'v2\n') // modified
  rmSync(join(repo, 'doomed.txt')) // deleted
  writeFileSync(join(repo, 'fresh.txt'), 'new\n') // untracked
  const res = await gitStatus(repo)
  assert.ok(res && res.available, 'git available in a repository')
  const byPath = new Map(res.changes.map((c) => [c.path, c.status]))
  assert.equal(byPath.get('tracked.txt'), 'modified')
  assert.equal(byPath.get('doomed.txt'), 'deleted')
  assert.equal(byPath.get('fresh.txt'), 'added')
  // positive control: the parser is not vacuous on this output
  assert.ok(res.changes.length >= 3)
})

await check('gitStatus: a real staged rename reports the new path (review 1 F2)', async () => {
  const repo = join(root, 'repo-rename')
  await fs.mkdir(repo, { recursive: true })
  const git = (args) => execFileSync('git', ['-c', 'user.email=t@t.local', '-c', 'user.name=t', ...args], { cwd: repo, encoding: 'utf8' })
  git(['init', '-q', '-b', 'main'])
  writeFileSync(join(repo, 'before.txt'), 'same content\n')
  git(['add', '-A'])
  git(['commit', '-qm', 'init'])
  git(['mv', 'before.txt', 'after.txt'])
  const res = await gitStatus(repo)
  assert.ok(res && res.available)
  assert.deepEqual(res.changes, [{ path: 'after.txt', status: 'renamed' }])
})

await check('gitStatus: a work folder inside a repository gets paths relative to itself (review 1 F1)', async () => {
  const repo = join(root, 'mono')
  const pkg = join(repo, 'packages', 'app')
  await fs.mkdir(join(pkg, 'src'), { recursive: true })
  const git = (args) => execFileSync('git', ['-c', 'user.email=t@t.local', '-c', 'user.name=t', ...args], { cwd: repo, encoding: 'utf8' })
  git(['init', '-q', '-b', 'main'])
  writeFileSync(join(pkg, 'src', 'main.ts'), 'v1\n')
  writeFileSync(join(repo, 'root.txt'), 'v1\n')
  git(['add', '-A'])
  git(['commit', '-qm', 'init'])
  writeFileSync(join(pkg, 'src', 'main.ts'), 'v2\n') // modified, inside the work folder
  writeFileSync(join(pkg, 'fresh.txt'), 'new\n') // untracked, inside
  writeFileSync(join(repo, 'root.txt'), 'v2\n') // modified OUTSIDE the work folder
  const res = await gitStatus(pkg)
  assert.ok(res && res.available)
  const byPath = new Map(res.changes.map((c) => [c.path, c.status]))
  assert.equal(byPath.get('src/main.ts'), 'modified')
  assert.equal(byPath.get('fresh.txt'), 'added')
  // nothing outside the work folder, and no repository-root prefix left
  assert.equal(res.changes.length, 2, JSON.stringify(res.changes))
  assert.ok(res.changes.every((c) => !c.path.startsWith('packages/') && !c.path.includes('root.txt')))
})

await check('gitStatus: not a repository skips the colouring (null)', async () => {
  const plain = join(root, 'plain')
  await fs.mkdir(plain, { recursive: true })
  const res = await gitStatus(plain)
  assert.equal(res, null)
})

await check('agentChangedFiles: edit/create/move map to colours; junk skipped', async () => {
  const runId = 'run-12345678-1234-1234-1234-123456789abc'
  const dir = join(wf, '.purr', 'undo', runId)
  await fs.mkdir(dir, { recursive: true })
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({
    entries: [
      { op: 'edit', path: 'a.txt', backup: 'b', sha256After: '' },
      { op: 'create', path: 'b.txt', sha256After: '' },
      { op: 'move', from: 'c.txt', to: 'd.txt' },
      { op: 'edit', path: '', backup: 'x', sha256After: '' },
    ],
  }))
  const changes = await agentChangedFiles(wf, [runId, 'not-a-run-id', 42])
  const byPath = new Map(changes.map((c) => [c.path, c.status]))
  assert.equal(byPath.get('a.txt'), 'modified')
  assert.equal(byPath.get('b.txt'), 'added')
  assert.equal(byPath.get('c.txt'), 'deleted')
  assert.equal(byPath.get('d.txt'), 'modified')
  assert.ok(!byPath.has(''), 'the empty path contributes nothing')
  // positive control: a run id with no manifest contributes nothing
  const none = await agentChangedFiles(wf, ['run-99999999-1234-1234-1234-123456789abc'])
  assert.equal(none.length, 0)
  assert.deepEqual(await agentChangedFiles(wf, 'nope'), [])
})

/* ---------------- row 47 part 3: Source control vs Explorer ---------------- */

const { RunCheckpoint } = await import('../src/main/domains/safety/internal/checkpoints.ts')
const gitScm47 = await import('../src/main/domains/documents/internal/gitScm.ts')
const scmShared47 = await import('../src/shared/scm.ts')

function makeRepo47(name) {
  const repo = join(root, name)
  mkdirSync(repo, { recursive: true })
  const git = (args) => execFileSync('git', ['-c', 'user.email=t@t.local', '-c', 'user.name=t', ...args], { cwd: repo, encoding: 'utf8' })
  git(['init', '-q', '-b', 'main'])
  return { repo, git }
}

// row 57 part 1: the generated content keeps the local state ignored but
// un-ignores instructions.md and skills/** (PURR_GITIGNORE_CONTENT)
const PURR_GI_57 = '*\n!instructions.md\n!skills/\n!skills/**\n'
await check('row47-3a + 57/1: a checkpoint write creates .purr/.gitignore with the row 57 content (new .purr)', async () => {
  const dir = join(root, 'r47-gi-new')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'a.txt'), 'v1\n')
  assert.equal(existsSync(join(dir, '.purr')), false, 'no .purr before the write')
  const res = await saveExplorerFile(dir, 'a.txt', 'v2\n')
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(readFileSync(join(dir, '.purr', '.gitignore'), 'utf8'), PURR_GI_57)
  // the agent's own checkpoint path writes it too (a RunCheckpoint, no editor)
  const dir2 = join(root, 'r47-gi-agent')
  mkdirSync(dir2, { recursive: true })
  writeFileSync(join(dir2, 'b.txt'), 'v1\n')
  const cp = new RunCheckpoint(dir2, 'run-47474747-4747-4747-4747-474747474747')
  await cp.beforeWrite(join(dir2, 'b.txt'))
  writeFileSync(join(dir2, 'b.txt'), 'v2\n')
  await cp.afterWrite(join(dir2, 'b.txt'))
  await cp.commit()
  assert.equal(readFileSync(join(dir2, '.purr', '.gitignore'), 'utf8'), PURR_GI_57)
})

await check('row47-3a: an existing .purr/ gets the .gitignore on the next write; an existing one is never overwritten', async () => {
  const dir = join(root, 'r47-gi-existing')
  mkdirSync(join(dir, '.purr'), { recursive: true })
  writeFileSync(join(dir, '.purr', 'instructions.md'), 'be brief\n')
  writeFileSync(join(dir, 'a.txt'), 'v1\n')
  assert.equal(existsSync(join(dir, '.purr', '.gitignore')), false)
  assert.equal((await saveExplorerFile(dir, 'a.txt', 'v2\n')).ok, true)
  assert.equal(readFileSync(join(dir, '.purr', '.gitignore'), 'utf8'), PURR_GI_57)
  // the user's own .gitignore at the root is never created or touched
  assert.equal(existsSync(join(dir, '.gitignore')), false)
  // a custom .purr/.gitignore stays as it is
  const dir2 = join(root, 'r47-gi-custom')
  mkdirSync(join(dir2, '.purr'), { recursive: true })
  writeFileSync(join(dir2, '.purr', '.gitignore'), 'undo/\n')
  writeFileSync(join(dir2, 'a.txt'), 'v1\n')
  assert.equal((await saveExplorerFile(dir2, 'a.txt', 'v2\n')).ok, true)
  assert.equal(readFileSync(join(dir2, '.purr', '.gitignore'), 'utf8'), 'undo/\n')
})

await check('row47-3a: git status in a fixture repo after an agent edit lists only the edited file, never .purr/', async () => {
  const { repo, git } = makeRepo47('r47-repo-status')
  writeFileSync(join(repo, 'x.txt'), 'v1\n')
  writeFileSync(join(repo, 'y.txt'), 'v1\n')
  git(['add', '-A'])
  git(['commit', '-qm', 'init'])
  // two agent runs, like the owner's screenshot (1.bak + manifest.json twice)
  for (const id of ['run-11111111-1111-1111-1111-111111111111', 'run-22222222-2222-2222-2222-222222222222']) {
    const cp = new RunCheckpoint(repo, id)
    await cp.beforeWrite(join(repo, 'x.txt'))
    writeFileSync(join(repo, 'x.txt'), `edited by ${id}\n`)
    await cp.afterWrite(join(repo, 'x.txt'))
    await cp.commit()
  }
  assert.ok(existsSync(join(repo, '.purr', 'undo')), 'the checkpoints exist on disk')
  const porcelain = git(['status', '--porcelain=v1', '-uall'])
  const lines = porcelain.split('\n').filter((l) => l !== '')
  assert.deepEqual(lines, [' M x.txt'], porcelain)
  // the app's own readers agree
  const ex = await gitStatus(repo)
  assert.deepEqual(ex.changes, [{ path: 'x.txt', status: 'modified' }])
  const sc = await gitScm47.scmStatus(repo)
  assert.deepEqual(sc.changes.map((c) => c.path), ['x.txt'])
})

await check('row47-3a: Explorer and SCM skip .purr/ defensively (a .purr/ with no .gitignore yet); Stage all never stages it', async () => {
  const { repo, git } = makeRepo47('r47-repo-defensive')
  writeFileSync(join(repo, 'x.txt'), 'v1\n')
  git(['add', '-A'])
  git(['commit', '-qm', 'init'])
  mkdirSync(join(repo, '.purr', 'undo', 'run-x', 'files'), { recursive: true })
  writeFileSync(join(repo, '.purr', 'undo', 'run-x', 'manifest.json'), '{}')
  writeFileSync(join(repo, '.purr', 'undo', 'run-x', 'files', '1.bak'), 'old')
  writeFileSync(join(repo, 'fresh.txt'), 'new\n')
  // positive control: git itself DOES see the .purr files here
  const raw = git(['status', '--porcelain=v1', '-uall'])
  assert.ok(raw.includes('.purr/'), 'the fixture is not vacuous: git lists .purr/ without the .gitignore')
  const ex = await gitStatus(repo)
  assert.deepEqual(ex.changes.map((c) => c.path), ['fresh.txt'])
  assert.equal(ex.changes[0].untracked, true, 'the untracked refinement survives')
  const sc = await gitScm47.scmStatus(repo)
  assert.deepEqual(sc.changes.map((c) => c.path), ['fresh.txt'])
  const staged = await gitScm47.scmStageAll(repo)
  assert.equal(staged.ok, true, JSON.stringify(staged))
  const cached = git(['diff', '--cached', '--name-only']).split('\n').filter((l) => l !== '')
  assert.deepEqual(cached, ['fresh.txt'])
})

await check('row47-3b: in a git fixture the Explorer letter for a file the agent edited and then reverted is none', async () => {
  const { repo, git } = makeRepo47('r47-repo-revert')
  writeFileSync(join(repo, 'About.astro'), '<h1>About</h1>\n')
  git(['add', '-A'])
  git(['commit', '-qm', 'init'])
  const runId = 'run-33333333-3333-3333-3333-333333333333'
  const cp = new RunCheckpoint(repo, runId)
  await cp.beforeWrite(join(repo, 'About.astro'))
  writeFileSync(join(repo, 'About.astro'), '<h1>Changed</h1>\n')
  await cp.afterWrite(join(repo, 'About.astro'))
  await cp.commit()
  // the agent reverts its own edit (a second write back to the committed text)
  writeFileSync(join(repo, 'About.astro'), '<h1>About</h1>\n')
  const ex = await gitStatus(repo)
  assert.deepEqual(ex.changes, [], 'git sees no change')
  // the checkpoint still records the edit (the source of the old M) ...
  assert.deepEqual(await agentChangedFiles(repo, [runId]), [{ path: 'About.astro', status: 'modified' }])
  // ... but in a repository the Explorer's run marks are none
  assert.deepEqual(await explorer.explorerRunChanges(repo, [runId]), [])
  const letter = scmShared47.treeStatusGlyph(new Map(ex.changes.map((c) => [c.path, c])).get('About.astro') ?? { status: '' }).letter
  assert.equal(letter, '')
  // positive control: outside git the same checkpoint DOES mark the file M
  const plain = join(root, 'r47-plain-revert')
  mkdirSync(plain, { recursive: true })
  writeFileSync(join(plain, 'About.astro'), '<h1>About</h1>\n')
  const cp2 = new RunCheckpoint(plain, runId)
  await cp2.beforeWrite(join(plain, 'About.astro'))
  writeFileSync(join(plain, 'About.astro'), '<h1>Changed</h1>\n')
  await cp2.afterWrite(join(plain, 'About.astro'))
  await cp2.commit()
  const marks = await explorer.explorerRunChanges(plain, [runId])
  assert.deepEqual(marks, [{ path: 'About.astro', status: 'modified' }])
  assert.equal(scmShared47.treeStatusGlyph(marks[0]).letter, 'M')
})

await check('row47-3c: scmPathParts splits name and folder; isPurrInternalRel', () => {
  assert.deepEqual(scmShared47.scmPathParts('a/x.txt'), { name: 'x.txt', dir: 'a' })
  assert.deepEqual(scmShared47.scmPathParts('b/c/x.txt'), { name: 'x.txt', dir: 'b/c' })
  assert.deepEqual(scmShared47.scmPathParts('x.txt'), { name: 'x.txt', dir: '' })
  for (const yes of ['.purr', '.purr/', '.purr/undo/run-1/manifest.json', './.purr/x']) assert.equal(scmShared47.isPurrInternalRel(yes), true, yes)
  for (const no of ['.purrfect', 'src/.purr', 'purr/x', '.purr.txt']) assert.equal(scmShared47.isPurrInternalRel(no), false, no)
})

/* ---------------- part 5: the fileIcon mapping ---------------- */

await check('fileIcon: one mapping table over a list of names', () => {
  const cases = [
    // name, family, colorVar, badge text
    ['app.js', 'badge', '--warn', 'JS'],
    ['app.mjs', 'badge', '--warn', 'JS'],
    ['app.ts', 'badge', '--accent', 'TS'],
    ['app.jsx', 'badge', '--accent', 'JSX'],
    ['app.tsx', 'badge', '--accent', 'TSX'],
    ['index.php', 'badge', '--text-2', 'PHP'],
    ['main.py', 'badge', '--text-2', 'PY'],
    ['main.go', 'badge', '--text-2', 'GO'],
    ['main.rs', 'badge', '--text-2', 'RS'],
    ['run.sh', 'badge', '--text-2', 'SH'],
    ['data.json', 'braces', '--warn', '{}'],
    ['style.css', 'hash', '--bad', '#'],
    ['index.html', 'tags', '--bad', '<>'],
    // row 56 part 10: Astro has its own glyph and an .svg is an image
    ['Page.astro', 'astro', '--bad'],
    ['favicon.svg', 'picture', '--ok'],
    ['App.vue', 'tags', '--bad', '<>'],
    ['README.md', 'mdown', '--text-2', 'M\u2193'],
    ['photo.png', 'picture', '--ok'],
    ['photo.jpeg', 'picture', '--ok'],
    // row 45 part 10: the grey families are coloured now (gears --warn,
    // locks --ok, the generic page --text-2); the row changes this mapping
    ['package.json', 'gear', '--warn'],
    ['.env', 'gear', '--warn'],
    ['.env.local', 'gear', '--warn'],
    ['tsconfig.json', 'gear', '--warn'],
    ['tsconfig.node.json', 'gear', '--warn'],
    ['vite.config.ts', 'gear', '--warn'],
    ['yarn.lock', 'lock', '--ok'],
    ['custom.lock', 'lock', '--ok'],
    ['notes.txt', 'page', '--text-2'],
    ['makefile', 'page', '--text-2'],
  ]
  for (const [name, family, colorVar, text] of cases) {
    const icon = fileIcon(name)
    assert.equal(icon.family, family, `${name} family`)
    assert.equal(icon.colorVar, colorVar, `${name} colorVar`)
    if (text !== undefined) assert.equal(icon.text, text, `${name} text`)
  }
  // the atom mark only on JSX/TSX
  assert.equal(fileIcon('a.jsx').atom, true)
  assert.equal(fileIcon('a.tsx').atom, true)
  assert.equal(fileIcon('a.js').atom, undefined)
  assert.equal(fileIcon('a.ts').atom, undefined)
})

await check('fileIcon: folder glyphs closed/open', () => {
  assert.equal(folderIcon(false).family, 'folder')
  assert.equal(folderIcon(true).family, 'folder-open')
  // row 45 part 10: folders take the accent variable, not grey
  assert.equal(folderIcon(false).colorVar, '--accent')
})

// row 46 part 4: the General group's chat-bubble icon comes from the SAME
// module and the same drawing rules as the folder glyph (row 43): a 16-unit
// viewBox, the folder glyph's stroke width. Owner 2026-12-17: it takes the
// folder glyph's colour (--accent) too, replacing the muted --text-3.
await check('row 46 part 4: the chat-bubble glyph (two overlapping bubbles, accent like the folder, folder-glyph stroke)', () => {
  const chat = chatBubbleIcon()
  assert.equal(chat.family, 'chat')
  assert.equal(chat.colorVar, '--accent')
  const svg = fileIconSvg(chat)
  assert.ok(svg.startsWith('<svg'), 'an svg string')
  assert.ok(svg.includes('viewBox="0 0 16 16"'), 'the folder glyph viewBox')
  assert.ok(svg.includes('var(--accent)'), 'the same accent colour as the folder glyph')
  assert.ok(!svg.includes('var(--text-3)'), 'the muted colour is gone (owner 2026-12-17)')
  const strokes = [...svg.matchAll(/stroke-width="([\d.]+)"/g)].map((m) => m[1])
  assert.ok(strokes.length >= 2, 'two bubbles = at least two strokes')
  // same stroke as the folder glyph (folder/glyph paths draw at 1.05)
  const folderStrokes = [...fileIconSvg(folderIcon(true)).matchAll(/stroke-width="([\d.]+)"/g)].map((m) => m[1])
  assert.ok(folderStrokes.length >= 1 && folderStrokes.every((w) => w === '1.05'), 'the folder glyph stroke is 1.05')
  assert.ok(strokes.every((w) => w === '1.05'), 'the chat glyph draws at the folder glyph stroke')
  // positive control: the badge family (a.js) draws a DIFFERENT stroke, so
  // the check above is not a regex that matches every icon
  const badgeStrokes = [...fileIconSvg(fileIcon('a.js')).matchAll(/stroke-width="([\d.]+)"/g)].map((m) => m[1])
  assert.ok(badgeStrokes.length > 0 && badgeStrokes.some((w) => w !== '1.05'), 'the badge icon does not accidentally pass the stroke check')
})

await check('fileIconSvg/treeChevronSvg draw with the mapped variables', () => {
  const js = fileIconSvg(fileIcon('a.js'))
  assert.ok(js.startsWith('<svg'), 'an svg string')
  assert.ok(js.includes('var(--warn)'), 'the JS colour variable')
  assert.ok(js.includes('>JS<'), 'the badge text')
  const pic = fileIconSvg(fileIcon('a.png'))
  assert.ok(pic.includes('var(--ok)'), 'the picture colour variable')
  const chevClosed = treeChevronSvg(false)
  const chevOpen = treeChevronSvg(true)
  assert.ok(!chevClosed.includes('rotate'), 'closed chevron does not rotate')
  assert.ok(chevOpen.includes('rotate(90deg)'), 'open chevron rotates')
})

/* ---------------- report ---------------- */

await cleanup()
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1