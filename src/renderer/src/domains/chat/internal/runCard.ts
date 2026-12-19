/* chat: the run card (steps, timers, answer, KPIs, tables, artifacts, files
   changed, confirm) */
import type { RunMsg } from './types'
import { esc, api, schedulePersist, basename, dirname, toast, LOGO_SVG } from '../../../shell'

import { renderStreamingInto, renderRichInto } from '../../../richRender'
import { renderCodeTokens } from '../../../highlight'
import { setConfirmAnswer } from '../../../agentView'
import { fileIconSvg, fileIcon } from '../../../fileIcons'
import { openEditorFile, openRunDiff, cur } from '../../workspace'
import { openRunFileInCanvas } from '../../canvas'
import { undoRunChanges, regenerateRun, deleteRun } from './runActions'
import { restartManaged } from '../../providers'
import { ACTIVITY_ICONS, retryRun, markRunInactive } from './runActivity'
import { currentStepText, openStepCall, stepKind } from './runSteps'
import { computeStages, fmtStageTime } from './runStages'
import { renderMessages } from './messages'
import { formatTokSpeed } from '../../../../../shared/speedText'
import { revealedAnswer } from './reveal'
import { exportRunCsv, exportRunPdf, saveRunToFolder } from './exports'

/** Row 56 part 2: the cards on screen follow the connection - the memory
    figure is added once a local engine is known (a card rendered before the
    first probe) and removed for a remote one. Called on every footer render
    (engine:rendered); speed and tokens stay per run. */
export function syncRunMetaVram(): void {
  // owner 2026-12-17: the card shows only ctx and tok/s; the memory figure
  // lives in the telemetry panel
}

