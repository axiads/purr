/* ============================================================
    Row 45 part 4: the source-control panel of the right panel
    (VS Code-like, beside the Explorer): the branch + ahead/behind,
    the changed files in three groups with the row 43 colours,
    per-file and all stage/unstage, the commit message box and
    the confirmed Push/Pull. Module pattern of explorerEditor.ts:
    main.ts injects the hooks it owns; this module owns the
    section's DOM and state. Every git command runs in main
    (src/main/gitScm.ts, system binary, no shell); purr never
    stores credentials. Frozen visual language only: existing
    classes and CSS variables, the row 45 structural classes
    (.scm-*, .wf-*, .arow, .egen, .ewrap) reuse the frozen tokens.
    ============================================================ */
import { groupScmChanges, scmLetter, scmColorVar, scmPathParts } from '../../shared/scm'
import type { ScmChange, ScmStatus } from '../../shared/contracts/types'
import { openScmDiff, refreshExplorerTree } from './explorerEditor'
import { fileIcon, fileIconSvg } from './fileIcons'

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
  /** review 1 F3: writes the pending state now - main reads the session's
      work folder from the PERSISTED state, so a folder just picked (or a
      session just created by /clear) must be on disk before scm:status */
  flushPersist(): Promise<void>
}

let hooks: ScmHooks | null = null

let status: ScmStatus | null = null
/** the session id the status belongs to (a stale status never renders) */
let statusFor: string | null = null
let busy = false
/** the Push/Pull confirm in flight ('push' | 'pull' | null) */
let pendingConfirm: 'push' | 'pull' | null = null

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
  wireScmResize()
  $('#btnScmPush')?.addEventListener('click', () => { askConfirm('push') })
  $('#btnScmPull')?.addEventListener('click', () => { askConfirm('pull') })
  $('#btnScmCommit')?.addEventListener('click', () => { void doCommit() })
  $('#btnScmStageAll')?.addEventListener('click', () => { void doStageAll(true) })
  $('#btnScmUnstageAll')?.addEventListener('click', () => { void doStageAll(false) })
  $('#btnScmConfirmCancel')?.addEventListener('click', () => { closeConfirm() })
  $('#btnScmConfirmOk')?.addEventListener('click', () => { void runConfirmed() })
  $('#scmConfirmModal')?.addEventListener('click', (ev) => {
    if (ev.target === $('#scmConfirmModal')) closeConfirm()
  })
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

/** Shows the section when the session has a work folder that is a git
    repository and no right-panel view is open (the same rule as the
    Explorer, the two sections stack). */
export function scmSyncSection(): void {
  if (!hooks) return
  const sec = $('#scmSection')
  if (!sec) return
  const s = hooks.getSession()
  if (!s?.workFolder) {
    sec.style.display = 'none'
    status = null
    statusFor = null
    return
  }
  if (statusFor !== s.id) {
    status = null
    statusFor = s.id
  }
  const show = sectionWanted(status) && !hooks.isRightViewOpen()
  sec.style.display = show ? '' : 'none'
  void refresh()
}

