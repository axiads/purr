/* ============================================================
   Row 43 (explorer-editor) part 5: the file-type icons, OUR OWN
   small inline SVGs drawn in this repo (no icon library, zero
   dependencies). ONE mapping table: fileIcon(name) decides the
   family + the badge text + the colour variable; fileIconSvg()
   draws it. Colours come ONLY from the existing CSS variables
   (the frozen visual language): JS/JSON --warn, TS/TSX
   --accent, HTML/Astro/CSS --bad, Markdown/text --text-2,
   images --ok. Row 45 part 10 colours the grey families: the
   folder glyphs take --accent (the "--accent-ish" variable the
   row names), config gears --warn, locks --ok and the generic
   page --text-2 - recorded in the run's QUESTIONS.md.
   Pure module: no DOM at import time, so scripts/test-explorer.mjs
   unit-tests the mapping on a list of names.
   ============================================================ */

export type FileIconFamily =
  | 'badge'       // text badge: JS, TS, JSX, TSX, PHP, PY, GO, RS, SH
  | 'braces'      // {} - JSON
  | 'hash'        // # - CSS
  | 'tags'        // <> - HTML / Vue / Svelte / XML
  | 'astro'       // row 56 part 10: Astro's own peak glyph
  | 'mdown'       // M-down - Markdown
  | 'gear'        // config: .env, *.config.*, tsconfig*.json, package.json
  | 'picture'     // images
  | 'lock'        // lock files
  | 'page'        // generic file
  | 'folder'      // closed folder glyph
  | 'folder-open' // open folder glyph
  | 'chat'        // row 46 part 4: the General group's speech bubbles
  | 'route'       // owner 2026-12-18: the Trajectory tab's path glyph

export interface FileIcon {
  family: FileIconFamily
  /** the badge / glyph text when the family draws one */
  text?: string
  /** the CSS variable the icon is drawn in (existing ones only) */
  colorVar: string
  /** JSX/TSX carry the small atom mark */
  atom?: boolean
}

/** The lock-file names the lock family claims (row: "lock for
    lock-files"); anything ending in .lock too. */
const LOCK_NAMES = [
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'cargo.lock',
  'composer.lock', 'poetry.lock', 'gemfile.lock', 'go.sum',
]

/**
 * The ONE mapping (row part 5). Name patterns win over extensions:
 * package.json is a gear, not {}; tsconfig*.json is a gear; a
 * package-lock.json is a lock, not braces.
 */
export function fileIcon(name: string): FileIcon {
  const lower = typeof name === 'string' ? name.toLowerCase() : ''
  const dot = lower.lastIndexOf('.')
  const ext = dot >= 0 && dot < lower.length - 1 ? lower.slice(dot + 1) : ''
  // config files (.env, *.config.*, tsconfig*.json, package.json)
  if (
    lower === 'package.json' ||
    lower.startsWith('.env') ||
    /^tsconfig[^/]*\.json$/.test(lower) ||
    /\.config\.[a-z0-9]+$/.test(lower)
  ) {
    return { family: 'gear', colorVar: '--warn' }
  }
  // lock files
  if (lower.endsWith('.lock') || LOCK_NAMES.includes(lower)) {
    return { family: 'lock', colorVar: '--ok' }
  }
  switch (ext) {
    case 'js': case 'mjs': case 'cjs':
      return { family: 'badge', text: 'JS', colorVar: '--warn' }
    case 'ts':
      return { family: 'badge', text: 'TS', colorVar: '--accent' }
    case 'jsx':
      return { family: 'badge', text: 'JSX', colorVar: '--accent', atom: true }
    case 'tsx':
      return { family: 'badge', text: 'TSX', colorVar: '--accent', atom: true }
    case 'php':
      return { family: 'badge', text: 'PHP', colorVar: '--text-2' }
    case 'py':
      return { family: 'badge', text: 'PY', colorVar: '--text-2' }
    case 'go':
      return { family: 'badge', text: 'GO', colorVar: '--text-2' }
    case 'rs':
      return { family: 'badge', text: 'RS', colorVar: '--text-2' }
    case 'sh': case 'bash': case 'zsh':
      return { family: 'badge', text: 'SH', colorVar: '--text-2' }
    case 'json':
      return { family: 'braces', text: '{}', colorVar: '--warn' }
    case 'css': case 'scss': case 'less':
      return { family: 'hash', text: '#', colorVar: '--bad' }
    case 'html': case 'htm': case 'xml': case 'vue': case 'svelte':
      return { family: 'tags', text: '<>', colorVar: '--bad' }
    // row 56 part 10: Astro gets its own glyph (the peak), recognisable at
    // 16px; an SVG file is an image (favicon.svg), not markup
    case 'astro':
      return { family: 'astro', colorVar: '--bad' }
    case 'svg':
      return { family: 'picture', colorVar: '--ok' }
    case 'md': case 'markdown':
      return { family: 'mdown', text: 'M\u2193', colorVar: '--text-2' }
    case 'png': case 'jpg': case 'jpeg': case 'gif': case 'webp': case 'bmp': case 'ico': case 'avif':
      return { family: 'picture', colorVar: '--ok' }
    default:
      return { family: 'page', colorVar: '--text-2' }
  }
}

