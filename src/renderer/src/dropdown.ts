/* ============================================================
   Purr - row 34 (B): the reusable dropdown. Every native <select>
   of the settings popover and the setup modal goes through
   createDropdown, so the menu is positioned fixed against the
   viewport and is never clipped by the scrolling settings
   popover (#settingsPop overflow-y:auto, row 32). Built on the
   existing .dd/.dd-btn/.dd-menu styles and the .mm-item option
   rows: no new class, color or font.

   Contract (README row 34 B):
   - createDropdown({ id, ariaLabel, options: {value,label}[],
     value, onChange }) returns the root element carrying a
     `value` get/set;
   - the root keeps the id the native select had (#setEndpointKind,
     #setMcpTransport, #setupCustomKind) and fires a bubbling
     'change' event on a user choice, so the existing listeners
     keep working;
   - the value SETTER fires nothing (native <select> semantics:
     assigning .value never fires an event); the code that sets
     .value and dispatches change itself keeps working exactly
     once;
   - click toggles; Arrow Up/Down, Home, End navigate, Enter/Space
     choose; Escape closes and returns focus to the button; Tab
     closes; typing a letter jumps to (and selects) the first
     option whose label starts with it; a click outside closes;
     only one dropdown is open at a time;
   - the menu opens downward by default and flips upward when
     there is no room below, clamped inside the viewport; it
     closes on any scroll (capture: the settings popover scrolls)
     or on window resize.

   Row 44 (portal): a `backdrop-filter` (or `transform`) on any
   ancestor makes THAT ancestor the containing block of
   position:fixed descendants, so a fixed menu placed against the
   viewport landed at composer-relative coordinates, out of view
   (the composer's .composer has backdrop-filter; the same class
   of bug as row 34 review F3). While open, the menu is moved to
   a single overlay layer directly under document.body and
   positioned there against the viewport; on close it goes back
   to its root. It keeps its id (the button carries
   aria-controls pointing to it), the ARIA wiring, the keyboard
   handling, the outside-click close (a click inside the
   portaled menu, its padding included, counts as inside), the
   scroll/resize close and the one-open-at-a-time rule. No
   caller of createDropdown changes.
   ============================================================ */

export interface DropdownOption {
  value: string
  label: string
}

export interface DropdownSpec {
  id?: string
  ariaLabel: string
  options: DropdownOption[]
  value?: string
  onChange?: (value: string) => void
}

/** The root element: a .dd div carrying the `value` get/set of a native select. */
export type DropdownRoot = HTMLElement & { value: string }

/** The one dropdown open at a time (a stale entry - the root was re-rendered
    away - is closed on the next open, which also drops its listeners). */
let current: { root: DropdownRoot; close: () => void } | null = null
let seq = 0

/** Row 44: the single overlay layer the open menu is portaled into, directly
    under document.body. A container with backdrop-filter or transform becomes
    the containing block of position:fixed descendants, so a menu left inside
    its root is placed against THAT container, not the viewport. The layer is
    pointer-events:none (the open menu re-enables its own via .dd-menu.open)
    and sits above every overlay of the app (the settings modal backdrop is
    z-index 50) and below the toasts (z-index 90), inline styles only: no new
    class, color or font (frozen visual language). */
let overlay: HTMLElement | null = null
function portalLayer(): HTMLElement {
  if (!overlay || !overlay.isConnected) {
    overlay = document.createElement('div')
    overlay.id = 'ddPortalLayer'
    overlay.style.position = 'fixed'
    overlay.style.top = '0px'
    overlay.style.left = '0px'
    overlay.style.width = '100%'
    overlay.style.height = '0px'
    overlay.style.pointerEvents = 'none'
    overlay.style.zIndex = '60'
    document.body.appendChild(overlay)
  }
  return overlay
}

/** Row 56 part 4: the row 44 portal rule for menus that are not built by
    createDropdown - the sidebar footer's model picker (#modelPop) and
    reasoning menu (#reasonMenu). Inside the sidebar they were clipped by
    aside.left (overflow:hidden) and drawn under the chat pane. While open
    the element moves to the same overlay layer under document.body (z-index
    60, above every pane), positioned against the viewport: ABOVE the anchor
    (it opens upward; downward only when the space above cannot hold it),
    clamped inside the window. Its id, listeners and classes stay, so the
    callers' contains() checks keep working. width: a fixed pixel width
    (the picker keeps its sidebar width), else the element's own. The
    returned function puts the element back where it was and drops the
    resize listener; it is safe to call twice. Inline styles only (frozen
    visual language). */
