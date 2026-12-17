/* workspace: the sidebar (project groups and session rows) */
import { $, esc, renderAll } from '../../../shell'
import type { Session } from './state'
import { state, projects, collapsedProjects, GENERAL_GROUP, projectViewId, activeProjectId, setProjectViewId } from './state'
import type { Project } from '../../../../../shared/contracts/types'
import { folderIcon, chatBubbleIcon, fileIconSvg } from '../../../fileIcons'
import { titleEditing } from './header'
import { switchSession, deleteSession, setActiveProject } from './sessions'
import { createProjectSession, removeProject } from './projects'
import { showProjectView } from './projectView'
/* ---------------- sessions ---------------- */

/* ---------------- removing a project asks first ---------------- */

/** owner 2026-12-17: the X on a project group used to remove on the spot;
    removal now asks in the app's confirm modal (the editorDirtyModal pattern)
    and the question says what removal does: the sessions move to General
    and are never deleted. */
let pendingRemove: { id: string; name: string } | null = null
let removeWired = false

function closeRemoveModal(): void {
  pendingRemove = null
  $('#projectRemoveModal')?.classList.remove('open')
}

function askRemoveProject(p: { id: string; name: string }): void {
  pendingRemove = { id: p.id, name: p.name }
  const moved = state.sessions.filter((s) => s.projectId === p.id).length
  const text = $('#projectRemoveText')
  if (text) text.textContent = `"${p.name}" leaves the sidebar; its ${moved} session${moved === 1 ? '' : 's'} move to General. The sessions and their files stay on this computer.`
  $('#projectRemoveModal')?.classList.add('open')
}

function wireRemoveModal(): void {
  if (removeWired) return
  removeWired = true
  $('#btnProjectRemoveCancel')?.addEventListener('click', () => { closeRemoveModal() })
  $('#btnProjectRemoveOk')?.addEventListener('click', () => {
    const p = pendingRemove
    closeRemoveModal()
    if (p) void removeProject(p.id)
  })
  // backdrop click and Escape close, like the other confirm modals
  $('#projectRemoveModal')?.addEventListener('click', (ev) => {
    if (ev.target === $('#projectRemoveModal')) closeRemoveModal()
  })
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && $('#projectRemoveModal')?.classList.contains('open')) closeRemoveModal()
  })
}

export function renderSessions(): void {
  wireRemoveModal()
  const list = $('#sessionList')
  // row 50: a title being renamed in the list is not thrown away by a
  // re-render (a run of another session refreshes the list); the edit's
  // own finish re-renders
  if (titleEditing && list.querySelector('[data-editing]')) return
  list.innerHTML = ''
  // row 02: sessions are grouped by project; a session whose projectId is
  // absent or points to a removed project belongs to General.
  const byProject = new Map<string, Session[]>()
  const general: Session[] = []
  // row 49 part 9: an empty session that is not the current one is not
  // listed (New session reuses the current empty one instead of stacking
  // empties); the current session stays listed even when empty
  const visible = state.sessions.filter((s) => s.id === state.currentId || s.messages.length > 0)
  for (const s of visible) {
    const pid = typeof s.projectId === 'string' && s.projectId && projects.some((p) => p.id === s.projectId) ? s.projectId : null
    if (pid === null) {
      general.push(s)
    } else {
      const arr = byProject.get(pid)
      if (arr) arr.push(s)
      else byProject.set(pid, [s])
    }
  }
  for (const p of projects) {
    const groupSessions = byProject.get(p.id) ?? []
    list.appendChild(renderGroupHead(p, groupSessions.length))
    if (!collapsedProjects.has(p.id)) groupSessions.forEach((s) => list.appendChild(renderSessionItem(s)))
  }
  // owner 2026-12-17: a second section title above General (the chats without
  // a project), the same look as the Projects head at the top of the sidebar
  const chatTitle = document.createElement('div')
  chatTitle.className = 'proj-title s-section-title'
  chatTitle.textContent = 'Chat'
  list.appendChild(chatTitle)
  list.appendChild(renderGroupHead(null, general.length))
  if (!collapsedProjects.has(GENERAL_GROUP)) general.forEach((s) => list.appendChild(renderSessionItem(s)))
}