/** The folder glyphs (row part 5: "folder closed/open glyphs"; row 45
    part 10: coloured with the accent variable, not grey). */
export function folderIcon(open: boolean): FileIcon {
  return { family: open ? 'folder-open' : 'folder', colorVar: '--accent' }
}

/**
 * Row 46 part 4: the General group's icon - two overlapping speech bubbles,
 * the SAME 16-unit viewBox and the SAME 1.05 stroke as the folder glyph.
 * Owner 2026-12-17: it takes the SAME colour as the folder glyph (--accent,
 * row 45 part 10), replacing row 46 part 4's muted --text-3: both sidebar
 * group heads read alike. The sidebar project heads take the folder glyph
 * and its colour from folderIcon() above, so row 45 part 10's Explorer
 * folder colour reaches them at merge unchanged.
 */
export function chatBubbleIcon(): FileIcon {
  return { family: 'chat', colorVar: '--accent' }
}

/* ---------------- the SVG drawing ---------------- */

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** Font size of a badge/glyph text so 2-4 characters fit the 16px box. */
function glyphFontSize(text: string): number {
  if (text.length <= 1) return 9
  if (text.length === 2) return 7.2
  if (text.length === 3) return 5.8
  return 4.8
}

function textGlyph(text: string, extraStyle = ''): string {
  const fs = glyphFontSize(text)
  const y = (8 + fs * 0.36).toFixed(2)
  return `<text x="8" y="${y}" text-anchor="middle" style="font-family:var(--mono);font-size:${fs}px;font-weight:700;${extraStyle}" fill="currentColor">${esc(text)}</text>`
}

