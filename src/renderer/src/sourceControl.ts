/* ============================================================
    Row 45 part 4: the source-control panel of the right panel
    (VS Code-like, beside the Explorer): the branch + ahead/behind,
    the changed files in three groups with the row 43 colours,
    per-file and all stage/unstage, the commit message box and
    the confirmed Push/Pull. Owner 2026-12-18: its own right-panel tab
    (Source Control), shown only for a git repository. Module pattern of
    explorerEditor.ts:
    main.ts injects the hooks it owns; this module owns the
    section's DOM and state. Every git command runs in main
    (src/main/gitScm.ts, system binary, no shell); purr never
    stores credentials. Frozen visual language only: existing
    classes and CSS variables, the row 45 structural classes
    (.scm-*, .wf-*, .arow, .egen, .ewrap) reuse the frozen tokens.
    ============================================================ */
import { groupScmChanges, scmLetter, scmColorVar, scmPathParts, scmGraphRows } from '../../shared/scm'
import type { ScmChange, ScmLog, ScmStatus } from '../../shared/contracts/types'
import type { RightTab } from './domains/chat'
import { openScmDiff, refreshExplorerTree } from './explorerEditor'
import { fileIcon, fileIconSvg, folderIcon } from './fileIcons'

const api = window.purr

/** The slice of the Session this module reads. */
export interface ScmSession {
  id: string
  workFolder: string | null
}

export interface ScmHooks {
  getSession(): ScmSession | null
  toast(msg: string, icon?: string): void
  /** true while the canvas or the editor view owns the right panel */
  isRightViewOpen(): boolean
  /** owner 2026-12-18: source control is its own right-panel tab now; the
      tab bar lives in the chat domain, main.ts injects the two readers */
  getRightTab(): RightTab
  setRightTab(tab: RightTab): void
  /** review 1 F3: writes the pending state now - main reads the session's
      work folder from the PERSISTED state, so a folder just picked (or a
      session just created by /clear) must be on disk before scm:status */
  flushPersist(): Promise<void>
}

let hooks: ScmHooks | null = null

let status: ScmStatus | null = null
/** the session id the status belongs to (a stale status never renders) */
let statusFor: string | null = null
/** owner 2026-12-18: the VS Code-style graph (commits, refs, outgoing) */
let log: ScmLog | null = null
let busy = false
/** one refresh in flight: the poll below and a button click never stack; a
    refresh asked while one runs is not dropped, it runs once more after it */
let refreshInFlight: Promise<void> | null = null
let refreshAgain = false
/** what the panel last drew (session + status + log): the 3 s poll redraws
    only on a change, so scroll and hover survive an idle poll */
let renderedKey: string | null = null
/** the confirm in flight ('push' | 'pull' | 'commit' | null) */
let pendingConfirm: 'push' | 'pull' | 'commit' | null = null

const $ = <T extends HTMLElement = HTMLElement>(sel: string): T | null =>
  document.querySelector(sel) as T | null

function basename(rel: string): string {
  const i = rel.lastIndexOf('/')
  return i >= 0 ? rel.slice(i + 1) : rel
}

/* ---------------- init ---------------- */

