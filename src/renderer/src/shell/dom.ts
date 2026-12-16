/* shell: DOM helpers, the preload API handle, toasts, small formatters */
import type { PurrApi } from '../../../shared/contracts/types'
declare global {
  interface Window {
    purr: PurrApi
  }
}

export const $ = <T extends HTMLElement = HTMLElement>(s: string, el: ParentNode = document) => el.querySelector(s) as T
export const $$ = <T extends HTMLElement = HTMLElement>(s: string, el: ParentNode = document) => [...el.querySelectorAll(s)] as T[]
export const esc = (s: unknown) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const rnd = (a: number, b: number) => a + Math.random() * (b - a)

export const api = window.purr

export const LOGO_SVG = '<svg viewBox="0 0 24 24" fill="none"><path fill-rule="evenodd" d="M12 5.2c-1.2 0-2.3.2-3.3.5L4.9 3.4l-.7 4.9c-1.3 1.5-2.1 3.4-2.1 5.5 0 4.6 4.4 8.2 9.9 8.2s9.9-3.6 9.9-8.2c0-2.1-.8-4-2.1-5.5l-.7-4.9-3.8 2.3c-1-.3-2.1-.5-3.3-.5Z M8.8 11.4a1.2 1.2 0 0 0 0 2.4 1.2 1.2 0 0 0 0-2.4Z M15.2 11.4a1.2 1.2 0 0 0 0 2.4 1.2 1.2 0 0 0 0-2.4Z M10.8 15.6h2.4L12 17.4z" fill="currentColor"/><path fill-rule="evenodd" d="M6.2 12.6a2.6 2.6 0 1 0 5.2 0a2.6 2.6 0 1 0-5.2 0Z M7.3 12.6a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0Z M12.6 12.6a2.6 2.6 0 1 0 5.2 0a2.6 2.6 0 1 0-5.2 0Z M13.7 12.6a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0Z" fill="var(--accent)"/><path d="M11.2 12h1.6v1h-1.6z" fill="var(--accent)"/></svg>'
export const CHECK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6 9 17l-5-5"/></svg>'

/* ---------------- UI helpers ---------------- */

export function toast(msg: string, icon = '✓'): void {
  const t = document.createElement('div')
  t.className = 'toast'
  t.innerHTML = `<span class="t-ico">${esc(icon)}</span><span>${esc(msg)}</span>`
  $('#toasts').appendChild(t)
  setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; setTimeout(() => t.remove(), 320) }, 3200)
}

export function fmtSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

export const dirname = (p: string): string => {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  return i <= 0 ? p : p.slice(0, i)
}

export const basename = (p: string): string => {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  return i < 0 ? p : p.slice(i + 1)
}