function iconBody(icon: FileIcon): string {
  switch (icon.family) {
    case 'badge': {
      const rect = '<rect x="0.7" y="2.9" width="14.6" height="10.2" rx="2.6" fill="none" stroke="currentColor" stroke-width="1.1"/>'
      const atom = icon.atom
        ? '<circle cx="12.9" cy="3.1" r="0.85" fill="currentColor"/><ellipse cx="12.9" cy="3.1" rx="2.3" ry="0.9" fill="none" stroke="currentColor" stroke-width="0.65"/>'
        : ''
      return rect + textGlyph(icon.text ?? '', icon.text && icon.text.length >= 3 ? 'letter-spacing:-0.2px;' : '') + atom
    }
    // row 56 part 10: the glyph families are drawn as strokes that fill the
    // 16-unit box (the old 6.5px text marks read as ~6px specks next to the
    // folder glyphs); the badge text stays in icon.text for the mapping
    case 'braces':
      return '<path d="M6 2.3c-1.5 0-2 .7-2 2v1.8c0 1-.5 1.6-1.6 1.9 1.1.3 1.6.9 1.6 1.9v1.8c0 1.3.5 2 2 2M10 2.3c1.5 0 2 .7 2 2v1.8c0 1 .5 1.6 1.6 1.9-1.1.3-1.6.9-1.6 1.9v1.8c0 1.3-.5 2-2 2" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>'
    case 'hash':
      return '<path d="M6.4 2.4L5 13.6M11 2.4L9.6 13.6M2.6 5.9h11M2.2 10.1h11" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>'
    case 'tags':
      return '<path d="M5.2 4.3L1.6 8l3.6 3.7M10.8 4.3L14.4 8l-3.6 3.7" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>'
        + '<path d="M9.2 3.2L6.8 12.8" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/>'
    case 'mdown':
      return '<rect x="0.7" y="3.2" width="14.6" height="9.6" rx="2" fill="none" stroke="currentColor" stroke-width="1.1"/>'
        + '<path d="M3.1 10.4V5.6l2.1 2.5 2.1-2.5v4.8M11.4 5.6v4.6M9.6 8.5l1.8 1.9 1.8-1.9" fill="none" stroke="currentColor" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round"/>'
    case 'astro':
      return '<path d="M6.1 1.9h3.8l3.6 9.9c-1.5-.8-3.4-1.2-5.5-1.2s-4 .4-5.5 1.2z" fill="none" stroke="currentColor" stroke-width="1.15" stroke-linejoin="round"/>'
        + '<path d="M5.9 12.4c0 1.2.9 2 2.1 2s2.1-.8 2.1-2c-.6.3-1.3.4-2.1.4s-1.5-.1-2.1-.4z" fill="currentColor"/>'
    case 'gear': {
      const teeth: string[] = []
      for (let i = 0; i < 8; i++) {
        const a = (Math.PI / 4) * i
        const x1 = (8 + Math.cos(a) * 3.7).toFixed(2)
        const y1 = (8 + Math.sin(a) * 3.7).toFixed(2)
        const x2 = (8 + Math.cos(a) * 5.3).toFixed(2)
        const y2 = (8 + Math.sin(a) * 5.3).toFixed(2)
        teeth.push(`M${x1} ${y1}L${x2} ${y2}`)
      }
      return '<circle cx="8" cy="8" r="2.5" fill="none" stroke="currentColor" stroke-width="1.2"/>'
        + '<circle cx="8" cy="8" r="0.9" fill="currentColor"/>'
        + `<path d="${teeth.join('')}" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" fill="none"/>`
    }
    case 'picture':
      return '<rect x="1.6" y="3" width="12.8" height="10" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.1"/>'
        + '<circle cx="5.3" cy="6.3" r="1.15" fill="currentColor"/>'
        + '<path d="M3 11.9L6.3 8.5L8.7 10.9L10.6 9L13 11.9" fill="none" stroke="currentColor" stroke-width="1.05" stroke-linejoin="round" stroke-linecap="round"/>'
    case 'lock':
      return '<rect x="4.1" y="7.1" width="7.8" height="6.4" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.15"/>'
        + '<path d="M5.9 7.1V5.3a2.1 2.1 0 0 1 4.2 0v1.8" fill="none" stroke="currentColor" stroke-width="1.15"/>'
        + '<circle cx="8" cy="9.9" r="0.95" fill="currentColor"/>'
    case 'page':
      return '<path d="M4 1.8h5.1L12.6 5v9.2H4z" fill="none" stroke="currentColor" stroke-width="1.05" stroke-linejoin="round"/>'
        + '<path d="M9.1 1.8V5h3.5" fill="none" stroke="currentColor" stroke-width="1.05"/>'
        + '<path d="M5.9 8.2h4.4M5.9 10.6h4.4" stroke="currentColor" stroke-width="1" stroke-linecap="round"/>'
    case 'folder':
      return '<path d="M1.8 4.6c0-.6.4-1 1-1h3.1l1.5 1.5h5.8c.6 0 1 .4 1 1v5.8c0 .6-.4 1-1 1H2.8c-.6 0-1-.4-1-1z" fill="none" stroke="currentColor" stroke-width="1.05" stroke-linejoin="round"/>'
    case 'folder-open':
      return '<path d="M1.8 4.4c0-.5.4-.9.9-.9h3.2l1.4 1.4h5.9c.5 0 .9.4.9.9v1.2H1.8z" fill="none" stroke="currentColor" stroke-width="1.05" stroke-linejoin="round"/>'
        + '<path d="M1.8 7h12.6l-1.6 5.3c-.1.4-.5.7-.9.7H3.7c-.4 0-.8-.3-.9-.7z" fill="none" stroke="currentColor" stroke-width="1.05" stroke-linejoin="round"/>'
    case 'chat':
      // row 46 part 4: two overlapping speech bubbles, folder-glyph stroke
      return '<path d="M1.8 3.9c0-.66.54-1.2 1.2-1.2h6c.66 0 1.2.54 1.2 1.2v2.6c0 .66-.54 1.2-1.2 1.2H6.3l-1.9 1.8V7.7H3c-.66 0-1.2-.54-1.2-1.2z" fill="none" stroke="currentColor" stroke-width="1.05" stroke-linejoin="round"/>'
        + '<path d="M6.9 7.9c0-.66.54-1.2 1.2-1.2h4.4c.66 0 1.2.54 1.2 1.2v2.6c0 .66-.54 1.2-1.2 1.2h-2.4l1.9 1.8v-1.8H8.1c-.66 0-1.2-.54-1.2-1.2z" fill="none" stroke="currentColor" stroke-width="1.05" stroke-linejoin="round"/>'
    case 'route':
      // owner 2026-12-18: a path between two stops, the Trajectory tab's glyph
      return '<circle cx="3.4" cy="12.6" r="1.6" fill="none" stroke="currentColor" stroke-width="1.1"/>'
        + '<circle cx="12.6" cy="3.4" r="1.6" fill="none" stroke="currentColor" stroke-width="1.1"/>'
        + '<path d="M4.6 11.4c1.9-.5 2.9-1.7 3.3-3.6.4-1.9 1.4-3.1 3.3-3.6" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/>'
    default:
      return ''
  }
}

/** The icon as an inline SVG string (our own drawing; the badge text
    is a fixed literal from the table, escaped anyway). */
export function fileIconSvg(icon: FileIcon, size = 16): string {
  return `<svg viewBox="0 0 16 16" width="${size}" height="${size}" style="color:var(${icon.colorVar});flex:none;" aria-hidden="true">${iconBody(icon)}</svg>`
}

/** Owner 2026-12-18: the same glyph drawn in the button's own colour
    (currentColor), for the right panel's tabs and the Choose-folder
    buttons, whose colour follows their state. */
export function plainIconSvg(icon: FileIcon, size = 14): string {
  return `<svg viewBox="0 0 16 16" width="${size}" height="${size}" style="flex:none;" aria-hidden="true">${iconBody(icon)}</svg>`
}

/** The tree's folder chevron (row part 1): points right closed, rotates
    down open, like the settings groups' .s-chev. */
export function treeChevronSvg(open: boolean): string {
  return `<svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true" style="flex:none;transition:transform .12s ease;${open ? 'transform:rotate(90deg);' : ''}"><path d="M6 3.5L10.5 8L6 12.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`
}