export function initSourceControl(h: ScmHooks): void {
  hooks = h
  $('#btnScmRefresh')?.addEventListener('click', () => { void refresh() })
  $('#btnScmPush')?.addEventListener('click', () => { askConfirm('push') })
  $('#btnScmPull')?.addEventListener('click', () => { askConfirm('pull') })
  $('#btnScmCommit')?.addEventListener('click', () => { void doCommit() })
  wireScmCollapse('#btnScmChangesToggle', '#scmChangesBlock')
  wireScmCollapse('#btnScmGraphToggle', '#scmGraphBlock')
  wireScmGraphResize()
  // owner 2026-12-18: VS Code's Ctrl+Enter commits from the message box
  $('#scmMessage')?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); void doCommit() }
  })
  $('#btnScmConfirmCancel')?.addEventListener('click', () => { closeConfirm() })
  $('#btnScmConfirmOk')?.addEventListener('click', () => { void runConfirmed() })
  $('#scmConfirmModal')?.addEventListener('click', (ev) => {
    if (ev.target === $('#scmConfirmModal')) closeConfirm()
  })
  // owner 2026-12-18: the panel follows the work folder on its own while its
  // tab is open; the owner edited a file and the list stayed stale until a
  // manual refresh (the old triggers: session switch, agent run, tab switch)
  window.setInterval(() => {
    const h2 = hooks
    if (!h2 || refreshInFlight || busy) return
    if (h2.getRightTab() !== 'scm' || h2.isRightViewOpen()) return
    if (!h2.getSession()?.workFolder) return
    void refresh()
  }, 3000)
  // the changes list: a row click opens the diff tab, the + / - button
  // stages / unstages that one file
  $('#scmChanges')?.addEventListener('click', (ev) => {
    const row = (ev.target as HTMLElement).closest('.scm-row') as HTMLElement | null
    if (!row?.dataset.rel) return
    const act = (ev.target as HTMLElement).closest('.scm-act') as HTMLElement | null
    if (act) {
      void doStageRow(act.dataset.stage === '1', row.dataset.rel)
      return
    }
    void openDiffFor(row.dataset.rel, (row.dataset.mode ?? 'unstaged') as 'staged' | 'unstaged' | 'untracked')
  })
}

/* ---------------- visibility + status ---------------- */

/** Owner 2026-12-18: the tab button shows when the session has a work folder
    that is a git repository; the section itself shows only while the Source
    Control tab is on (it left the Explorer stack for its own tab). */
export function scmSyncSection(): void {
  if (!hooks) return
  const s = hooks.getSession()
  if (!s?.workFolder) {
    status = null
    statusFor = null
  } else if (statusFor !== s.id) {
    status = null
    statusFor = s.id
  }
  // a session with a work folder gets its status from the refresh below:
  // until then the tab stays where it is (no bounce to Explorer)
  applyScmVisibility(status, !!s?.workFolder && status === null)
  if (s?.workFolder) void refresh()
}

/** One place decides both the tab button and the section: the button shows
    only for a repository, the section only while the Source Control tab is
    on and no right-panel view owns it. Off a repository the tab falls back
    to Explorer, so the panel is never left on a hidden view. */
function applyScmVisibility(st: ScmStatus | null, pending = false): void {
  const h = hooks
  if (!h) return
  const wanted = sectionWanted(st)
  const btn = document.querySelector<HTMLElement>('#rightTabs [data-rtab="scm"]')
  if (btn) btn.style.display = wanted || (pending && h.getRightTab() === 'scm') ? '' : 'none'
  if (!wanted && !pending && h.getRightTab() === 'scm') h.setRightTab('explorer')
  const sec = $('#scmSection')
  if (sec) sec.style.display = wanted && h.getRightTab() === 'scm' && !h.isRightViewOpen() ? '' : 'none'
}

export function refresh(): Promise<void> {
  if (refreshInFlight) {
    refreshAgain = true
    return refreshInFlight
  }
  refreshInFlight = (async () => {
    try {
      do {
        refreshAgain = false
        await refreshNow()
      } while (refreshAgain)
    } finally {
      refreshInFlight = null
    }
  })()
  return refreshInFlight
}

async function refreshNow(): Promise<void> {
  const h = hooks
  if (!h) return
  const s = h.getSession()
  if (!s?.workFolder) return
  const sid = s.id
  // review 1 F3: the explorer's rule (refreshExplorer): flush first, or the
  // status is read for the previously persisted folder (or none) and the
  // panel stays hidden after the user picks a git folder
  try {
    await h.flushPersist()
  } catch {
    /* the status below still answers for what is on disk */
  }
  if (hooks?.getSession()?.id !== sid) return
  let next: ScmStatus | null
  let nextLog: ScmLog | null
  try {
    const res = await Promise.all([api.scm.status({ sessionId: sid }), api.scm.log({ sessionId: sid })])
    next = res[0]
    nextLog = res[1]
  } catch {
    // a failed call is not 'no repository': keep what the panel shows (a
    // session switch already cleared it), the next refresh tries again
    if (hooks?.getSession()?.id === sid) applyScmVisibility(status)
    return
  }
  if (hooks?.getSession()?.id !== sid) return
  status = next
  statusFor = sid
  log = nextLog
  applyScmVisibility(next)
  const key = JSON.stringify([sid, next, nextLog])
  if (key === renderedKey) return
  render()
  renderedKey = key
}

