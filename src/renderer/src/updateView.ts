/* ============================================================
   Row 67: the update pill in the title bar, the update dialog and the
   About section's 'Check for updates' switch + 'Check now'.
   Main checks, downloads, verifies and installs; this view only shows the
   status main pushes (update:status) and asks check / download / install /
   cancel / open. Existing classes and theme variables only.
   ============================================================ */
import { aboutStatusText, pillLabel, pillTitle, pillVersion, type UpdateStatus } from '../../shared/updateCheck'
import { api, emit, settings, setSettings, toast } from './shell'
import { renderRichInto } from './richRender'

let status: UpdateStatus | null = null

const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => document.querySelector(sel) as T

function modal(): HTMLElement { return $('#updateModal') }
function dialogOpen(): boolean { return modal().classList.contains('open') }

function fmtDate(iso: string): string {
  const d = new Date(iso)
  if (!iso || Number.isNaN(d.getTime())) return ''
  return `Published ${d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}`
}

function fmtMb(n: number): string {
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

function renderPill(): void {
  const pill = $<HTMLButtonElement>('#btnUpdatePill')
  const v = pillVersion(status, settings.skippedUpdateVersion)
  if (!status || !v) {
    pill.style.display = 'none'
    pill.textContent = ''
    return
  }
  pill.textContent = pillLabel(status, v)
  // row 74: the tooltip says what the last check ran into (GitHub busy, offline)
  const title = pillTitle(status, v)
  pill.setAttribute('aria-label', title)
  pill.title = title
  pill.style.display = ''
}

function renderAbout(): void {
  const box = $<HTMLInputElement>('#setCheckUpdates')
  if (box) box.checked = status ? status.enabled : settings.checkUpdates !== false
  const line = $('#aboutUpdateStatus')
  if (line) line.textContent = aboutStatusText(status)
  const btn = $<HTMLButtonElement>('#btnCheckUpdates')
  if (btn) {
    btn.disabled = !status || !status.enabled || status.state === 'checking'
    // row 83: the button says what it is doing (the mockup's Checking...)
    btn.textContent = status?.state === 'checking' ? 'Checking...' : 'Check now'
  }
  // owner 2026-12-17: the update offer next to 'Check now': the same label
  // as the title-bar pill ('Update v0.2.0', 'Updating 34%', 'Restart to
  // update'); it opens the update dialog like the pill does
  const upd = $<HTMLButtonElement>('#btnAboutUpdate')
  if (upd) {
    const v = status ? pillVersion(status, settings.skippedUpdateVersion) : null
    if (status && v) {
      upd.textContent = pillLabel(status, v)
      upd.style.display = ''
    } else {
      upd.style.display = 'none'
    }
  }
}

let notesFor = ''

function renderDialog(): void {
  if (!status || !status.latest || !dialogOpen()) return
  const rel = status.latest
  $('#updateTitle').textContent = `purr v${rel.version}`
  $('#updateDate').textContent = fmtDate(rel.publishedAt)
  if (notesFor !== rel.version + '\u0000' + rel.notes) {
    notesFor = rel.version + '\u0000' + rel.notes
    renderRichInto($('#updateNotes'), rel.notes.trim() ? rel.notes : 'No release notes.')
  }
  const d = status.download.version === rel.version ? status.download : null
  const primary = $<HTMLButtonElement>('#updatePrimary')
  const cancel = $<HTMLButtonElement>('#updateCancel')
  const info = $('#updateInfo')
  primary.disabled = false
  cancel.style.display = 'none'
  info.style.color = ''
  if (status.manualReason) {
    primary.textContent = 'Download'
    primary.dataset.action = 'download-page'
    info.textContent = status.manualReason
    return
  }
  const st = d?.state ?? 'idle'
  if (st === 'downloading' || st === 'verifying') {
    const pct = d && d.total > 0 ? Math.floor((d.received / d.total) * 100) : null
    primary.textContent = st === 'verifying' ? 'Verifying...' : pct === null ? 'Downloading...' : `Downloading ${pct}%`
    primary.disabled = true
    primary.dataset.action = ''
    cancel.style.display = st === 'downloading' ? '' : 'none'
    info.textContent = st === 'verifying'
      ? 'Checking the SHA-256 checksum against the release.'
      : d && d.total > 0 ? `${fmtMb(d.received)} of ${fmtMb(d.total)}` : ''
    return
  }
  if (st === 'ready') {
    primary.textContent = 'Restart to update'
    primary.dataset.action = 'install'
    info.textContent = 'Downloaded and verified. purr restarts to finish the update.'
    return
  }
  if (st === 'installing') {
    primary.textContent = 'Restarting...'
    primary.disabled = true
    primary.dataset.action = ''
    info.textContent = 'Installing the update.'
    return
  }
  primary.textContent = 'Update now'
  primary.dataset.action = 'download'
  if (st === 'error' && d?.error) {
    info.textContent = d.error
    info.style.color = 'var(--bad)'
  } else {
    info.textContent = 'Downloads the update, checks its SHA-256 checksum, then asks you to restart.'
  }
}

function renderAllUpdate(): void {
  renderPill()
  renderAbout()
  renderDialog()
}

function openDialog(): void {
  if (!status?.latest) return
  notesFor = ''
  modal().classList.add('open')
  renderDialog()
}

function closeDialog(): void {
  modal().classList.remove('open')
}

async function saveSettings(patch: Partial<typeof settings>): Promise<boolean> {
  try {
    const saved = await api.settings.set({ ...settings, ...patch })
    setSettings(saved)
    // the open settings view (and anything else holding a copy) follows
    emit('settings:changed', { settings: saved })
    return true
  } catch (e) {
    toast(`Could not save settings: ${e instanceof Error ? e.message : String(e)}`, '!')
    return false
  }
}

function apply(s: UpdateStatus): void {
  status = s
  renderAllUpdate()
}

export function initUpdateView(): void {
  api.update.onStatus(apply)
  // row 74: 'will try again in N min' counts down while it is shown
  setInterval(() => {
    if (status?.problem?.kind === 'rate-limited') { renderAbout(); renderPill() }
  }, 30_000)
  void api.update.status().then(apply, () => undefined)

  $('#btnUpdatePill').addEventListener('click', (ev) => {
    ev.stopPropagation()
    openDialog()
  })
  // owner 2026-12-17: the About row's update button opens the same dialog
  $('#btnAboutUpdate').addEventListener('click', (ev) => {
    ev.stopPropagation()
    openDialog()
  })
  $('#updateClose').addEventListener('click', closeDialog)
  modal().addEventListener('click', (ev) => {
    if (ev.target === modal()) closeDialog()
  })
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && dialogOpen()) closeDialog()
  })
  $('#updateRelease').addEventListener('click', () => { void api.update.open('release') })
  $('#updateSkip').addEventListener('click', () => {
    const v = status?.latest?.version
    if (!v) return
    void saveSettings({ skippedUpdateVersion: v }).then((ok) => {
      if (!ok) return
      closeDialog()
      renderAllUpdate()
      toast(`purr v${v} will not be offered again`)
    })
  })
  $('#updateCancel').addEventListener('click', () => { void api.update.cancel().then(apply, () => undefined) })
  $('#updatePrimary').addEventListener('click', () => {
    const action = $<HTMLButtonElement>('#updatePrimary').dataset.action
    if (action === 'download-page') void api.update.open('download')
    else if (action === 'download') void api.update.download().then(apply, () => undefined)
    else if (action === 'install') void api.update.install().then(apply, () => undefined)
  })

  // Settings > About: the switch persists like the other switches (main
  // stops or schedules the check at once) and Check now asks main
  $<HTMLInputElement>('#setCheckUpdates').addEventListener('change', () => {
    const on = $<HTMLInputElement>('#setCheckUpdates').checked
    void saveSettings({ checkUpdates: on }).then(() => { void api.update.status().then(apply, () => undefined) })
  })
  $('#btnCheckUpdates').addEventListener('click', () => {
    void api.update.check().then(apply, () => undefined)
  })
  $('#btnStarGithub').addEventListener('click', () => {
    void api.win.openExternal('https://github.com/axiads/purr').then((ok) => { if (!ok) toast('That link cannot be opened', '!') }, () => undefined)
  })
}