export async function refresh(): Promise<void> {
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
  try {
    next = await api.scm.status({ sessionId: sid })
  } catch {
    next = null
  }
  if (hooks?.getSession()?.id !== sid) return
  status = next
  statusFor = sid
  const sec = $('#scmSection')
  if (sec) sec.style.display = sectionWanted(next) && !h.isRightViewOpen() ? '' : 'none'
  render()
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

/** owner 2026-12-17: the git panel's top edge resizes it (kept across runs) */
const SCM_H_KEY = 'purr.scmHeight'
function wireScmResize(): void {
  const handle = document.querySelector<HTMLElement>('#scmResize')
  const sec = document.querySelector<HTMLElement>('#scmSection')
  if (!handle || !sec) return
  const saved = Number(localStorage.getItem(SCM_H_KEY))
  if (Number.isFinite(saved) && saved >= 120) sec.style.setProperty('--scm-h', `${saved}px`)
  handle.addEventListener('pointerdown', (ev) => {
    ev.preventDefault()
    const startY = ev.clientY
    const startH = sec.getBoundingClientRect().height
    handle.classList.add('dragging')
    handle.setPointerCapture(ev.pointerId)
    const move = (e: PointerEvent): void => {
      const h = Math.max(120, Math.min(window.innerHeight * 0.85, startH + (startY - e.clientY)))
      sec.style.setProperty('--scm-h', `${Math.round(h)}px`)
    }
    const up = (e: PointerEvent): void => {
      handle.classList.remove('dragging')
      handle.releasePointerCapture(e.pointerId)
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', up)
      const h = parseInt(sec.style.getPropertyValue('--scm-h'), 10)
      if (Number.isFinite(h)) localStorage.setItem(SCM_H_KEY, String(h))
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', up)
  })
  // double-click: back to fitting its content
  handle.addEventListener('dblclick', () => {
    sec.style.removeProperty('--scm-h')
    localStorage.removeItem(SCM_H_KEY)
  })
}

function render(): void {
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
    return
  }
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
  renderChanges()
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
  lab.textContent = `${label} (${changes.length})`
  head.appendChild(lab)
  if (mode !== 'staged') {
    // the group's own stage-all button (unstaged and untracked both stage)
    const all = document.createElement('button')
    all.type = 'button'
    all.className = 'scm-act scm-gact'
    all.textContent = '+'
    all.title = mode === 'untracked' ? 'Stage all untracked files' : 'Stage all changes in this group'
    // review 1 F10: the group's own button stages THAT group (the run's
    // QUESTIONS.md pick); the header 'Stage all' stages everything
    const paths = changes.map((c) => c.path)
    all.addEventListener('click', (ev) => {
      ev.stopPropagation()
      void doStagePaths(paths)
    })
    head.appendChild(all)
  }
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
    row.append(letter, ico, name, act)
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

async function doStageAll(stage: boolean): Promise<void> {
  const h = hooks
  const s = h?.getSession()
  if (!h || !s || busy) return
  busy = true
  try {
    const res = stage
      ? await api.scm.stageAll({ sessionId: s.id })
      : await api.scm.unstageAll({ sessionId: s.id })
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

function askConfirm(kind: 'push' | 'pull'): void {
  const h = hooks
  if (!h || busy || !status?.available || !status.upstream) return
  pendingConfirm = kind
  const title = $('#scmConfirmTitle')
  const text = $('#scmConfirmText')
  const ok = $<HTMLButtonElement>('#btnScmConfirmOk')
  const up = status.upstream
  const ahead = status.ahead ?? 0
  const behind = status.behind ?? 0
  if (kind === 'push') {
    if (title) title.textContent = 'Push?'
    if (text) text.textContent = `Push ${ahead} commit${ahead === 1 ? '' : 's'} to ${up.remote}/${up.branch} (branch ${status.branch}).`
  } else {
    if (title) title.textContent = 'Pull?'
    if (text) text.textContent = `Pull ${up.remote}/${up.branch} into ${status.branch} (${behind} commit${behind === 1 ? '' : 's'} behind).`
  }
  if (ok) ok.textContent = kind === 'push' ? 'Push' : 'Pull'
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
    res = kind === 'push'
      ? await api.scm.push({ sessionId: s.id })
      : await api.scm.pull({ sessionId: s.id })
  } catch {
    res = { ok: false, error: kind === 'push' ? 'The push failed.' : 'The pull failed.' }
  }
  busy = false
  // the errors stay verbatim (git's own stderr/stdout, sliced short)
  h.toast(res.ok ? (kind === 'push' ? 'Pushed' : 'Pulled') : (res.error ?? (kind === 'push' ? 'The push failed.' : 'The pull failed.')), res.ok ? undefined : '!')
  await refresh()
  refreshExplorerTree()
}