/** The section shows for a repository, and (row 79, O7) when git itself
    is missing, so the user learns why there is no source control. */
function sectionWanted(st: ScmStatus | null): boolean {
  return !!st && (st.available || st.gitMissing === true)
}

/** Row 79 (O7): the hint under 'git not found'; on macOS git comes with
    Apple's Command Line Tools (xcode-select --install). */
export function gitMissingHint(platform: string): string {
  return /Mac/i.test(platform)
    ? 'Install the Xcode Command Line Tools (xcode-select --install in Terminal), then refresh.'
    : 'Install Git (git-scm.com), then refresh.'
}

/* ---------------- rendering ---------------- */

/** owner 2026-12-17: Push / Pull carry an icon; only their label changes */
function setBtnLabel(btn: HTMLElement, text: string): void {
  const label = btn.querySelector<HTMLElement>('.scm-btn-label')
  if (label) label.textContent = text
  else btn.textContent = text
}

function render(): void {
  // a direct render (busy state, a confirm) may differ from what the poll
  // drew: the next refresh draws again
  renderedKey = null
  const branch = $('#scmBranch')
  const ab = $('#scmAheadBehind')
  const push = $<HTMLButtonElement>('#btnScmPush')
  const pull = $<HTMLButtonElement>('#btnScmPull')
  if (!branch || !ab || !push || !pull) return
  // row 79 (O7): no commit box when git is missing (nothing could commit)
  const missing = status?.gitMissing === true
  const msg = $('#scmMessage')
  const commitRow = $('#scmCommitRow')
  if (msg) msg.style.display = missing ? 'none' : ''
  if (commitRow) commitRow.style.display = missing ? 'none' : 'flex'
  if (!status?.available) {
    branch.textContent = missing ? 'git not found' : '-'
    branch.title = ''
    ab.textContent = missing ? gitMissingHint(navigator.platform) : ''
    setBtnLabel(push, 'Push')
    setBtnLabel(pull, 'Pull')
    push.disabled = true
    pull.disabled = true
    const changes = $('#scmChanges')
    if (changes) changes.textContent = ''
    // nothing can be committed without a repository either
    const msgMissing = $<HTMLTextAreaElement>('#scmMessage')
    const commitMissing = $<HTMLButtonElement>('#btnScmCommit')
    if (msgMissing) msgMissing.disabled = true
    if (commitMissing) commitMissing.disabled = true
    renderGraph()
    return
  }
  // owner 2026-12-18: the VS Code-like repo row: folder name, branch and the
  // ahead/behind counts, the graph's commit count
  const wf = hooks?.getSession()?.workFolder ?? ''
  const repoName = $('#scmRepoName')
  if (repoName) repoName.textContent = wf === '' ? '' : (wf.split(/[\\/]/).filter((s) => s !== '').pop() ?? wf)
  const repoIco = $('#scmRepoIco')
  if (repoIco && !repoIco.firstChild) repoIco.innerHTML = fileIconSvg(folderIcon(false), 14)
  const counts = $('#scmCounts')
  if (counts) {
    counts.textContent = status.upstream ? `↓${status.behind ?? 0} ↑${status.ahead ?? 0}` : ''
    counts.title = status.upstream ? `${status.upstream.remote}/${status.upstream.branch}` : ''
  }
  const graphCount = $('#scmGraphCount')
  if (graphCount) graphCount.textContent = log && log.commits.length > 0 ? String(log.commits.length) : ''
  branch.textContent = status.branch
  branch.title = status.detached ? `${status.branch} (detached HEAD)` : status.branch
  const ahead = status.ahead ?? 0
  const behind = status.behind ?? 0
  ab.textContent = status.upstream
    ? `${status.upstream.remote}/${status.upstream.branch}${ahead || behind ? ` - ahead ${ahead}, behind ${behind}` : ' - up to date'}`
    : 'No upstream branch configured'
  setBtnLabel(push, ahead > 0 ? `Push (${ahead})` : 'Push')
  setBtnLabel(pull, behind > 0 ? `Pull (${behind})` : 'Pull')
  push.disabled = !status.upstream || busy
  pull.disabled = !status.upstream || busy
  // owner 2026-12-18: the commit affordances follow the tree: a clean tree
  // leaves them inert (the owner saw the button 'active' on 'No changes'),
  // any change at all (staged or not) leaves them live; clicking with nothing
  // staged offers to stage everything and commit, like VS Code
  const anyChange = status.changes.length > 0
  const msgBox = $<HTMLTextAreaElement>('#scmMessage')
  const commitBtn = $<HTMLButtonElement>('#btnScmCommit')
  if (msgBox) msgBox.disabled = !anyChange
  if (commitBtn) commitBtn.disabled = !anyChange || busy
  renderChanges()
  renderGraph()
}