/** One sidebar row per session (the old flat renderSessions body, row 02). */
function renderSessionItem(s: Session): HTMLElement {
  const item = document.createElement('div')
  item.className = 'session-item' + (s.id === state.currentId && projectViewId === null ? ' active' : '')
  item.setAttribute('role', 'button')
  item.setAttribute('data-session-id', s.id)
  item.tabIndex = 0
  item.innerHTML = `
    <span class="s-name" title="${esc(s.title)} (double-click to rename)">${esc(s.title)}</span>
    <button class="s-del" title="Delete session" aria-label="Delete session">&times;</button>`
  const open = () => switchSession(s.id)
  item.addEventListener('click', (ev) => {
    if ((ev.target as HTMLElement).closest('.s-del')) return
    // row 50: a click inside the title being renamed places the caret
    if ((ev.target as HTMLElement).closest('[data-editing]')) return
    // row 50: a click on the session already shown re-renders nothing, so
    // the double-click that renames it lands on the same row
    if (s.id === state.currentId && projectViewId === null) return
    open()
  })
  item.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); open() } })
  item.querySelector('.s-del')!.addEventListener('click', (ev) => {
    ev.stopPropagation()
    deleteSession(s.id)
  })
  return item
}

/**
 * row 02: one collapsible group header per project, plus one for General.
 * The chevron, the name and the session count are structural; the + and the
 * x reuse the .s-del button pattern and only show on hover. The collapsed
 * state lives in collapsedProjects (renderer-only): it survives re-renders,
 * not restarts.
 */
function renderGroupHead(project: Project | null, count: number): HTMLElement {
  const key = project ? project.id : GENERAL_GROUP
  const collapsed = collapsedProjects.has(key)
  const head = document.createElement('div')
  head.className = 's-group-head' + (collapsed ? ' collapsed' : '')
    // row 42 part 8: the active project's header is highlighted like the
    // active session (the .active CSS extension in index.html)
    // row 56 part 13: General is a group like the projects - it takes the
    // same selected style when it is the active group (no active project:
    // its header was clicked, or the current session belongs to General);
    // exactly one header is highlighted at a time
    + ((project ? activeProjectId === project.id : activeProjectId === null) ? ' active' : '')
  head.setAttribute('role', 'button')
  head.tabIndex = 0
  head.setAttribute('aria-expanded', String(!collapsed))
  if (project) head.setAttribute('data-project-id', project.id)
  // row 46 part 4: the group icon - the row 43 folder glyph (open when the
  // group is expanded, closed when collapsed) for a project, the chat bubble
  // for General; the glyph and the colour come from fileIcons.ts only
  const headIcon = project ? folderIcon(!collapsed) : chatBubbleIcon()
  head.innerHTML = `
    <span class="s-chev" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg></span>
    <span class="s-group-ico" aria-hidden="true">${fileIconSvg(headIcon, 16)}</span>
    <span class="s-group-name" title="${esc(project ? project.name : 'General')}">${esc(project ? project.name : 'General')}</span>
    <span class="s-group-count">${count}</span>
    ${project ? '<button class="s-group-add" title="New session in this project" aria-label="New session in this project">+</button><button class="s-group-del" title="Remove project" aria-label="Remove project">&times;</button>' : ''}`
  const toggle = () => {
    if (collapsedProjects.has(key)) collapsedProjects.delete(key)
    else collapsedProjects.add(key)
    renderSessions()
  }
  head.addEventListener('click', (ev) => {
    if ((ev.target as HTMLElement).closest('button')) return
    // row 42 part 8: the chevron keeps the collapse toggle; clicking the
    // header selects the project as the active one (clicking General or the
    // active project again clears the selection)
    if ((ev.target as HTMLElement).closest('.s-chev')) { toggle(); return }
    onGroupHeadSelect(project)
  })
  head.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return
    ev.preventDefault()
    // keyboard parity with the click: Enter/Space select (or clear)
    onGroupHeadSelect(project)
  })
  if (project) {
    const p = project
    head.querySelector('.s-group-add')!.addEventListener('click', (ev) => {
      ev.stopPropagation()
      // row 49 part 9's reuse applies to createSession (the New session
      // button, Ctrl+N); the per-project '+' keeps row 46 part 5's
      // create+select - see QUESTIONS.md
      createProjectSession(p)
    })
    head.querySelector('.s-group-del')!.addEventListener('click', (ev) => {
      ev.stopPropagation()
      askRemoveProject(p)
    })
  }
  return head
}

/** Row 42 part 8 + row 47 part 1: a project header click selects the project
    and shows its project view at once (its Explorer included, even with no
    session); clicking the active project again (or General) clears the
    selection and returns to the current session's chat. */
function onGroupHeadSelect(project: Project | null): void {
  if (!project || activeProjectId === project.id) {
    setActiveProject(null)
    if (projectViewId !== null) {
      setProjectViewId(null)
      void renderAll()
    }
    return
  }
  setActiveProject(project.id)
  showProjectView(project.id)
}