export function renderRun(m: RunMsg): HTMLElement {
  const card = document.createElement('div')
  card.className = 'run-card'
  card.dataset.msgId = m.id
  // the run's state on the card itself (running / done / error / stopped):
  // the live line appears only once the run reports what it does
  card.dataset.status = m.status ?? 'running'
  // owner 2026-12-17: one compact header - the purr mark and the run's live
  // status (while it works: a bobbing cat, a rotating mood line; once it
  // ends: only the status word); a 2 px accent line. The summary chip's
  // total comes from one timeline (runStages.ts), so it always agrees.
  // owner 2026-12-19: the tok/s figure moved to the footer row under the
  // answer; the header carries no speed of its own.
  const promptTokens = m.wait?.promptTokens
  if (typeof promptTokens === 'number' && promptTokens > (m.ctxTokens ?? 0)) m.ctxTokens = promptTokens
  const now = Date.now()
  const sv = computeStages(m, now)
  const top = document.createElement('div')
  top.className = 'run-top run-head'
  // the header's middle: while the run works the playful status (the mood
  // rotates in place, the open call sits in muted grey; the mark's logo bobs
  // in CSS while the card runs); once it ends, only the status word
  // (owner 2026-12-17: no seconds on the card)
  const running = m.status === 'running'
  let mid: string
  if (running) {
    // owner 2026-12-18: the open call lives on the live line under the bar,
    // not in the header; the header keeps the rotating mood
    mid = `<span class="run-status" data-msg-id="${esc(m.id)}"><span class="run-mood">${esc(MOODS[0])}</span></span>`
  } else {
    // RunMsg.status is running | done | stopped; an ended-with-error run
    // keeps 'done' and carries endedWithError, so the word comes from both
    const word = m.status === 'stopped' ? 'stopped' : m.endedWithError === true ? 'error' : ''
    mid = word ? `<span class="run-end run-end-word">${esc(word)}</span>` : ''
  }
  top.innerHTML = `
    <span class="agent-mark run-mark">${LOGO_SVG}</span>
    ${mid}`
  // row 80: Stop lives in ONE place, the composer's Stop button (Esc)
  card.appendChild(top)

  const bar = document.createElement('div')
  bar.className = 'run-bar thin'
  const fill = document.createElement('div')
  // owner 2026-12-17: no stage-based width; while the run works the bar
  // breathes with the existing pulse (or the engine's own progress when it
  // reports one), once it ends the bar is full
  if (m.status !== 'running') fill.style.width = '100%'
  else {
    const w = m.wait ?? null
    if (w && (w.phase === 'reading' || w.phase === 'retry') && typeof w.progress === 'number') fill.style.width = Math.round(w.progress * 100) + '%'
    else fill.classList.add('indet')
  }
  bar.appendChild(fill)
  card.appendChild(bar)
  // owner 2026-12-18: under the bar, the live sentence of what the run did
  // so far (reads, searches, edits, commands); the 1 s ticker rewrites it
  // in place while the run works
  if (running) {
    const steps = document.createElement('div')
    steps.className = 'run-steps'
    steps.dataset.role = 'steps'
    steps.innerHTML = '<span class="run-steps-ico" aria-hidden="true"></span><span class="run-steps-text"></span>'
    syncStepsLine(steps, m)
    card.appendChild(steps)
  }
  // owner 2026-12-17: the live line under the bar is gone - the header's
  // playful status carries the open call, the bar the prefill progress; the
  // 1 s ticker keeps the open call (and the chip's total) in place
  if (m.status === 'running') {
    trackRunWait(m)
    ensureStatusTickers()
  }

  // row 11 review (plan §7): every web_search query the run sent stays on
  // the card (`web_search: "<query>"`), so the user sees what left the
  // machine; same .run-detail style, .run-search only marks the line
  ;(m.searches ?? []).forEach((q) => {
    const line = document.createElement('div')
    line.className = 'run-detail run-search'
    line.textContent = q
    card.appendChild(line)
  })

  // row 48 part 8: the activity area - a collapsed summary line ('Read 6,
  // edited 4, ran 7 commands, 12.3 s' + chevron); expanded, one row per tool
  // call (icon by family, human label with the main argument, duration, red
  // on failures, click shows the observation). While the run works, the
  // summary shows the current call ('Editing Navbar.astro...').
  // owner 2026-12-17: no activity summary on the card; every step lives in
  // the session's Trajectory (the right panel's second tab)

  // row 80: the notes the user sent to the running task ('You: <note>'),
  // in the run's activity, so the user sees each one was received
  m.notes.forEach((n) => {
    const note = document.createElement('div')
    note.className = 'run-detail run-steer-note'
    note.textContent = 'You: ' + n
    card.appendChild(note)
  })

  // row 26 (§4.3): an MCP tool ran and the run ended; undo does not cover
  // MCP effects, and the card says so
  if (m.mcpRan === true && m.status !== 'running') {
    const note = document.createElement('div')
    note.className = 'run-note'
    note.textContent = 'MCP tools ran: undo does not cover their effects.'
    card.appendChild(note)
  }

  // agent run (M3): answer text, guard/transport error note, destructive-action confirm
  // row 87 item 9d: a step-limit run answered with what it had - the short
  // partial note goes ABOVE the answer (the .run-note look the MCP note uses)
  if (m.partial && m.answer) {
    const partialNote = document.createElement('div')
    partialNote.className = 'run-note'
    partialNote.textContent = 'Partial answer: the run stopped before it finished.'
    card.appendChild(partialNote)
  }
  // owner 2026-12-19: a streaming answer shows its paced reveal (reveal.ts)
  const shownAnswer = m.status === 'running' ? revealedAnswer(m) : m.answer
  if (shownAnswer) {
    const ans = document.createElement('div')
    ans.className = 'agent-text agent-answer'
    // row 42 part 24: the answer is rendered like a chat answer - while the
    // run streams, renderStreamingInto (the closed fenced blocks + the open
    // tail through the same block renderer + the caret, owner 2026-12-19);
    // when the run is done, renderRichInto (paragraphs, lists, headings,
    // inline code, fenced code with highlight.ts, tables). Both build the
    // DOM with createElement/textContent only; model text never becomes
    // innerHTML (plan §2.1).
    if (m.status === 'running') renderStreamingInto(ans, shownAnswer)
    else renderRichInto(ans, m.answer ?? '')
    card.appendChild(ans)
  }
  // row 48 part 9c: the banner belongs to RUN-ENDING errors only - a
  // recovered tool error lives on its activity row, never here. m.error is
  // set only for a fatal error or a stopped run's note (agentView fold).
  if (m.error) {
    const err = document.createElement('div')
    err.className = 'run-note'
    err.textContent = m.error
    card.appendChild(err)
    // row 48 part 4/5: the interrupted or inactive run offers Retry, which
    // resends the request (the raw failing reply stays on its activity row).
    // Row 80: a run that ended on an error (the model did not answer, a
    // budget, a cut) offers Retry too, and Restart engine when purr manages
    // the engine that did not answer (row 69's server controls).
    const showRetry = m.interrupted === true || m.confirmAnswer === 'inactive' || (m.endedWithError === true && m.status !== 'running')
    if (showRetry) {
      const row = document.createElement('div')
      row.className = 'run-intervene'
      const retry = document.createElement('button')
      retry.className = 'act'
      retry.textContent = 'Retry'
      retry.addEventListener('click', () => retryRun(m))
      row.appendChild(retry)
      if (m.engine?.managed === true) {
        const restart = document.createElement('button')
        restart.className = 'act'
        restart.textContent = 'Restart engine'
        restart.addEventListener('click', () => {
          restart.disabled = true
          restart.textContent = 'Restarting...'
          void restartManaged().finally(() => { restart.disabled = false; restart.textContent = 'Restart engine' })
        })
        row.appendChild(restart)
      }
      card.appendChild(row)
    }
  }
  // row 48 part 4: the Approve/Reject click re-renders at once (the buttons
  // disable and say 'Approved - running...' / 'Rejected'); the invoke
  // resolves with whether the confirm was applied - when it was not, the
  // card ends as stopped with 'This run is no longer active' and a Retry
  // button that resends the request
  if (m.confirm && m.status === 'running' && m.agentRunId) {
    const box = document.createElement('div')
    box.className = 'summary-box'
    box.style.marginTop = '8px'
    // row 42 part 7: the preview is tokenized through highlight's diff
    // scanner ('-' lines --bad on --bad-soft, '+' lines --ok on
    // --accent-soft, headers muted) and built with textContent only (the
    // row-04 rule: no innerHTML); a preview without diff markers keeps the
    // plain rendering byte for byte
    const head = document.createElement('b')
    head.textContent = `Approval needed - ${m.confirm.callName}`
    box.appendChild(head)
    const pre = document.createElement('div')
    pre.className = 'codebox'
    pre.style.margin = '6px 0 0'
    renderCodeTokens(pre, m.confirm.preview, 'diff')
    box.appendChild(pre)
    const row = document.createElement('div')
    row.className = 'run-intervene'
    const answered = m.confirmAnswer
    const mkConfirmBtn = (label: string, primary: boolean, answer: 'approved' | 'rejected'): HTMLElement => {
      const b = document.createElement('button')
      b.className = 'act' + (primary ? ' primary' : '')
      b.textContent = answered === answer
        ? (answer === 'approved' ? 'Approved - running...' : 'Rejected')
        : label
      if (answered) b.disabled = true
      b.addEventListener('click', () => {
        if (!m.agentRunId || m.confirmAnswer) return
        const runId = m.agentRunId
        m.confirmAnswer = answer
        setConfirmAnswer(runId, answer)
        // the card re-renders at once, before the invoke answers
        renderMessages()
        void api.agent.confirm(runId, answer === 'approved').then((applied) => {
          if (applied) {
            // the loop carries on: the confirm box gives way to the tool
            // result arriving through the activity list
            // the box stays answered ('Approved - running...') until the
            // call's outcome arrives (agentView step_end, review R4)
            schedulePersist()
          } else {
            markRunInactive(m)
          }
        })
      })
      return b
    }
    row.appendChild(mkConfirmBtn('Approve', true, 'approved'))
    row.appendChild(mkConfirmBtn('Reject', false, 'rejected'))
    box.appendChild(row)
    card.appendChild(box)
  }

  // M4: real run data from agent events - KPI grid, tables, artifacts and the
  // quick actions, all rendered with the frozen component classes.
  if (m.kpis && m.kpis.length > 0) {
    const grid = document.createElement('div')
    grid.className = 'kpis'
    grid.style.marginTop = '10px'
    m.kpis.forEach((k) => {
      const el = document.createElement('div')
      el.className = 'kpi'
      el.innerHTML = `<div class="k-lab">${esc(k.label)}</div><div class="k-val">${esc(k.value)}</div>${k.sub ? `<div class="k-sub">${esc(k.sub)}</div>` : ''}`
      grid.appendChild(el)
    })
    card.appendChild(grid)
  }
  if (m.tables && m.tables.length > 0) {
    const body = document.createElement('div')
    body.className = 'result-body'
    body.style.marginTop = '10px'
    m.tables.forEach((t) => {
      const h = document.createElement('h4')
      h.textContent = t.title
      body.appendChild(h)
      const table = document.createElement('table')
      table.className = 'data'
      const numericCol = (c: number): boolean =>
        t.rows.length > 0 && t.rows.every((r) => (r[c] ?? '').trim() !== '' && Number.isFinite(Number((r[c] ?? '').trim())))
      const thead = document.createElement('thead')
      thead.innerHTML = `<tr>${t.columns.map((c, i) => `<th${numericCol(i) ? ' style="text-align:right"' : ''}>${esc(c)}</th>`).join('')}</tr>`
      table.appendChild(thead)
      const tbody = document.createElement('tbody')
      t.rows.forEach((r) => {
        const tr = document.createElement('tr')
        r.forEach((cell, i) => {
          const td = document.createElement('td')
          td.textContent = cell
          if (numericCol(i)) td.className = 'num'
          tr.appendChild(td)
        })
        tbody.appendChild(tr)
      })
      table.appendChild(tbody)
      body.appendChild(table)
    })
    card.appendChild(body)
  }
  if (m.artifacts && m.artifacts.length > 0) {
    const box = document.createElement('div')
    box.className = 'summary-box'
    box.style.marginTop = '10px'
    box.innerHTML = `<b>Artifacts written by the run</b><ul>${m.artifacts
      .map((a) => `<li><span class="mono">${esc(basename(a.path))}</span> - ${esc(a.fileKind.toUpperCase())} - ${esc(dirname(a.path))}</li>`)
      .join('')}</ul>`
    card.appendChild(box)
  }
  // row 48 part 9a: the 'Files changed' block, built by main from the run's
  // checkpoints (never from model text): one row per file (row 43 icon, path,
  // +/- lines, new/deleted/moved tag); a click opens the diff in an editor
  // tab, the second action opens the file; 'Undo changes' sits on the block
  if (m.filesChanged && m.filesChanged.length > 0 && m.status !== 'running') {
    const box = document.createElement('div')
    box.className = 'summary-box'
    box.style.marginTop = '10px'
    const headRow = document.createElement('div')
    headRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;'
    const head = document.createElement('b')
    head.textContent = 'Files changed'
    headRow.appendChild(head)
    if (m.canUndo === true && m.undone !== true) {
      const undoBtn = document.createElement('button')
      // owner 2026-12-18: the undo glyph rides on the CSS mask class, like
      // the artifact buttons'
      undoBtn.className = 'act act-ico-undo'
      undoBtn.style.cssText = 'padding:3px 9px;font-size:10.5px;'
      undoBtn.textContent = 'Undo changes'
      undoBtn.addEventListener('click', () => {
        undoBtn.disabled = true
        void undoRunChanges(m).then((ok) => { if (!ok) undoBtn.disabled = false })
      })
      headRow.appendChild(undoBtn)
    }
    box.appendChild(headRow)
    const list = document.createElement('div')
    list.style.cssText = 'display:flex;flex-direction:column;gap:2px;margin-top:6px;'
    m.filesChanged.forEach((fc) => {
      const row = document.createElement('div')
      row.className = 'act etab'
      row.style.cssText = 'max-width:none;cursor:pointer;'
      row.title = `${fc.path} - click to open the diff`
      const ico = document.createElement('span')
      ico.className = 'etab-ico'
      ico.innerHTML = fileIconSvg(fileIcon(fc.path), 14)
      const nameEl = document.createElement('span')
      nameEl.className = 'etab-name mono'
      nameEl.style.cssText = 'flex:1;min-width:0;'
      nameEl.textContent = fc.path
      const counts = document.createElement('span')
      counts.className = 'mono'
      counts.style.cssText = 'font-size:9.5px;flex:none;white-space:nowrap;'
      const plus = document.createElement('span')
      plus.style.color = 'var(--ok)'
      plus.textContent = `+${fc.added}`
      const minus = document.createElement('span')
      minus.style.color = 'var(--bad)'
      minus.textContent = ` -${fc.removed}`
      // a binary (PDF, image, archive) has no line counts: '+222' on a PDF
      // was the byte lines of the file, noise for the user
      const binary = /\.(pdf|png|jpe?g|gif|webp|bmp|ico|docx|xlsx|pptx|zip|gz|exe|dll|bin)$/i.test(fc.path)
      if (!binary) counts.append(plus, minus)
      else row.title = `${fc.path} - click to open it`
      row.append(ico, nameEl, counts)
      if (fc.tag) {
        const tag = document.createElement('span')
        tag.className = 'mono'
        tag.style.cssText = 'font-size:9.5px;color:var(--text-3);flex:none;'
        tag.textContent = fc.tag
        row.appendChild(tag)
      }
      // the second action: open the file itself in an editor tab
      const openBtn = document.createElement('button')
      openBtn.type = 'button'
      openBtn.className = 'icon-btn'
      openBtn.style.cssText = 'width:22px;height:22px;flex:none;'
      openBtn.title = 'Open the file'
      openBtn.setAttribute('aria-label', `Open ${fc.path}`)
      openBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6"/><path d="M10 14 21 3"/></svg>'
      // owner 2026-12-19: a folder-less chat has no Explorer or editor: the
      // row and its button open the file in the canvas
      const s = cur()
      const inChat = !!s && !s.workFolder && fc.tag !== 'deleted' && fc.tag !== 'moved' && !!m.agentRunId
      if (inChat) openBtn.title = 'Open in canvas'
      openBtn.addEventListener('click', (ev) => {
        ev.stopPropagation()
        if (inChat && s) void openRunFileInCanvas(s.id, m.agentRunId ?? '', fc.path)
        else void openEditorFile(fc.path)
      })
      row.appendChild(openBtn)
      row.addEventListener('click', () => {
        if (inChat && s) { void openRunFileInCanvas(s.id, m.agentRunId ?? '', fc.path); return }
        // the diff opens in an editor tab (row 48 part 9a); a run without an
        // id (older persisted runs) cannot offer it
        if (!m.agentRunId) {
          toast('The diff is not available for this run.', '!')
          return
        }
        void openRunDiff(m.agentRunId ?? '', fc.path)
      })
      list.appendChild(row)
    })
    box.appendChild(list)
    card.appendChild(box)
  }
  // row 10 (§4.4): the .result-actions row also renders when the run can be
  // undone (done, stopped AND error cards alike, §4.5 item 3) and is not
  // undone yet; the export buttons keep their tables/artifacts condition
  const hasRunData = (m.tables && m.tables.length > 0) || (m.artifacts && m.artifacts.length > 0)
  // review row 48 (S3): when the 'Files changed' block is shown it carries the
  // run's Undo changes button; the actions row keeps it only for runs whose
  // changes have no block (a shell-only run, old persisted runs)
  const hasFilesBlock = !!m.filesChanged && m.filesChanged.length > 0
  const canUndo = m.status !== 'running' && m.canUndo === true && m.undone !== true && !hasFilesBlock
  // row 48 part 1/7: the 'Switch to Code mode' button is gone with the mode
  // selector (row 42 part 1C's mode-hints went with it)
  if (m.status !== 'running' && (hasRunData || canUndo)) {
    const actions = document.createElement('div')
    actions.className = 'result-actions'
    actions.style.marginTop = '8px'
    const mkAct = (label: string, primary: boolean, fn: () => void) => {
      const b = document.createElement('button')
      b.className = 'act' + (primary ? ' primary' : '')
      b.textContent = label
      b.addEventListener('click', fn)
      return b
    }
    if (hasRunData) {
      actions.appendChild(mkAct('Export CSV', true, () => { void exportRunCsv(m) }))
      actions.appendChild(mkAct('Export PDF', false, () => { void exportRunPdf(m) }))
      actions.appendChild(mkAct('Save to folder', false, () => { void saveRunToFolder(m) }))
    }
    if (canUndo) {
      const undoBtn = mkAct('Undo changes', false, () => {
        // the click disables the button until the undo answers. On success
        // undoRunChanges re-renders the card (undone=true, the button is
        // gone); on a refusal it returns false and we re-enable this button
        // so a transient refusal ("wait for the run", a dropped IPC call)
        // can be retried instead of leaving it dead.
        undoBtn.disabled = true
        void undoRunChanges(m).then((ok) => { if (!ok) undoBtn.disabled = false })
      })
      actions.appendChild(undoBtn)
    }
    card.appendChild(actions)
  }

  // owner 2026-12-19: the footer row at the end of an ended card - copy,
  // regenerate and delete the answer, with the run's own tok/s and token
  // figures on the right, like the chat apps the owner pointed at
  if (m.status !== 'running') card.appendChild(runFootRow(m))

  // row 48 part 10: the GUIDE box is gone from the run card. Steering lives
  // in the main composer: while the run is active the send button becomes
  // 'Steer' and Enter delivers the text as a user note at the next turn.
  return card
}

