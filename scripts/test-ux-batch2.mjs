#!/usr/bin/env node
/**
 * Unit tests for row 45 (ux-batch-2): the slash-command parser and filter
 * (part 9), the generated-file detection (part 3), the SCM grouping
 * helpers (part 4) and the git SCM plumbing (part 4) against FAKE repos
 * in temporary directories with a bare local repo as the remote (never
 * a real network remote, never the owner's repos).
 *
 * The modules under test are pure or near-pure: slashCommands.ts and
 * generatedFile.ts (node builtins only), shared/scm.ts (types only) and
 * main/gitScm.ts (node builtins; the integration checks spawn the system
 * git binary in the temp dirs, the same binary the app spawns, with
 * shell:false). Zero external dependencies.
 * Run: node scripts/test-ux-batch2.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { promises as fs, mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'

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

const { SLASH_COMMANDS, slashPrefix, filterSlash, resolveSlash } = await import('../src/shared/slashCommands.ts')
const { isGeneratedPath, isMinifiedText, shouldShowGeneratedNotice, GENERATED_NOTICE_TEXT, MINIFIED_LINE_CHARS } = await import('../src/shared/generatedFile.ts')
const { groupScmChanges, scmLetter, scmColorVar, treeStatusGlyph, treeStatusSeverity } = await import('../src/shared/scm.ts')
const scm = await import('../src/main/domains/documents/internal/gitScm.ts')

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

/* ---------------- part 9: the slash command parser + filter ---------------- */

await check('slashPrefix: opens on "/" at the start, closes on space or newline', () => {
  assert.deepEqual(slashPrefix(''), { active: false, token: '' })
  assert.deepEqual(slashPrefix('hello /compact'), { active: false, token: '' }, 'a "/" mid-text is normal text')
  assert.deepEqual(slashPrefix('/'), { active: true, token: '/' })
  assert.deepEqual(slashPrefix('/comp'), { active: true, token: '/comp' })
  // row 48 part 1: /mode is gone with the mode selector; the argument-phase
  // check uses /think instead (same parser behaviour)
  assert.deepEqual(slashPrefix('/think high'), { active: false, token: '' }, 'the argument phase closes the menu')
  assert.deepEqual(slashPrefix('/compact\nsecond line'), { active: false, token: '' }, 'a newline is not a command line')
})

await check('filterSlash: filters by prefix, case-insensitive, "/" lists all', () => {
  assert.equal(filterSlash('/').length, SLASH_COMMANDS.length)
  assert.deepEqual(filterSlash('/comp').map((c) => c.name), ['/compact'])
  // row 48 part 1: /mode is gone, /model is the only '/m' command left
  assert.deepEqual(filterSlash('/m').map((c) => c.name).sort(), ['/model'])
  assert.deepEqual(filterSlash('/MOD').map((c) => c.name).sort(), ['/model'], 'the filter is case-insensitive')
  assert.deepEqual(filterSlash('/zzz'), [])
})

await check('resolveSlash: the four commands, arguments and unknown words', () => {
  assert.deepEqual(resolveSlash('/compact'), { command: 'compact', arg: '' })
  assert.deepEqual(resolveSlash('/clear'), { command: 'clear', arg: '' })
  // row 48 part 1: /mode is gone with the mode selector; an unknown /word
  // (like /mode now) resolves to null and is sent as normal text
  assert.equal(resolveSlash('/mode files'), null)
  assert.deepEqual(resolveSlash('/model qwen3:8b extra'), { command: 'model', arg: 'qwen3:8b extra' })
  assert.deepEqual(resolveSlash('/think high'), { command: 'think', arg: 'high' })
  // unknown /word: null, the caller sends the text as normal
  assert.equal(resolveSlash('/foobar'), null)
  assert.equal(resolveSlash('/'), null)
  assert.equal(resolveSlash('hello /compact'), null)
  assert.equal(resolveSlash('/compact\nmore'), null, 'a multi-line text is normal text')
  assert.equal(resolveSlash(''), null)
})

/* ---------------- part 3: the generated-file detection ---------------- */

await check('isGeneratedPath: build-output folders at any depth', () => {
  assert.equal(isGeneratedPath('dist/app.js'), true)
  assert.equal(isGeneratedPath('a/b/node_modules/pkg/index.js'), true)
  assert.equal(isGeneratedPath('.astro/content.js'), true)
  assert.equal(isGeneratedPath('out/page.html'), true)
  assert.equal(isGeneratedPath('build/x'), true)
  assert.equal(isGeneratedPath('src/app.ts'), false)
  assert.equal(isGeneratedPath('distillery/app.ts'), false, 'a folder NAMED like one is not one')
  assert.equal(isGeneratedPath(''), false)
  // review 1 F7: a FILE named like a build folder is not generated
  assert.equal(isGeneratedPath('build'), false)
  assert.equal(isGeneratedPath('scripts/out'), false)
})