/** owner 2026-12-18: the VS Code-style graph: one rail row per commit (node,
    subject, ref pills, author), with the 'Outgoing Changes' head row before
    the first commit the upstream does not have (scmGraphRows). */
function renderGraph(): void {
  const box = $('#scmGraph')
  if (!box) return
  box.textContent = ''
  if (!status?.available) {
    if (status?.gitMissing === true) {
      const hint = document.createElement('div')
      hint.className = 'empty-hint'
      hint.textContent = gitMissingHint(navigator.platform)
      box.appendChild(hint)
    }
    return
  }
  const rows = scmGraphRows(log?.commits ?? [], { ahead: status.ahead, upstream: !!status.upstream, branch: status.branch })
  if (rows.length === 0) {
    const hint = document.createElement('div')
    hint.className = 'empty-hint'
    hint.textContent = 'No commits yet.'
    box.appendChild(hint)
    return
  }
  for (const row of rows) {
    if (row.kind === 'head') {
      const head = document.createElement('div')
      head.className = 'scm-g-head'
      const lab = document.createElement('span')
      lab.textContent = row.label
      head.appendChild(lab)
      const pill = document.createElement('span')
      pill.className = 'scm-ref'
      pill.textContent = row.branch
      head.appendChild(pill)
      box.appendChild(head)
      continue
    }
    const c = row.commit
    const el = document.createElement('div')
    el.className = 'scm-g-row'
    el.title = `${c.subject} (${c.short})`
    const rail = document.createElement('span')
    rail.className = 'scm-g-rail'
    const node = document.createElement('span')
    node.className = 'scm-g-node'
    rail.appendChild(node)
    const body = document.createElement('span')
    body.className = 'scm-g-body'
    const subj = document.createElement('span')
    subj.className = 'scm-g-subj'
    subj.textContent = c.subject
    body.appendChild(subj)
    for (const ref of c.refs) {
      const pill = document.createElement('span')
      pill.className = ref.includes('/') ? 'scm-ref remote' : 'scm-ref'
      pill.textContent = ref
      body.appendChild(pill)
    }
    const author = document.createElement('span')
    author.className = 'scm-g-author'
    author.textContent = c.author
    body.appendChild(author)
    el.append(rail, body)
    box.appendChild(el)
  }
}

/** owner 2026-12-18: the graph block's top edge resizes it (kept across
    runs), like VS Code's graph view; double-click back to the default. */
