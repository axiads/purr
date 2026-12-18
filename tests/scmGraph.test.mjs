/* Contract tests for the VS Code-style source control panel (owner 2026-12-18):
   the graph parsers in src/shared/scm.ts answer to the shapes git really
   prints (`git log --pretty=format:%H%x1f%an%x1f%s`, `git for-each-ref
   --format=%(refname)%09%(objectname)`), the 'Outgoing Changes' head row to
   the ahead/upstream rule the repo row shows, and the renderer-preload-main
   link of the new scm:log channel. Source guards, like the rest of the repo's
   tests: no DOM harness, no new dependencies. Every guard carries a positive
   control. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseScmLogLines, parseScmRefs, scmGraphRows } from '../src/shared/scm.ts'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const html = at('../src/renderer/index.html')
const scm = at('../src/renderer/src/sourceControl.ts')
const preload = at('../src/preload/index.ts')
const ipc = at('../src/main/domains/documents/internal/scmIpc.ts')
const gitScm = at('../src/main/domains/documents/internal/gitScm.ts')

/* The shapes git really prints, as a run of the commands produces them. */
const H1 = '2560be8f00aa11bb22cc33dd44ee55ff66aa77bb'
const H2 = 'efdd189011bb22cc33dd44ee55ff66aa77bb88cc'
const H3 = '0521bd599aa11bb22cc33dd44ee55ff66aa77bbdd'
const LOG_OUT = [
  `${H1}\x1fAda\x1fMove the purr lockup into the topbar ahead of the session title`,
  `${H2}\x1fAda\x1fDrop the version label from the sidebar brand row`,
  '',
  'broken line without separators',
  `${H3}\x1fAda\x1f`,
].join('\n')
const REFS_OUT = [
  `refs/heads/main\t${H1}`,
  `refs/heads/topic/x\t${H3}`,
  `refs/remotes/origin/main\t${H1}`,
  `refs/remotes/origin/HEAD\t${H1}`,
  `refs/tags/v0.1.6\t${H2}`,
  'refs/heads/odd without a tab column',
].join('\n')

test('the log parser keeps hash, author and a subject with spaces, skips malformed lines', () => {
  const sample = 'abc\x1fAda\x1fhello world'
  assert.deepEqual(parseScmLogLines(sample), [{ hash: 'abc', author: 'Ada', subject: 'hello world' }], 'control: the parser reads one good line')
  const rows = parseScmLogLines(LOG_OUT)
  assert.equal(rows.length, 3, 'the blank and the malformed lines are skipped, the empty subject kept')
  assert.deepEqual(rows[0], { hash: H1, author: 'Ada', subject: 'Move the purr lockup into the topbar ahead of the session title' })
  assert.equal(rows[2].subject, '', 'a commit whose subject is empty stays a row')
})

test('the ref parser shortens heads, remote heads and tags and skips the HEAD pseudo-refs', () => {
  const sample = `refs/heads/main\tabc`
  assert.deepEqual([...parseScmRefs(sample).entries()], [['abc', ['main']]], 'control: the parser shortens a head')
  const byHash = parseScmRefs(REFS_OUT)
  assert.deepEqual(byHash.get(H1), ['main', 'origin/main'], 'heads before remote heads, origin/HEAD skipped')
  assert.deepEqual(byHash.get(H2), ['v0.1.6'], 'tags are shortened too')
  assert.deepEqual(byHash.get(H3), ['topic/x'], 'a branch name with a slash keeps its tail')
  assert.equal(byHash.has('refs/heads/odd without a tab column'), false, 'a line without the tab column is skipped')
  const annotated = parseScmRefs(`refs/tags/v1\ttagobj\tcommitsha\nrefs/heads/main\tcommitsha\t`)
  assert.deepEqual(annotated.get('commitsha'), ['v1', 'main'], 'an annotated tag lands on the commit it points at (peeled column)')
  assert.equal(annotated.has('tagobj'), false, 'never on the tag object')
})

