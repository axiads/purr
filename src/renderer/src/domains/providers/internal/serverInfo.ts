/* providers: the server-reported fields of a remote connection */
import { engine } from './state'
import { isLoopbackBaseUrl } from '../../../../../shared/runWait'
import { $, api, esc } from '../../../shell'
/* row 49 part 7: the server-reported fields of a REMOTE connection (Basalt
   /health, llama.cpp /props, Ollama /api/ps), fetched through
   engine:serverInfo and cached per address+kind. The local hardware block
   (VRAM/KV) never fetches: those numbers come from the local probe and are
   only real for a loopback connection. */
export function isLoopbackConnection(): boolean {
  const prov = engine.providers.find((p) => p.id === engine.selectedProvider) ?? null
  let host = ''
  try {
    host = new URL(prov?.baseUrl ?? 'http://localhost').hostname
  } catch {
    host = ''
  }
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
}

/** owner 2026-12-18: one local/cloud decision, shared by the picker's two
    groups and the footer pill's mark: a connection without a preset on a
    loopback address is local, everything else is cloud. */
export function providerIsLocal(p: { baseUrl?: string | null; preset?: string | null }): boolean {
  return !p.preset && isLoopbackBaseUrl(p.baseUrl ?? null)
}

let serverInfoCache: { key: string; fields: { label: string; value: string }[] } | null = null
let serverInfoBusy = false

export async function refreshServerInfo(): Promise<void> {
  const srv = $('#serverBlock')
  if (!srv || srv.style.display === 'none') return
  const prov = engine.providers.find((p) => p.id === engine.selectedProvider) ?? null
  const baseUrl = prov?.baseUrl ?? ''
  const kind = prov?.kind ?? 'openai'
  const addr = $('#serverAddr')
  if (addr) addr.textContent = baseUrl || '-'
  const key = `${baseUrl}|${kind}|${prov?.id ?? ''}`
  if (serverInfoCache !== null && serverInfoCache.key === key) {
    renderServerFields(serverInfoCache.fields)
    return
  }
  if (serverInfoBusy) return
  serverInfoBusy = true
  try {
    // row 51: the selected model rides along so the preset telemetry panel
    // names it without a request of its own
    const selModel = prov
      ? engine.models.find((m) => m.providerId === prov.id && m.name === engine.selected)?.name
      : undefined
    const info = await api.engine.serverInfo({ baseUrl, kind, ...(prov ? { providerId: prov.id } : {}), ...(selModel ? { model: selModel } : {}) })
    serverInfoCache = { key, fields: info.fields }
    if (serverInfoCache.key === key) renderServerFields(info.fields)
  } catch {
    renderServerFields([{ label: 'Server', value: 'did not answer' }])
  } finally {
    serverInfoBusy = false
  }
}

function renderServerFields(fields: { label: string; value: string }[]): void {
  const box = $('#serverFields')
  if (!box) return
  box.innerHTML = ''
  for (const f of fields) {
    const row = document.createElement('div')
    row.className = 'pop-row'
    row.innerHTML = `<div class="pop-lab"><span>${esc(f.label)}</span><span class="v mono">${esc(f.value)}</span></div>`
    box.appendChild(row)
  }
}
