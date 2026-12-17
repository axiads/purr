/* workspace: the header's session search - one modal that finds sessions
   across the project groups and General, by title or message text. The
   results reuse switchSession, so opening one behaves exactly like a sidebar
   click (project view leaves, the active project follows the session). */
import { $, esc } from '../../../shell'
import { state, projects } from './state'
import { switchSession } from './sessions'

/** the modal's own close, used by the backdrop, Escape and a result click */
function closeSearch(): void {
  $('#sessionSearchModal').classList.remove('open')
}

/** where a session is listed in the sidebar: its project's name, or General
    (a session whose projectId is absent or points to a removed project is
    General - the same rule renderSessions uses) */
function groupLabel(s: { projectId?: string | null }): string {
  const pid = typeof s.projectId === 'string' && s.projectId ? s.projectId : null
  if (pid !== null) {
    const p = projects.find((x) => x.id === pid)
    if (p) return p.name
  }
  return 'General'
}

/** the search text of a session: the title plus every text message. Runs and
    results carry no plain text to search, so they are skipped. */
function sessionText(s: { title: string; messages: Array<{ kind?: string; text?: string }> }): string {
  const parts = [s.title]
  for (const m of s.messages ?? []) {
    if (m.kind === 'text' && typeof m.text === 'string') parts.push(m.text)
  }
  return parts.join('\n').toLowerCase()
}

/** a short excerpt around the first match in the message text (the title is
    already the row's label); null when only the title matched */
function snippet(s: { messages: Array<{ kind?: string; text?: string }> }, q: string): string | null {
  for (const m of s.messages ?? []) {
    if (m.kind !== 'text' || typeof m.text !== 'string') continue
    const i = m.text.toLowerCase().indexOf(q)
    if (i === -1) continue
    const start = Math.max(0, i - 30)
    const end = Math.min(m.text.length, i + q.length + 50)
    return `${start > 0 ? '...' : ''}${m.text.slice(start, end).replace(/\s+/g, ' ').trim()}${end < m.text.length ? '...' : ''}`
  }
  return null
}

function renderResults(): void {
  const box = $('#searchResults')
  const q = $<HTMLInputElement>('#searchInput').value.trim().toLowerCase()
  box.innerHTML = ''
  // state.sessions is newest-first (newSession unshifts); the groups keep that
  // order and follow the sidebar's layout: projects in their sidebar order,
  // General last
  const matched = state.sessions.filter((s) => q === '' || sessionText(s).includes(q))
  const order: string[] = []
  for (const p of projects) order.push(p.name)
  order.push('General')
  let shown = 0
  for (const label of order) {
    const rows = matched.filter((s) => groupLabel(s) === label)
    if (rows.length === 0) continue
    const head = document.createElement('div')
    head.className = 'ss-group'
    head.textContent = label
    box.appendChild(head)
    for (const s of rows) {
      shown++
      const row = document.createElement('div')
      row.className = 'ss-row'
      row.setAttribute('role', 'button')
      row.tabIndex = 0
      const snip = q === '' ? null : snippet(s, q)
      row.innerHTML = `
        <span class="ss-title" title="${esc(s.title)}">${esc(s.title)}</span>
        ${snip ? `<span class="ss-snippet" title="${esc(snip)}">${esc(snip)}</span>` : ''}`
      const open = (): void => {
        closeSearch()
        switchSession(s.id)
      }
      row.addEventListener('click', open)
      row.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); open() } })
      box.appendChild(row)
    }
  }
  if (shown === 0) {
    const empty = document.createElement('div')
    empty.className = 'ss-empty'
    empty.textContent = q === '' ? 'No sessions yet.' : `No session matches "${q}".`
    box.appendChild(empty)
  }
}

export function initSearch(): void {
  const modal = $('#sessionSearchModal')
  $('#btnSearch').addEventListener('click', () => {
    modal.classList.add('open')
    const input = $<HTMLInputElement>('#searchInput')
    input.value = ''
    renderResults()
    input.focus()
  })
  $<HTMLInputElement>('#searchInput').addEventListener('input', renderResults)
  // the backdrop closes, like the other modals; Escape closes too (a result
  // click closes through switchSession's own path)
  modal.addEventListener('click', (ev) => { if (ev.target === modal) closeSearch() })
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && modal.classList.contains('open')) closeSearch()
  })
}