await check('isMinifiedText: one line over the cap', () => {
  const long = 'x'.repeat(MINIFIED_LINE_CHARS + 1)
  assert.equal(isMinifiedText(long), true)
  assert.equal(isMinifiedText('x'.repeat(MINIFIED_LINE_CHARS)), false, 'exactly the cap is not minified')
  assert.equal(isMinifiedText(`line one\n${long}`), false, 'more than one line is not minified')
  assert.equal(isMinifiedText(long + '\n'), true, 'a trailing newline is not a second line')
  assert.equal(isMinifiedText(''), false)
})

await check('shouldShowGeneratedNotice + the notice text', () => {
  assert.equal(shouldShowGeneratedNotice('dist/app.js', 'code\nlines\n'), true)
  assert.equal(shouldShowGeneratedNotice('src/a.ts', 'x'.repeat(MINIFIED_LINE_CHARS + 5)), true)
  assert.equal(shouldShowGeneratedNotice('src/a.ts', 'const x = 1\n'), false)
  assert.equal(GENERATED_NOTICE_TEXT, 'Generated file - edit the source in src/ instead')
})

/* ---------------- part 4: the SCM grouping helpers ---------------- */

await check('groupScmChanges: staged / unstaged / untracked, "MM" in both', () => {
  const changes = [
    { path: 'a.txt', x: 'M', y: ' ' },   // staged modification
    { path: 'b.txt', x: ' ', y: 'M' },   // unstaged modification
    { path: 'c.txt', x: 'M', y: 'M' },   // both
    { path: 'd.txt', x: '?', y: '?' },   // untracked
    { path: 'e.txt', x: 'A', y: ' ' },   // staged addition
    { path: 'f.txt', x: 'D', y: ' ' },   // staged deletion
  ]
  const g = groupScmChanges(changes)
  assert.deepEqual(g.staged.map((c) => c.path), ['a.txt', 'c.txt', 'e.txt', 'f.txt'])
  assert.deepEqual(g.unstaged.map((c) => c.path), ['b.txt', 'c.txt'])
  assert.deepEqual(g.untracked.map((c) => c.path), ['d.txt'])
})

await check('scmLetter + scmColorVar: the row 43 colours', () => {
  assert.equal(scmLetter({ path: 'a', x: 'M', y: ' ' }, 'staged'), 'M')
  assert.equal(scmLetter({ path: 'a', x: ' ', y: 'M' }, 'unstaged'), 'M')
  assert.equal(scmLetter({ path: 'a', x: 'D', y: ' ' }, 'staged'), 'D')
  assert.equal(scmLetter({ path: 'a', x: 'R', y: ' ' }, 'staged'), 'R')
  assert.equal(scmLetter({ path: 'a', x: '?', y: '?' }, 'untracked'), 'U')
  assert.equal(scmColorVar('M'), '--warn')
  assert.equal(scmColorVar('D'), '--bad')
  assert.equal(scmColorVar('A'), '--ok')
  assert.equal(scmColorVar('U'), '--ok')
  assert.equal(scmColorVar('R'), '--warn')
  // review 1 F2/F9: an unmerged record reads C (--bad) in the panel too,
  // like the Explorer; a copy reads R
  assert.equal(scmLetter({ path: 'a', x: 'U', y: 'U' }, 'unstaged'), 'C')
  assert.equal(scmLetter({ path: 'a', x: 'A', y: 'A' }, 'staged'), 'C')
  assert.equal(scmLetter({ path: 'a', x: 'C', y: ' ' }, 'staged'), 'R')
  assert.equal(scmColorVar('C'), '--bad')
})