export function portalFloat(el: HTMLElement, anchor: HTMLElement, opts: { width?: number; left?: number } = {}): () => void {
  const home = el.parentNode
  const next = el.nextSibling
  portalLayer().appendChild(el)
  el.style.position = 'fixed'
  el.style.right = 'auto'
  el.style.bottom = 'auto'
  el.style.pointerEvents = 'auto'
  // a hidden test window may freeze the animation timeline; the open state
  // must be visible at once (the row 44 createDropdown precedent)
  el.style.transition = 'none'
  el.style.animation = 'none'
  el.style.opacity = '1'
  el.style.transform = 'none'
  if (opts.width !== undefined) el.style.width = `${Math.round(opts.width)}px`
  const place = (): void => {
    const r = anchor.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const maxH = Math.max(80, vh - 16)
    el.style.maxHeight = `${maxH}px`
    el.style.overflowY = 'auto'
    const mh = Math.min(el.offsetHeight, maxH)
    const mw = el.offsetWidth
    // upward by default (the anchor sits in the sidebar footer); downward
    // only when the space above cannot hold the menu and below can
    const spaceAbove = r.top - 6 - 8
    let top = spaceAbove >= mh || r.bottom + 6 + mh > vh - 8 ? r.top - 6 - mh : r.bottom + 6
    top = Math.max(8, Math.min(top, vh - mh - 8))
    let left = opts.left ?? r.left
    if (left + mw > vw - 8) left = vw - 8 - mw
    left = Math.max(8, left)
    el.style.top = `${Math.round(top)}px`
    el.style.left = `${Math.round(left)}px`
  }
  place()
  window.addEventListener('resize', place)
  let done = false
  return () => {
    if (done) return
    done = true
    window.removeEventListener('resize', place)
    if (home) home.insertBefore(el, next && next.parentNode === home ? next : null)
    for (const k of ['position', 'top', 'left', 'right', 'bottom', 'width', 'maxHeight', 'overflowY', 'pointerEvents', 'transition', 'animation', 'opacity', 'transform'] as const) {
      el.style[k] = ''
    }
    if (overlay && overlay.childNodes.length === 0) {
      overlay.remove()
      overlay = null
    }
  }
}