/* ---------------- owner 2026-12-19: the ended card's footer row ---------------- */

const FOOT_COPY_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>'
const FOOT_REGEN_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.86-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>'
const FOOT_DELETE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>'

/** The ended card's footer: copy, regenerate, delete and the run's figures.
    The buttons ride the existing .icon-btn look; delete adds .trash-btn so the
    hover turns red like the other trash buttons. Copy stays disabled while the
    card carries no answer (a run stopped before generation). */
function runFootRow(m: RunMsg): HTMLElement {
  const row = document.createElement('div')
  row.className = 'run-foot'
  const mk = (svg: string, title: string, fn: () => void, extra: string): HTMLButtonElement => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'icon-btn' + extra
    b.title = title
    b.setAttribute('aria-label', title)
    b.innerHTML = svg
    b.addEventListener('click', fn)
    return b
  }
  const copy = mk(FOOT_COPY_SVG, 'Copy the answer', () => {
    void navigator.clipboard.writeText(m.answer ?? '').then(
      () => toast('Answer copied to clipboard'),
      () => toast('Could not copy to clipboard', '!'),
    )
  }, '')
  copy.disabled = !m.answer
  row.appendChild(copy)
  row.appendChild(mk(FOOT_REGEN_SVG, 'Regenerate the answer', () => regenerateRun(m), ''))
  row.appendChild(mk(FOOT_DELETE_SVG, 'Delete this answer', () => deleteRun(m), ' trash-btn'))
  const stats = document.createElement('span')
  stats.className = 'run-foot-stats mono'
  const bits = [m.speed > 0 ? `${formatTokSpeed(m.speed)} tok/s` : '', m.tokens > 0 ? `${m.tokens.toLocaleString('en-US')} tokens` : '']
  stats.textContent = bits.filter(Boolean).join(' · ')
  if (!stats.textContent) stats.style.display = 'none'
  row.appendChild(stats)
  return row
}