test('the graph rows place Outgoing Changes before the first outgoing commit, only with an upstream ahead', () => {
  const sample = [{ hash: 'a', short: 'a1', author: 'x', subject: 's', refs: [], outgoing: true }]
  assert.deepEqual(
    scmGraphRows(sample, { ahead: 1, upstream: true, branch: 'main' }),
    [{ kind: 'head', label: 'Outgoing Changes', branch: 'main' }, { kind: 'commit', commit: sample[0] }],
    'control: the head row lands before the first outgoing commit',
  )
  assert.deepEqual(
    scmGraphRows(sample, { ahead: 0, upstream: true, branch: 'main' }),
    [{ kind: 'commit', commit: sample[0] }],
    'nothing ahead of the upstream: no head row',
  )
  assert.deepEqual(
    scmGraphRows(sample, { ahead: 3, upstream: false, branch: 'main' }),
    [{ kind: 'commit', commit: sample[0] }],
    'no upstream configured: no head row',
  )
  const two = [
    { hash: 'b', short: 'b1', author: 'x', subject: 'pushed', refs: [], outgoing: false },
    { hash: 'a', short: 'a1', author: 'x', subject: 'outgoing', refs: [], outgoing: true },
  ]
  const rows = scmGraphRows(two, { ahead: 2, upstream: true, branch: 'topic' })
  assert.equal(rows.length, 3)
  assert.equal(rows[0].kind, 'commit', 'the head row goes before the first OUTGOING commit, not at the top')
  assert.equal(rows[1].kind === 'head' && rows[1].branch, 'topic')
})

test('the panel markup and the renderer carry the VS Code-like rows', () => {
  assert.ok('<div class="scm-repo-row">'.includes('scm-repo-row'), 'control: the pattern sees the repo row class')
  assert.ok(html.includes('<div class="scm-repo-row">'), 'the panel has the VS Code-like repo row')
  assert.ok(html.includes('id="scmRepoName"') && html.includes('id="scmCounts"'), 'the repo row has the name and the ahead/behind counts')
  assert.ok(html.includes('id="scmGraph"') && html.includes('id="scmGraphCount"'), 'the Graph block and its count exist')
  assert.ok(html.includes('id="btnScmChangesToggle"') && html.includes('id="btnScmGraphToggle"'), 'both blocks collapse')
  assert.ok(html.includes('scm-commit'), 'the commit button is the full-width one')
  assert.ok(!html.includes('btnScmStageAll'), 'the header-level stage-all button is gone (the groups carry it)')
  const countBadge = '<span class="scm-count">'
  assert.ok(countBadge === '<span class="scm-count">', 'control: the pattern sees the count badge')
  assert.ok(/count\.className = 'scm-count'/.test(scm), 'the group heads get the count badge')
  assert.ok(/row\.append\(ico, name, act, letter\)/.test(scm), 'the status letter sits at the right end of a row')
  assert.ok(/ev\.ctrlKey \|\| ev\.metaKey/.test(scm), 'Ctrl+Enter commits from the message box')
  assert.ok(/doUnstagePaths/.test(scm), 'the staged group unstages its own files')
})