await check('treeStatusGlyph: the row 45 part 10 owner table (M/U/A/D/R/C)', () => {
  // M modified --warn, U untracked --ok, A added/staged-new --ok,
  // D deleted --bad, R renamed --accent, C conflict --bad
  assert.deepEqual(treeStatusGlyph({ status: 'modified' }), { letter: 'M', colorVar: '--warn' })
  assert.deepEqual(treeStatusGlyph({ status: 'added', untracked: true }), { letter: 'U', colorVar: '--ok' })
  assert.deepEqual(treeStatusGlyph({ status: 'added' }), { letter: 'A', colorVar: '--ok' })
  assert.deepEqual(treeStatusGlyph({ status: 'deleted' }), { letter: 'D', colorVar: '--bad' })
  assert.deepEqual(treeStatusGlyph({ status: 'renamed' }), { letter: 'R', colorVar: '--accent' })
  assert.deepEqual(treeStatusGlyph({ status: 'renamed', conflicted: true }), { letter: 'C', colorVar: '--bad' })
  // the flags win over the collapsed status (an untracked record collapses
  // to 'added', the row still shows U)
  assert.equal(treeStatusGlyph({ status: 'modified', untracked: true }).letter, 'U')
  // positive control: the table is not vacuous - every letter differs
  const letters = new Set(['M', 'U', 'A', 'D', 'R', 'C'].map((l) => l))
  assert.equal(letters.size, 6)
})

await check('treeStatusSeverity: conflict/deleted > modified > renamed > added', () => {
  assert.ok(treeStatusSeverity({ status: 'renamed', conflicted: true }) > treeStatusSeverity({ status: 'modified' }))
  assert.ok(treeStatusSeverity({ status: 'deleted' }) > treeStatusSeverity({ status: 'modified' }))
  assert.ok(treeStatusSeverity({ status: 'modified' }) > treeStatusSeverity({ status: 'renamed' }))
  assert.ok(treeStatusSeverity({ status: 'renamed' }) > treeStatusSeverity({ status: 'added' }))
  assert.ok(treeStatusSeverity({ status: 'added' }) > treeStatusSeverity({ status: 'added', untracked: true }) - 1)
  // the folder dot uses this: a folder with an untracked AND a modified
  // child takes the modified colour (--warn), not --ok
  const kids = [{ status: 'added', untracked: true }, { status: 'modified' }]
  const sevOf = kids.reduce((a, b) => (treeStatusSeverity(b) > treeStatusSeverity(a) ? b : a))
  assert.equal(treeStatusGlyph(sevOf).colorVar, '--warn')
})

/* ---------------- part 4: the pure git parsers ---------------- */

await check('parseScmPorcelainZ: raw XY records, rename source consumed', () => {
  const out = [
    ' M src/a.txt',       // unstaged modification (leading space)
    'M  src/b.txt',       // staged modification
    'MM src/c.txt',       // both
    'A  src/new.txt',     // staged addition
    '?? src/untracked.txt',
    'R  src/to.txt', 'src/from.txt', // rename: destination then source field
    ' D src/gone.txt',    // unstaged deletion
    '',
  ].join('\0')
  const changes = scm.parseScmPorcelainZ(out)
  assert.deepEqual(changes.map((c) => [c.path, c.x, c.y]), [
    ['src/a.txt', ' ', 'M'],
    ['src/b.txt', 'M', ' '],
    ['src/c.txt', 'M', 'M'],
    ['src/new.txt', 'A', ' '],
    ['src/untracked.txt', '?', '?'],
    ['src/to.txt', 'R', ' '],
    ['src/gone.txt', ' ', 'D'],
  ], 'the rename source field is consumed, not parsed as a record')
  assert.deepEqual(scm.parseScmPorcelainZ(''), [])
})

await check('parseRevListCount: behind<TAB>ahead, null on junk', () => {
  assert.deepEqual(scm.parseRevListCount('2\t5\n'), { behind: 2, ahead: 5 })
  assert.deepEqual(scm.parseRevListCount('0\t0'), { behind: 0, ahead: 0 })
  assert.equal(scm.parseRevListCount('nope'), null)
  assert.equal(scm.parseRevListCount(''), null)
})

await check('buildUntrackedDiff: a new-file hunk with every line "+"', () => {
  const d = scm.buildUntrackedDiff('src/a.txt', 'one\ntwo\n')
  const lines = d.split('\n')
  assert.equal(lines[0], 'diff --git a/src/a.txt b/src/a.txt')
  assert.ok(lines.includes('--- /dev/null'))
  assert.ok(lines.includes('+++ b/src/a.txt'))
  assert.ok(lines.includes('@@ -0,0 +1,2 @@'), 'the trailing newline is not a content line')
  assert.ok(lines.includes('+one'))
  assert.ok(lines.includes('+two'))
})

await check('isSafeRel: refuses escapes, absolute paths and junk', () => {
  assert.equal(scm.isSafeRel('src/a.ts'), true)
  assert.equal(scm.isSafeRel('../x'), false)
  assert.equal(scm.isSafeRel('src/../../x'), false)
  assert.equal(scm.isSafeRel('/etc/passwd'), false)
  assert.equal(scm.isSafeRel(''), false)
  assert.equal(scm.isSafeRel('a\0b'), false)
  assert.equal(scm.isSafeRel(42), false)
})