/* ---------------- row 80: the status ticker ---------------- */

let waitTicker: ReturnType<typeof setInterval> | null = null
let moodTicker: ReturnType<typeof setInterval> | null = null
const waitMsgs = new Map<string, RunMsg>()
// the mood line's place in the list per running run; the rotation rewrites
// the text node in place, it never re-renders the card
const moodIdx = new Map<string, number>()

/** owner 2026-12-17: the playful status's mood lines, rotating while the
    run works ('Purring…', 'Sniffing files…', ...). */
const MOODS = ['Purring…', 'Sniffing files…', 'Chasing the bug…', 'Meow-thinking…', 'Kneading the code…', 'Stalking the answer…', 'Napping on the keyboard…']

/* owner 2026-12-18: the live line under the bar follows the run in place
   (the first render and the 1 s ticker share it): the open call's glyph and
   its present-tense text; 'Thinking…' while no call is open. */
function syncStepsLine(el: HTMLElement, m: RunMsg): void {
  const open = openStepCall(m)
  const kind = open ? stepKind(open) : 'other'
  const ico = el.querySelector<HTMLElement>('.run-steps-ico')
  if (ico && ico.dataset.kind !== kind) {
    ico.dataset.kind = kind
    ico.innerHTML = ACTIVITY_ICONS[kind] ?? ACTIVITY_ICONS.other
  }
  const text = el.querySelector<HTMLElement>('.run-steps-text')
  const t = currentStepText(m)
  if (text && text.textContent !== t) text.textContent = t
}