export function createDropdown(spec: DropdownSpec): DropdownRoot {
  seq += 1
  // the `value` get/set is defined below with Object.defineProperty; the cast
  // bridges the type until then (the element really carries it by the time
  // createDropdown returns)
  const root = document.createElement('div') as unknown as DropdownRoot
  root.className = 'dd'
  if (spec.id) root.id = spec.id

  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'dd-btn'
  button.setAttribute('aria-haspopup', 'listbox')
  button.setAttribute('aria-expanded', 'false')
  // row 44 (decis de Claude): the menu gets a stable id and the button
  // aria-controls pointing to it - the open menu lives in the portal layer,
  // not under the root, so tests (and anyone else) find it through this
  const menuId = `${spec.id ?? 'dd'}-menu-${seq}`
  button.setAttribute('aria-controls', menuId)
  if (spec.ariaLabel) button.setAttribute('aria-label', spec.ariaLabel)
  const labelSpan = document.createElement('span')
  button.appendChild(labelSpan)
  const svgNS = 'http://www.w3.org/2000/svg'
  const chev = document.createElementNS(svgNS, 'svg')
  chev.setAttribute('viewBox', '0 0 24 24')
  chev.setAttribute('fill', 'none')
  chev.setAttribute('stroke', 'currentColor')
  chev.setAttribute('stroke-width', '2')
  const chevPath = document.createElementNS(svgNS, 'path')
  chevPath.setAttribute('d', 'm18 15-6-6-6 6')
  chev.appendChild(chevPath)
  button.appendChild(chev)
  root.appendChild(button)

  const menu = document.createElement('div')
  menu.className = 'dd-menu'
  menu.id = menuId
  menu.setAttribute('role', 'listbox')
  // the closed menu never takes part in the layout: the settings popover's
  // fit rules (row 31) measure every visible descendant, and a 252px-wide
  // absolute menu anchored in a narrow form row would count as an offender
  menu.style.display = 'none'
  const items: HTMLElement[] = spec.options.map((opt, i) => {
    const item = document.createElement('button')
    item.type = 'button'
    item.className = 'mm-item'
    item.setAttribute('role', 'option')
    item.id = `${spec.id ?? 'dd'}-opt-${seq}-${i}`
    item.textContent = opt.label
    item.setAttribute('aria-selected', 'false')
    item.addEventListener('click', () => { choose(i) })
    menu.appendChild(item)
    return item
  })
  root.appendChild(menu)

  let value = ''
  let active = -1
  let isOpen = false
  let scrollers: HTMLElement[] = []

  /** The scrollable ancestors of the root: a scroll on one of them (the
      settings popover, overflow-y:auto, row 32) moves the button the menu was
      positioned against. A scroll event fired on an element does not reach a
      window-level listener (verified in the row-34 test run), so each one is
      listened to directly while the menu is open. */
  function scrollableAncestors(): HTMLElement[] {
    const out: HTMLElement[] = []
    let el: HTMLElement | null = root.parentElement
    while (el && el !== document.body) {
      const cs = getComputedStyle(el)
      if (cs.overflowY === 'auto' || cs.overflowY === 'scroll' || cs.overflowX === 'auto' || cs.overflowX === 'scroll'
        || cs.overflow === 'auto' || cs.overflow === 'scroll') out.push(el)
      el = el.parentElement
    }
    return out
  }

  function syncSelection(): void {
    const found = spec.options.find((o) => o.value === value)
    labelSpan.textContent = found ? found.label : ''
    items.forEach((item, i) => {
      item.setAttribute('aria-selected', String(spec.options[i]?.value === value))
    })
  }

  function setValue(v: string, fire: boolean): void {
    value = v
    syncSelection()
    if (fire) {
      root.dispatchEvent(new Event('change', { bubbles: true }))
      spec.onChange?.(value)
    }
  }

  function setActive(i: number): void {
    if (items.length === 0) return
    active = ((i % items.length) + items.length) % items.length
    items.forEach((item, j) => item.classList.toggle('active', j === active))
    button.setAttribute('aria-activedescendant', items[active]?.id ?? '')
  }

  function place(): void {
    // fixed against the viewport: the menu escapes the scrolling popover
    menu.style.position = 'fixed'
    menu.style.top = '0px'
    menu.style.left = '0px'
    // the closed-state CSS anchors bottom:calc(100% + 6px); with top set as
    // well, the over-constrained box would stretch to a sliver instead of
    // sizing to its options
    menu.style.bottom = 'auto'
    const r = button.getBoundingClientRect()
    const mh = menu.offsetHeight
    const mw = menu.offsetWidth
    // downward by default; upward when the space below cannot hold the menu
    const spaceBelow = window.innerHeight - r.bottom
    let top = spaceBelow >= mh + 12 ? r.bottom + 6 : r.top - mh - 6
    top = Math.max(8, Math.min(top, window.innerHeight - mh - 8))
    let left = r.left
    if (left + mw > window.innerWidth - 8) left = window.innerWidth - 8 - mw
    left = Math.max(8, left)
    menu.style.top = `${Math.round(top)}px`
    menu.style.left = `${Math.round(left)}px`
  }

  function onDocClick(ev: MouseEvent): void {
    // row 44: while open the menu sits in the portal layer, outside the
    // root, so a click inside it (an option, or the menu's own padding)
    // counts as inside too
    if (root.contains(ev.target as Node) || menu.contains(ev.target as Node)) return
    close()
  }

  function onScrollOrResize(): void {
    close()
  }

  function open(): void {
    if (isOpen) return
    // only one dropdown open at a time; closing a stale (detached) root is
    // what drops the listeners it added on open
    if (current && current.root !== root) current.close()
    current = { root, close }
    isOpen = true
    const idx = spec.options.findIndex((o) => o.value === value)
    menu.style.display = ''
    // row 44: the menu moves to the single overlay layer under body while
    // open, so place() positions it against the viewport even when an
    // ancestor carries backdrop-filter or transform
    portalLayer().appendChild(menu)
    place()
    menu.classList.add('open')
    // the open state must be visible immediately, in any environment: a
    // throttled or frozen animation timeline (a hidden test window) would
    // otherwise leave the menu at the base opacity 0, so the open change
    // carries no transition. The .open class still carries pointer-events
    // and the aria state.
    menu.style.transition = 'none'
    menu.style.opacity = '1'
    menu.style.transform = 'none'
    button.setAttribute('aria-expanded', 'true')
    setActive(idx >= 0 ? idx : 0)
    scrollers = scrollableAncestors()
    for (const s of scrollers) s.addEventListener('scroll', onScrollOrResize)
    // capture phase (row 44 review F2): the composer's other controls
    // (#btnMode, #btnReason, #btnThink, #modelPill, ...) stop the click's
    // propagation, so a bubbling listener never heard them and the portaled
    // menu stayed open over the menu they opened
    document.addEventListener('click', onDocClick, true)
    window.addEventListener('scroll', onScrollOrResize, true)
    window.addEventListener('resize', onScrollOrResize)
  }

  function close(refocus = false): void {
    if (!isOpen) return
    isOpen = false
    menu.classList.remove('open')
    // row 44: the menu goes back to its root (its original place, after the
    // button) and the portal layer goes away with it (one open at a time)
    root.appendChild(menu)
    if (overlay && overlay.childNodes.length === 0) {
      overlay.remove()
      overlay = null
    }
    menu.style.position = ''
    menu.style.top = ''
    menu.style.left = ''
    menu.style.bottom = ''
    menu.style.transition = ''
    menu.style.opacity = ''
    menu.style.transform = ''
    menu.style.display = 'none'
    button.setAttribute('aria-expanded', 'false')
    button.removeAttribute('aria-activedescendant')
    items.forEach((item) => item.classList.remove('active'))
    for (const s of scrollers) s.removeEventListener('scroll', onScrollOrResize)
    scrollers = []
    document.removeEventListener('click', onDocClick, true)
    window.removeEventListener('scroll', onScrollOrResize, true)
    window.removeEventListener('resize', onScrollOrResize)
    if (current && current.root === root) current = null
    if (refocus) button.focus()
  }

  function choose(i: number): void {
    const opt = spec.options[i]
    if (!opt) return
    close()
    setValue(opt.value, true)
    button.focus()
  }

  /** A printable letter jumps to (and selects) the first option whose label
      starts with it, case-insensitively. */
  function typeahead(ch: string): void {
    const lower = ch.toLowerCase()
    const idx = spec.options.findIndex((o) => o.label.toLowerCase().startsWith(lower))
    if (idx >= 0) choose(idx)
  }

  button.addEventListener('click', () => {
    if (isOpen) close()
    else open()
  })

  button.addEventListener('keydown', (ev: KeyboardEvent) => {
    if (!isOpen) {
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault()
        open()
        if (ev.key === 'ArrowUp') setActive(active - 1)
      }
      return
    }
    switch (ev.key) {
      case 'ArrowDown': ev.preventDefault(); setActive(active + 1); break
      case 'ArrowUp': ev.preventDefault(); setActive(active - 1); break
      case 'Home': ev.preventDefault(); setActive(0); break
      case 'End': ev.preventDefault(); setActive(items.length - 1); break
      case 'Enter':
      case ' ':
        // preventDefault also cancels the native button activation (click),
        // which would otherwise toggle the menu back open
        ev.preventDefault()
        choose(active >= 0 ? active : 0)
        break
      case 'Escape':
        // the Escape belongs to the open menu, like a native select's popup:
        // it must not reach the document-level Escape handlers (the setup
        // modal closes itself on Escape, setupView.ts)
        ev.preventDefault()
        ev.stopPropagation()
        close(true)
        break
      case 'Tab':
        close() // the default move happens: focus leaves the dropdown
        break
      default:
        if (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey) typeahead(ev.key)
    }
  })

  // the `value` get/set of a native select; the setter fires nothing
  Object.defineProperty(root, 'value', {
    configurable: true,
    enumerable: true,
    get: () => value,
    set: (v: string) => { setValue(v, false) },
  })

  setValue(spec.value ?? '', false)
  return root
}