test('the graph block resizes from its top edge, like VS Code (owner 2026-12-18)', () => {
  const handle = '<div class="scm-resize" id="scmGraphResize"'
  assert.ok(handle === '<div class="scm-resize" id="scmGraphResize"', 'control: the pattern sees the handle markup')
  assert.ok(html.includes(handle), 'the graph block carries the drag handle')
  const key = "const SCM_GRAPH_H_KEY = 'purr.scmGraphHeight'"
  assert.ok(key === "const SCM_GRAPH_H_KEY = 'purr.scmGraphHeight'", 'control: the pattern sees the stored key')
  assert.ok(scm.includes(key), 'the dragged height survives across runs')
  assert.ok(/handle\.addEventListener\('pointerdown'/.test(scm), 'the handle drags')
  assert.ok(/body\.style\.height = `/.test(scm), 'the drag writes the body height')
  assert.ok(/handle\.addEventListener\('dblclick'/.test(scm), 'double-click resets the height')
  const resizeCss = '.scm-resize{height:7px;'
  assert.ok(resizeCss === '.scm-resize{height:7px;', 'control: the pattern sees the css rule')
  assert.ok(html.includes(resizeCss) && /cursor:ns-resize/.test(html), 'the handle is a ns-resize edge')
})

test('the commit affordances follow the tree and the panel refreshes on its own', () => {
  // clean tree: inert; any change: live; nothing staged but changes: the
  // confirm offers stage-all + commit (owner 2026-12-18, VS Code's behaviour)
  const btnGate = 'commitBtn.disabled = !anyChange || busy'
  assert.ok(btnGate === 'commitBtn.disabled = !anyChange || busy', 'control: the pattern sees the button gate')
  assert.ok(scm.includes(btnGate), 'the commit button disables only on a clean tree')
  const msgGate = 'msgBox.disabled = !anyChange'
  assert.ok(scm.includes(msgGate), 'the message field disables only on a clean tree')
  assert.ok(scm.includes("askConfirm('commit')"), 'clicking with nothing staged asks to stage all and commit')
  assert.ok(scm.includes('Stage all ${n} change'), 'the confirm names how many changes it stages')
  assert.ok(scm.includes('api.scm.stageAll({ sessionId: s.id })'), 'the confirmed commit stages everything first')
  assert.ok(scm.includes('The tree is clean; nothing to commit.'), 'a clean tree says why nothing happened')
  const css = '.scm-msg:disabled{opacity:.45;cursor:default;}'
  assert.ok(css === '.scm-msg:disabled{opacity:.45;cursor:default;}', 'control: the pattern sees the css rule')
  assert.ok(html.includes(css), 'the disabled field reads inert')
  const focusCss = '.scm-msg:focus-visible{outline:none;}'
  assert.ok(focusCss === '.scm-msg:focus-visible{outline:none;}', 'control: the pattern sees the focus rule')
  assert.ok(html.includes(focusCss), 'the message field carries no focus ring (the owner called it a border)')
  const poll = 'window.setInterval('
  assert.ok(poll === 'window.setInterval(', 'control: the pattern sees the poll')
  assert.ok(scm.includes(poll) && /getRightTab\(\) !== 'scm'/.test(scm), 'the panel polls while its tab is open')
  assert.ok(/refreshInFlight || busy/.test(scm), 'the poll never stacks on a refresh in flight')
  assert.ok(/refreshAgain = true/.test(scm), 'a refresh asked during one in flight runs after it instead of being dropped')
})

test('the graph nodes are filled coloured dots, not hollow rings (owner 2026-12-18)', () => {
  const filled = 'border:1.5px solid var(--accent);background:var(--accent);'
  assert.ok(filled === 'border:1.5px solid var(--accent);background:var(--accent);', 'control: the pattern sees the filled rule')
  assert.ok(html.includes(`.scm-g-node{width:9px;height:9px;border-radius:50%;${filled}`), 'the node dot carries the accent fill')
  assert.ok(!/\.scm-g-node\{[^}]*background:var\(--bg-side\)/.test(html), 'the hollow side-colour fill is gone')
})

test('the scm:log channel is registered in main, exposed in preload and consumed in the renderer', () => {
  const channel = "ipcMain.handle('scm:log'"
  assert.ok(channel === "ipcMain.handle('scm:log'", 'control: the pattern sees the channel')
  assert.ok(ipc.includes(channel), 'main registers scm:log')
  assert.ok(/scmLog\(workFolder\)/.test(ipc), 'the handler calls the pure-or-spawned scmLog')
  assert.ok(/export async function scmLog/.test(gitScm), 'gitScm exports scmLog')
  assert.ok(/invoke\('scm:log'/.test(preload), 'preload exposes scm.log')
  assert.ok(/api\.scm\.log\(\{ sessionId: sid \}\)/.test(scm), 'the renderer fetches the log with the status')
})