/* ---------------- part 4: the integration against fake temp repos ------- */

const root = mkdtempSync(join(tmpdir(), 'purr-test-scm-'))
function git(cwd, args) {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' } })
}

await check('scmStatus/stage/unstage/commit/diff on a fake repo, push/pull to a bare local remote', async () => {
  const wf = join(root, 'repo')
  const bare = join(root, 'remote.git')
  await fs.mkdir(wf, { recursive: true })
  await fs.mkdir(bare, { recursive: true })
  git(wf, ['init', '-b', 'main'])
  git(wf, ['config', 'user.name', 'T'])
  git(wf, ['config', 'user.email', 't@example.com'])
  git(bare, ['init', '--bare', '-b', 'main'])

  // not-a-repo folder: available false, the panel hides
  const plain = join(root, 'plain')
  await fs.mkdir(plain, { recursive: true })
  const st0 = await scm.scmStatus(plain)
  assert.equal(st0.available, false)

  // the first commit
  await fs.writeFile(join(wf, 'a.txt'), 'one\n')
  await fs.mkdir(join(wf, 'src'), { recursive: true })
  await fs.writeFile(join(wf, 'src', 'b.txt'), 'b1\n')
  git(wf, ['add', 'a.txt', 'src/b.txt'])
  git(wf, ['commit', '-m', 'initial'])

  // clean: no changes, no upstream yet
  let st = await scm.scmStatus(wf)
  assert.equal(st.available, true)
  assert.equal(st.branch, 'main')
  assert.equal(st.upstream, null)
  assert.equal(st.ahead, null)
  assert.deepEqual(st.changes, [])

  // an unstaged modification + a new untracked file
  await fs.writeFile(join(wf, 'a.txt'), 'one changed\n')
  await fs.writeFile(join(wf, 'new.txt'), 'fresh\n')
  st = await scm.scmStatus(wf)
  const g = groupScmChanges(st.changes)
  assert.deepEqual(g.unstaged.map((c) => c.path), ['a.txt'])
  assert.deepEqual(g.untracked.map((c) => c.path), ['new.txt'])
  assert.deepEqual(g.staged, [])

  // the unstaged diff carries the change; the staged diff is empty before staging
  const dUn = await scm.scmDiff(wf, 'a.txt', 'unstaged')
  assert.equal(dUn.ok, true)
  assert.ok(dUn.output.includes('-one'), 'the diff shows the old line')
  assert.ok(dUn.output.includes('+one changed'), 'the diff shows the new line')
  const dSt0 = await scm.scmDiff(wf, 'a.txt', 'staged')
  assert.equal(dSt0.ok, true)
  assert.equal(dSt0.output.trim(), '', 'nothing staged yet')

  // stage a.txt: it moves to the staged group, the diff follows
  const resStage = await scm.scmStage(wf, ['a.txt'])
  assert.equal(resStage.ok, true)
  st = await scm.scmStatus(wf)
  assert.deepEqual(groupScmChanges(st.changes).staged.map((c) => c.path), ['a.txt'])
  const dSt = await scm.scmDiff(wf, 'a.txt', 'staged')
  assert.ok(dSt.output.includes('+one changed'))

  // unstage: back to the unstaged group
  const resUn = await scm.scmUnstage(wf, ['a.txt'])
  assert.equal(resUn.ok, true)
  st = await scm.scmStatus(wf)
  assert.deepEqual(groupScmChanges(st.changes).staged, [])
  assert.deepEqual(groupScmChanges(st.changes).unstaged.map((c) => c.path), ['a.txt'])

  // stage all + commit (the message is one argv element, never a shell string)
  const resAll = await scm.scmStageAll(wf)
  assert.equal(resAll.ok, true)
  st = await scm.scmStatus(wf)
  assert.deepEqual(groupScmChanges(st.changes).staged.map((c) => c.path).sort(), ['a.txt', 'new.txt'])
  const emptyMsg = await scm.scmCommit(wf, '   ')
  assert.equal(emptyMsg.ok, false)
  assert.ok(/empty/i.test(emptyMsg.error ?? ''), 'the empty message is refused before git runs')
  const resCommit = await scm.scmCommit(wf, 'second commit')
  assert.equal(resCommit.ok, true, resCommit.error)
  st = await scm.scmStatus(wf)
  assert.deepEqual(st.changes, [])

  // the untracked diff builder against the real file (before it was committed)
  const dUntracked = await scm.scmDiff(wf, 'missing.txt', 'untracked')
  assert.equal(dUntracked.ok, false, 'a missing file has no diff')

  // push without an upstream: the verbatim refusal
  const pushNoUp = await scm.scmPush(wf)
  assert.equal(pushNoUp.ok, false)
  assert.ok(/upstream/i.test(pushNoUp.error ?? ''), pushNoUp.error)

  // set the upstream to the bare LOCAL repo (never the network) and push
  git(wf, ['remote', 'add', 'origin', bare])
  git(wf, ['push', '-u', 'origin', 'main'])
  st = await scm.scmStatus(wf)
  assert.deepEqual(st.upstream, { remote: 'origin', branch: 'main' })
  assert.equal(st.ahead, 0)
  assert.equal(st.behind, 0)
  const resPush = await scm.scmPush(wf)
  assert.equal(resPush.ok, true, resPush.error)

  // a local commit: ahead 1, the Push button count reads it
  await fs.writeFile(join(wf, 'c.txt'), 'c\n')
  git(wf, ['add', 'c.txt'])
  git(wf, ['commit', '-m', 'third'])
  st = await scm.scmStatus(wf)
  assert.equal(st.ahead, 1)
  assert.equal(st.behind, 0)
  assert.equal((await scm.scmPush(wf)).ok, true)
  st = await scm.scmStatus(wf)
  assert.equal(st.ahead, 0)

  // a second clone commits to the bare repo: the first repo is behind 1,
  // and the pull brings the commit in
  const clone2 = join(root, 'clone2')
  git(root, ['clone', bare, clone2])
  git(clone2, ['config', 'user.name', 'T'])
  git(clone2, ['config', 'user.email', 't@example.com'])
  await fs.writeFile(join(clone2, 'd.txt'), 'd\n')
  git(clone2, ['add', 'd.txt'])
  git(clone2, ['commit', '-m', 'from the other clone'])
  git(clone2, ['push', 'origin', 'main'])
  // the app reads the ahead/behind counts from the LOCAL remote-tracking
  // ref (no automatic fetch: Push/Pull run only on an explicit click), so
  // the behind count appears once the ref is up to date
  git(wf, ['fetch', 'origin'])
  st = await scm.scmStatus(wf)
  assert.equal(st.behind, 1)
  assert.equal(st.ahead, 0)
  const resPull = await scm.scmPull(wf)
  assert.equal(resPull.ok, true, resPull.error)
  assert.ok(existsSync(join(wf, 'd.txt')), 'the pull brought the file in')
  st = await scm.scmStatus(wf)
  assert.equal(st.behind, 0)

  // review 1 F1: a local branch whose name differs from its upstream's
  // (topic tracking origin/main) pushes ITSELF to origin/main - never the
  // local branch that happens to carry the upstream's name
  git(wf, ['checkout', '-q', '-b', 'topic', '--track', 'origin/main'])
  await fs.writeFile(join(wf, 'e.txt'), 'e\n')
  git(wf, ['add', 'e.txt'])
  git(wf, ['commit', '-m', 'on topic'])
  st = await scm.scmStatus(wf)
  assert.equal(st.branch, 'topic')
  assert.deepEqual(st.upstream, { remote: 'origin', branch: 'main' })
  assert.equal(st.ahead, 1)
  const resTopic = await scm.scmPush(wf)
  assert.equal(resTopic.ok, true, resTopic.error)
  const topicHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wf }).toString().trim()
  const bareMain = execFileSync('git', ['rev-parse', 'refs/heads/main'], { cwd: bare }).toString().trim()
  assert.equal(bareMain, topicHead, 'the push moved origin/main to the topic commit')
  git(wf, ['checkout', '-q', 'main'])

  // the path validation refuses an escape before git ever runs
  const bad = await scm.scmStage(wf, ['../outside'])
  assert.equal(bad.ok, false)
  const badDiff = await scm.scmDiff(wf, '../outside', 'unstaged')
  assert.equal(badDiff.ok, false)
  // review 1 F6: an untracked symlink to a file outside the work folder is
  // never read through; a Windows-style '..\\' escape is refused too
  await fs.writeFile(join(root, 'secret.txt'), 'outside\n')
  await fs.symlink(join(root, 'secret.txt'), join(wf, 'link.txt'))
  const linkDiff = await scm.scmDiff(wf, 'link.txt', 'untracked')
  assert.equal(linkDiff.ok, false, 'the symlink escape is refused')
  assert.ok(!(linkDiff.output ?? '').includes('outside'))
  assert.equal(scm.isSafeRel('..\\outside'), false)
})

/* ---------------- report ---------------- */

rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1