/** One 1 s interval while a running card is on screen: it rewrites the
    header status and the chip's total in place (no re-render), and
    stops when none is left; the mood text rotates on its own 2.5 s one. */
function ensureStatusTickers(): void {
  if (!waitTicker) waitTicker = setInterval(tickRunWaits, 1000)
  if (!moodTicker) moodTicker = setInterval(tickRunMoods, 2500)
}

function tickRunMoods(): void {
  const nodes = document.querySelectorAll<HTMLElement>('#messages .run-mood')
  if (nodes.length === 0) {
    if (moodTicker) clearInterval(moodTicker)
    moodTicker = null
    return
  }
  nodes.forEach((el) => {
    const id = el.closest<HTMLElement>('.run-status')?.dataset.msgId ?? ''
    const next = (moodIdx.get(id) ?? 0) + 1
    moodIdx.set(id, next)
    el.textContent = MOODS[next % MOODS.length]
  })
}

export function trackRunWait(m: RunMsg): void {
  waitMsgs.set(m.id, m)
}

function tickRunWaits(): void {
  const statuses = document.querySelectorAll<HTMLElement>('#messages .run-status')
  if (statuses.length === 0) {
    if (waitTicker) clearInterval(waitTicker)
    waitTicker = null
    return
  }
  const now = Date.now()
  statuses.forEach((el) => {
    const m = waitMsgs.get(el.dataset.msgId ?? '')
    if (!m || m.status !== 'running') return
    const sv = computeStages(m, now)
    // the summary chip's total ticks with it, in place
    const total = el.closest('.run-card')?.querySelector<HTMLElement>('[data-run-total]')
    if (total) total.textContent = fmtStageTime(sv.totalMs)
    // owner 2026-12-18: the live line follows the open call in place
    const steps = el.closest('.run-card')?.querySelector<HTMLElement>('[data-role="steps"]')
    if (steps) syncStepsLine(steps, m)
  })
}
