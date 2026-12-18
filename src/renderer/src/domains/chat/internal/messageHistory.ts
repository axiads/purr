/** A bounded initial timeline. Older messages are prepended in small batches;
 * existing nodes (including live streams and artifact frames) stay attached.
 * This changes presentation only: the session still owns its complete history.
 */
export const MESSAGE_HISTORY_BATCH = 40

interface Marker { after: number; element: HTMLElement }
interface TimelineOptions<T> {
  sessionId: string
  messages: readonly T[]
  render: (message: T, index: number) => HTMLElement
  marker?: Marker
  tail?: HTMLElement | null
}

export class MessageHistory<T> {
  private sessionId: string | null = null
  private start = 0
  private count = 0
  private options: TimelineOptions<T> | null = null
  private pending: ReturnType<typeof setTimeout> | null = null
  private readonly box: HTMLElement
  private readonly earlier: HTMLButtonElement

  constructor(box: HTMLElement) {
    this.box = box
    this.earlier = document.createElement('button')
    this.earlier.className = 'act message-history-older'
    this.earlier.dataset.role = 'history-older'
    this.earlier.setAttribute('aria-controls', box.id)
    this.earlier.addEventListener('click', () => this.loadOlder())
    box.addEventListener('scroll', () => {
      if (this.start === 0 || box.scrollTop > 120 || this.pending !== null) return
      // Keep scroll handlers light and allow a session switch to cancel this.
      this.pending = setTimeout(() => {
        this.pending = null
        if (box.scrollTop <= 120) this.loadOlder()
      }, 0)
    }, { passive: true })
  }

  reset(): void {
    this.cancelPending()
    this.sessionId = null
    this.start = 0
    this.count = 0
    this.options = null
  }

  render(options: TimelineOptions<T>): void {
    this.cancelPending()
    const same = this.sessionId === options.sessionId
    const atBottom = this.box.scrollHeight - this.box.scrollTop - this.box.clientHeight < 60
    const anchor = same && !atBottom ? this.anchor() : null
    const previousTop = this.box.scrollTop
    const previousCount = this.count
    const followingTail = this.start === Math.max(0, previousCount - MESSAGE_HISTORY_BATCH)
    this.start = same && !followingTail && options.messages.length >= previousCount
      ? this.start
      : Math.max(0, options.messages.length - MESSAGE_HISTORY_BATCH)
    this.sessionId = options.sessionId
    this.count = options.messages.length
    this.options = options
    const fragment = document.createDocumentFragment()
    for (let i = this.start; i < this.count; i++) fragment.appendChild(options.render(options.messages[i], i))
    if (options.tail) fragment.appendChild(options.tail)
    this.box.replaceChildren(fragment)
    this.updateEarlier()
    this.placeMarker()
    if (!same || atBottom || this.count > previousCount) this.box.scrollTop = this.box.scrollHeight
    else {
      this.box.scrollTop = previousTop
      this.restoreAnchor(anchor)
    }
  }

  private cancelPending(): void {
    if (this.pending !== null) clearTimeout(this.pending)
    this.pending = null
  }

  private updateEarlier(): void {
    if (this.start === 0) { this.earlier.remove(); return }
    this.earlier.textContent = `Show earlier messages (${this.start})`
    if (this.box.firstElementChild !== this.earlier) this.box.prepend(this.earlier)
  }

  private placeMarker(): void {
    const marker = this.options?.marker
    if (!marker) return
    if (marker.after <= this.start) {
      const first = this.box.querySelector(':scope > [data-msg-index]')
      if (first) this.box.insertBefore(marker.element, first)
    } else {
      const preceding = this.box.querySelector(`:scope > [data-msg-index="${marker.after - 1}"]`)
      preceding?.after(marker.element)
    }
  }

  private anchor(): { index: string; top: number } | null {
    const top = this.box.getBoundingClientRect().top
    for (const element of this.box.querySelectorAll<HTMLElement>(':scope > [data-msg-index]')) {
      const rect = element.getBoundingClientRect()
      if (rect.bottom > top) return { index: element.dataset.msgIndex!, top: rect.top }
    }
    return null
  }

  private restoreAnchor(anchor: { index: string; top: number } | null): void {
    if (!anchor) return
    const element = this.box.querySelector<HTMLElement>(`:scope > [data-msg-index="${anchor.index}"]`)
    if (element) this.box.scrollTop += element.getBoundingClientRect().top - anchor.top
  }

  private loadOlder(): void {
    const options = this.options
    if (!options || this.start === 0) return
    const anchor = this.anchor()
    const focused = document.activeElement === this.earlier
    const end = this.start
    this.start = Math.max(0, end - MESSAGE_HISTORY_BATCH)
    const first = this.box.querySelector(':scope > [data-msg-index]')
    const fragment = document.createDocumentFragment()
    for (let i = this.start; i < end; i++) fragment.appendChild(options.render(options.messages[i], i))
    this.box.insertBefore(fragment, first)
    this.updateEarlier()
    this.placeMarker()
    this.restoreAnchor(anchor)
    if (focused && !this.earlier.isConnected) {
      const element = this.box.querySelector<HTMLElement>(`:scope > [data-msg-index="${anchor?.index ?? this.start}"]`)
      if (element) { element.tabIndex = -1; element.focus({ preventScroll: true }) }
    }
  }
}