const SCM_GRAPH_H_KEY = 'purr.scmGraphHeight'
function wireScmGraphResize(): void {
  const handle = document.querySelector<HTMLElement>('#scmGraphResize')
  const body = document.querySelector<HTMLElement>('#scmGraphBody')
  if (!handle || !body) return
  const saved = Number(localStorage.getItem(SCM_GRAPH_H_KEY))
  if (Number.isFinite(saved) && saved >= 80) {
    body.style.height = `${saved}px`
    body.style.maxHeight = 'none'
  }
  handle.addEventListener('pointerdown', (ev) => {
    ev.preventDefault()
    const startY = ev.clientY
    const startH = body.getBoundingClientRect().height
    handle.classList.add('dragging')
    handle.setPointerCapture(ev.pointerId)
    const move = (e: PointerEvent): void => {
      const h = Math.max(80, Math.min(window.innerHeight * 0.8, startH + (startY - e.clientY)))
      body.style.height = `${Math.round(h)}px`
      body.style.maxHeight = 'none'
    }
    const up = (e: PointerEvent): void => {
      handle.classList.remove('dragging')
      handle.releasePointerCapture(e.pointerId)
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', up)
      const h = parseInt(body.style.height, 10)
      if (Number.isFinite(h)) localStorage.setItem(SCM_GRAPH_H_KEY, String(h))
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', up)
  })
  handle.addEventListener('dblclick', () => {
    body.style.removeProperty('height')
    body.style.removeProperty('max-height')
    localStorage.removeItem(SCM_GRAPH_H_KEY)
  })
}

/** owner 2026-12-18: the panel's two blocks collapse like VS Code's sections */
function wireScmCollapse(btnSel: string, blockSel: string): void {
  const btn = $(btnSel)
  const block = $(blockSel)
  if (!btn || !block) return
  btn.addEventListener('click', () => {
    const collapsed = block.classList.toggle('collapsed')
    btn.title = collapsed ? 'Expand' : 'Collapse'
    btn.setAttribute('aria-label', `${collapsed ? 'Expand' : 'Collapse'} the ${blockSel === '#scmChangesBlock' ? 'changes' : 'graph'} block`)
  })
}

function renderChanges(): void {
  const box = $('#scmChanges')
  if (!box) return
  box.textContent = ''
  if (!status?.available) return
  const groups = groupScmChanges(status.changes)
  const total = groups.staged.length + groups.unstaged.length + groups.untracked.length
  if (total === 0) {
    const hint = document.createElement('div')
    hint.className = 'empty-hint'
    hint.textContent = 'No changes'
    box.appendChild(hint)
    return
  }
  appendGroup(box, 'Staged Changes', groups.staged, 'staged', false)
  appendGroup(box, 'Changes', groups.unstaged, 'unstaged', true)
  appendGroup(box, 'Untracked Changes', groups.untracked, 'untracked', true)
}

function appendGroup(box: HTMLElement, label: string, changes: ScmChange[], mode: 'staged' | 'unstaged' | 'untracked', stageable: boolean): void {
  if (changes.length === 0) return
  const head = document.createElement('div')
  head.className = 'scm-group'
  const lab = document.createElement('span')
  lab.textContent = label
  head.appendChild(lab)
  // owner 2026-12-18: the VS Code-like count badge on the group head
  const count = document.createElement('span')
  count.className = 'scm-count'
  count.textContent = String(changes.length)
  head.appendChild(count)
  // the group's own all-button (VS Code): the unstaged and untracked groups
  // stage their files ('+'), the staged group unstages theirs ('−')
  const all = document.createElement('button')
  all.type = 'button'
  all.className = 'scm-act scm-gact'
  all.textContent = mode === 'staged' ? '\u2212' : '+'
  all.title = mode === 'staged' ? 'Unstage all changes in this group' : mode === 'untracked' ? 'Stage all untracked files' : 'Stage all changes in this group'
  const paths = changes.map((c) => c.path)
  all.addEventListener('click', (ev) => {
    ev.stopPropagation()
    if (mode === 'staged') void doUnstagePaths(paths)
    else void doStagePaths(paths)
  })
  head.appendChild(all)
  box.appendChild(head)
  for (const c of changes) {
    const row = document.createElement('div')
    row.className = 'scm-row'
    row.dataset.rel = c.path
    row.dataset.mode = mode
    row.title = c.path
    const letter = document.createElement('span')
    letter.className = 'scm-letter'
    const l = scmLetter(c, mode)
    letter.textContent = l
    letter.style.color = `var(${scmColorVar(l)})`
    const name = document.createElement('span')
    name.className = 'scm-name'
    // row 47 part 3 (c): the file name, then its folder muted (VS Code
    // style); the full path stays the row's title
    const parts = scmPathParts(c.path)
    const base = document.createElement('span')
    base.setAttribute('data-role', 'scm-base')
    base.textContent = parts.name
    name.appendChild(base)
    if (parts.dir !== '') {
      const dir = document.createElement('span')
      dir.setAttribute('data-role', 'scm-dir')
      dir.style.cssText = 'color:var(--text-3);font-size:11px;margin-left:6px;'
      dir.textContent = parts.dir
      name.appendChild(dir)
    }
    const act = document.createElement('button')
    act.type = 'button'
    act.className = 'scm-act'
    if (stageable) {
      act.textContent = '+'
      act.title = 'Stage changes'
      act.dataset.stage = '1'
    } else {
      act.textContent = '\u2212'
      act.title = 'Unstage'
      act.dataset.stage = '0'
    }
    // row 56 part 10: the Explorer's file glyph on every SCM row (14px,
    // the tabs' size), before the name
    const ico = document.createElement('span')
    ico.className = 'etab-ico'
    ico.innerHTML = fileIconSvg(fileIcon(parts.name), 14)
    // owner 2026-12-18: VS Code puts the status letter at the right end
    row.append(ico, name, act, letter)
    box.appendChild(row)
  }
}

/* ---------------- actions ---------------- */

async function openDiffFor(rel: string, mode: 'staged' | 'unstaged' | 'untracked'): Promise<void> {
  const key = `git-diff:${rel}:${mode}`
  await openScmDiff(key, basename(rel), rel, mode)
}

async function doStageRow(stage: boolean, rel: string): Promise<void> {
  const h = hooks
  const s = h?.getSession()
  if (!h || !s || busy) return
  busy = true
  try {
    const res = stage
      ? await api.scm.stage({ sessionId: s.id, paths: [rel] })
      : await api.scm.unstage({ sessionId: s.id, paths: [rel] })
    if (!res.ok) h.toast(res.error ?? 'The git command failed.', '!')
  } catch {
    h.toast('The git command failed.', '!')
  }
  busy = false
  await refresh()
  refreshExplorerTree() // the explorer colours follow the index
}

async function doStagePaths(paths: string[]): Promise<void> {
  const h = hooks
  const s = h?.getSession()
  if (!h || !s || busy || paths.length === 0) return
  busy = true
  try {
    const res = await api.scm.stage({ sessionId: s.id, paths })
    if (!res.ok) h.toast(res.error ?? 'The git command failed.', '!')
  } catch {
    h.toast('The git command failed.', '!')
  }
  busy = false
  await refresh()
  refreshExplorerTree()
}

/** owner 2026-12-18: the staged group's '−' button unstages that group's
    files (the old header-level 'Unstage all' reset the whole index). */
async function doUnstagePaths(paths: string[]): Promise<void> {
  const h = hooks
  const s = h?.getSession()
  if (!h || !s || busy || paths.length === 0) return
  busy = true
  try {
    const res = await api.scm.unstage({ sessionId: s.id, paths })
    if (!res.ok) h.toast(res.error ?? 'The git command failed.', '!')
  } catch {
    h.toast('The git command failed.', '!')
  }
  busy = false
  await refresh()
  refreshExplorerTree()
}

async function doCommit(): Promise<void> {
  const h = hooks
  const s = h?.getSession()
  const msg = $<HTMLTextAreaElement>('#scmMessage')
  if (!h || !s || busy) return
  const message = msg?.value ?? ''
  if (message.trim() === '') {
    h.toast('The commit message is empty.', '!')
    return
  }
  // owner 2026-12-18: nothing staged but changes on the tree: VS Code offers
  // to stage everything and commit; purr asks the same through the confirm
  if (groupScmChanges(status?.changes ?? []).staged.length === 0) {
    if (status && status.changes.length > 0) {
      askConfirm('commit')
      return
    }
    h.toast('The tree is clean; nothing to commit.', '!')
    return
  }
  busy = true
  render()
  let res
  try {
    res = await api.scm.commit({ sessionId: s.id, message })
  } catch {
    res = { ok: false, error: 'The commit failed.' }
  }
  busy = false
  if (!res.ok) {
    // the error is git's own, verbatim (sliced short by gitScm.ts)
    h.toast(res.error ?? 'The commit failed.', '!')
  } else {
    if (msg) msg.value = ''
    h.toast('Committed')
  }
  await refresh()
  refreshExplorerTree()
}

/* ---------------- the Push/Pull confirm (the row's explicit-click rule) -- */

function askConfirm(kind: 'push' | 'pull' | 'commit'): void {
  const h = hooks
  if (!h || busy || !status?.available) return
  const up = status.upstream
  if (kind !== 'commit' && !up) return
  pendingConfirm = kind
  const title = $('#scmConfirmTitle')
  const text = $('#scmConfirmText')
  const ok = $<HTMLButtonElement>('#btnScmConfirmOk')
  const ahead = status.ahead ?? 0
  const behind = status.behind ?? 0
  if (kind === 'push' && up) {
    if (title) title.textContent = 'Push?'
    if (text) text.textContent = `Push ${ahead} commit${ahead === 1 ? '' : 's'} to ${up.remote}/${up.branch} (branch ${status.branch}).`
  } else if (kind === 'pull' && up) {
    if (title) title.textContent = 'Pull?'
    if (text) text.textContent = `Pull ${up.remote}/${up.branch} into ${status.branch} (${behind} commit${behind === 1 ? '' : 's'} behind).`
  } else {
    const n = status.changes.length
    if (title) title.textContent = 'Commit?'
    if (text) text.textContent = `There are no staged changes. Stage all ${n} change${n === 1 ? '' : 's'} and commit?`
  }
  if (ok) ok.textContent = kind === 'push' ? 'Push' : kind === 'pull' ? 'Pull' : 'Commit'
  $('#scmConfirmModal')?.classList.add('open')
}

function closeConfirm(): void {
  pendingConfirm = null
  $('#scmConfirmModal')?.classList.remove('open')
}

async function runConfirmed(): Promise<void> {
  const h = hooks
  const s = h?.getSession()
  const kind = pendingConfirm
  if (!h || !s || !kind || busy) return
  closeConfirm()
  busy = true
  render()
  let res
  try {
    if (kind === 'commit') {
      // stage everything first: the confirm promised 'stage all and commit'
      const staged = await api.scm.stageAll({ sessionId: s.id })
      if (!staged.ok) {
        busy = false
        h.toast(staged.error ?? 'The git command failed.', '!')
        await refresh()
        return
      }
      res = await api.scm.commit({ sessionId: s.id, message: $<HTMLTextAreaElement>('#scmMessage')?.value ?? '' })
    } else {
      res = kind === 'push'
        ? await api.scm.push({ sessionId: s.id })
        : await api.scm.pull({ sessionId: s.id })
    }
  } catch {
    res = { ok: false, error: kind === 'push' ? 'The push failed.' : kind === 'pull' ? 'The pull failed.' : 'The commit failed.' }
  }
  busy = false
  if (kind === 'commit') {
    if (res.ok) {
      const msgEl = $<HTMLTextAreaElement>('#scmMessage')
      if (msgEl) msgEl.value = ''
      h.toast('Committed')
    } else {
      h.toast(res.error ?? 'The commit failed.', '!')
    }
  } else {
    // the errors stay verbatim (git's own stderr/stdout, sliced short)
    h.toast(res.ok ? (kind === 'push' ? 'Pushed' : 'Pulled') : (res.error ?? (kind === 'push' ? 'The push failed.' : 'The pull failed.')), res.ok ? undefined : '!')
  }
  await refresh()
  refreshExplorerTree()
}