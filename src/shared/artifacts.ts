/**
 * Row 24 (extensions design §2.3): canvas artifacts. Pure module: it imports
 * nothing from node/electron (the src/shared/types.ts rule), so it is safe
 * for the renderer, for main and for the Node unit tests (test-extensions
 * X3-X4 import it directly through the .ts resolution hook).
 *
 * An artifact is a titled block of model-produced content (html, svg,
 * markdown or code) recognised from a ```artifact <kind> <title> fence in
 * a chat answer. The same title in the same session becomes a new version;
 * at most ARTIFACT_MAX_VERSIONS versions are kept, the oldest dropped. One
 * version is capped at ARTIFACT_MAX_BYTES; an over-size fence never becomes
 * an artifact (the renderer keeps it a code block and toasts).
 */

export type ArtifactKind = 'html' | 'svg' | 'markdown' | 'code'

export interface ArtifactVersion {
  n: number
  content: string
  createdAt: number
  msgId: string
}

export interface Artifact {
  /** 'art-' + randomUUID: never derived from the title (the title is editable) */
  id: string
  sessionId: string
  /** <= ARTIFACT_TITLE_MAX_CHARS chars (parseArtifactFence cuts it there) */
  title: string
  kind: ArtifactKind
  /** for 'code' only ('artifact code:ts api.ts' -> lang 'ts') */
  lang?: string
  /** max ARTIFACT_MAX_VERSIONS entries, oldest dropped */
  versions: ArtifactVersion[]
}

export const ARTIFACT_MAX_BYTES = 512 * 1024
export const ARTIFACT_MAX_VERSIONS = 20
export const ARTIFACT_TITLE_MAX_CHARS = 80
/** the fence keyword: ```artifact <kind> <title> */
export const ARTIFACT_FENCE_KEYWORD = 'artifact'

/** The kinds parseArtifactFence accepts, in the fence's own order. */
const ARTIFACT_KINDS: ArtifactKind[] = ['html', 'svg', 'markdown', 'code']

/** UTF-8 byte length of a string (TextEncoder is global in Node and browsers). */
export function artifactByteLength(content: string): number {
  return new TextEncoder().encode(content).length
}

/** 'art-' + a randomUUID; a Math.random v4 shape when crypto.randomUUID is absent. */
export function newArtifactId(): string {
  const c: Crypto | undefined = globalThis.crypto
  const uuid = typeof c?.randomUUID === 'function' ? c.randomUUID() : fallbackUuid()
  return 'art-' + uuid
}

function fallbackUuid(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0
    return (ch === 'x' ? r : (r & 0x3) | 0x8).toString(16)
  })
}

/**
 * Parses the info string of a fence line: everything after the opening
 * backticks, e.g. 'artifact html Landing page' or 'artifact code:ts api.ts'.
 * The first word must be the keyword (case-insensitive); the second is the
 * kind ('html' | 'svg' | 'markdown' | 'code' | 'code:<lang>', kind matching
 * case-insensitive); the rest is the title, trimmed and cut at
 * ARTIFACT_TITLE_MAX_CHARS. Anything else - a wrong keyword, an unknown or
 * empty kind, an empty 'code:' language, a missing title - is null, and the
 * caller degrades the fence to a plain code block.
 */
export function parseArtifactFence(info: string): { kind: ArtifactKind; lang?: string; title: string } | null {
  if (typeof info !== 'string') return null
  const m = /^(\S+)\s+(\S+)(?:\s+([\s\S]*))?$/.exec(info.trim())
  if (!m) return null
  const [, keyword, rawKindSpec, rawTitle] = m
  if (keyword.toLowerCase() !== ARTIFACT_FENCE_KEYWORD) return null
  const kindSpec = rawKindSpec.toLowerCase()
  let kind: ArtifactKind | null = null
  let lang: string | undefined
  if (ARTIFACT_KINDS.includes(kindSpec as ArtifactKind)) {
    kind = kindSpec as ArtifactKind
  } else if (kindSpec.startsWith('code:')) {
    lang = kindSpec.slice('code:'.length)
    if (!lang) return null
    kind = 'code'
  }
  if (kind === null) return null
  const title = stripReferenceTitle((rawTitle ?? '').trim())
  if (!title) return null
  const cut = title.length > ARTIFACT_TITLE_MAX_CHARS ? title.slice(0, ARTIFACT_TITLE_MAX_CHARS) : title
  return lang === undefined ? { kind, title: cut } : { kind, lang, title: cut }
}

/**
 * Row 64 part 3 (bug): a fence title that is a copied history reference line
 * ('"Blue Screen Windows - dosar A4" v2, 12.4k chars', the whole
 * '[artifact svg "..."]' line, or the new '(artifact reference: ...)' form)
 * must not become the artifact's title. Strips the reference decorations:
 * a leading '[artifact <kind> ' / '(artifact reference: <kind> ', a trailing
 * ' vN, X.Xk chars' / ', version N, X.Xk characters - not a source)' part and
 * one layer of surrounding quotes. Pure.
 */
export function stripReferenceTitle(title: string): string {
  let t = String(title ?? '').trim()
  if (t.startsWith('[artifact ')) {
    t = t.replace(/^\[artifact\s+\S+\s+/, '').replace(/\]\s*$/, '')
  } else if (/^\(?\s*artifact reference:/.test(t)) {
    t = t.replace(/^\(?\s*artifact reference:\s+\S+\s+/, '').replace(/\)\s*$/, '')
  }
  // the old tail: ' v2, 12.4k chars' (an optional closing ']' was removed above),
  // also when the whole title IS the tail
  t = t.replace(/^\s*v\d+\s*,\s*(?:incomplete\s*,\s*)?[\d.]+\s*k?\s*chars\s*$/, '')
  t = t.replace(/\s+v\d+\s*,\s*(?:incomplete\s*,\s*)?[\d.]+\s*k?\s*chars\s*$/, '')
  // the new tail: ', version 3, 6.2k characters' with the '- not a source' part
  t = t.replace(/\s*,\s*version\s+\d+\s*,\s*(?:incomplete\s*,\s*)?[\d.]+\s*k?\s*characters?\s*(?:-\s*not a source\s*)?$/, '')
  // one layer of surrounding quotes
  const q = /^"([\s\S]*)"$/.exec(t) ?? /^'([\s\S]*)'$/.exec(t)
  if (q) t = q[1]
  return t.trim()
}

/** The artifact with this exact title in the list, or null. */
export function findArtifactByTitle(list: Artifact[], title: string): Artifact | null {
  return list.find((a) => a.title === title) ?? null
}

export interface UpsertArtifactInput {
  sessionId: string
  title: string
  kind: ArtifactKind
  lang?: string
  content: string
  msgId: string
  now?: number
}

export interface UpsertArtifactResult {
  /** true when the content is over ARTIFACT_MAX_BYTES: nothing was stored */
  tooLarge: boolean
  /** the artifact the version belongs to (null only together with tooLarge) */
  artifact: Artifact | null
  /** the stored version (null only together with tooLarge) */
  version: ArtifactVersion | null
}

/**
 * Upserts one artifact fence into a session's artifact list (mutated in
 * place, the renderer holds the same array): the artifact with the same
 * title gets a new version (n = last n + 1, starting at 1), the list keeps
 * at most ARTIFACT_MAX_VERSIONS versions with the oldest dropped, and a
 * title not seen yet creates the artifact ('art-' + randomUUID). Content
 * over ARTIFACT_MAX_BYTES is refused: tooLarge true, nothing stored. The
 * first artifact's kind and lang stand when a later fence reuses the title.
 */
export function upsertArtifactVersion(list: Artifact[], input: UpsertArtifactInput): UpsertArtifactResult {
  if (artifactByteLength(input.content) > ARTIFACT_MAX_BYTES) {
    return { tooLarge: true, artifact: null, version: null }
  }
  let artifact = findArtifactByTitle(list, input.title)
  if (!artifact) {
    artifact = {
      id: newArtifactId(),
      sessionId: input.sessionId,
      title: input.title,
      kind: input.kind,
      ...(input.lang !== undefined ? { lang: input.lang } : {}),
      versions: [],
    }
    list.push(artifact)
  }
  const last = artifact.versions[artifact.versions.length - 1]
  const version: ArtifactVersion = {
    n: (last?.n ?? 0) + 1,
    content: input.content,
    createdAt: input.now ?? Date.now(),
    msgId: input.msgId,
  }
  artifact.versions.push(version)
  while (artifact.versions.length > ARTIFACT_MAX_VERSIONS) artifact.versions.shift()
  return { tooLarge: false, artifact, version }
}
/* ---------------- row 58 part 1: artifact fences in history ---------------- */

/** The ' [...truncated]' marker of shared/truncate.ts, without the leading
    space: an artifact body that carries it was copied from a cut history
    message and is broken (row 58 part 1 d). Kept as a literal here so this
    module stays import-free; test-continuity pins it to TRUNCATION_MARKER. */
export const ARTIFACT_TRUNCATION_MARK = '[...truncated]'

/** One ```artifact fence found in a text (scanArtifactFences). */
export interface ArtifactFenceSpan {
  /** the fence's kind, lang and title (parseArtifactFence) */
  meta: { kind: ArtifactKind; lang?: string; title: string }
  /** the body between the fence lines (to the end of the text when unclosed) */
  content: string
  /** false: the text ended before a closing fence */
  closed: boolean
  /** the body carries ARTIFACT_TRUNCATION_MARK (copied from a cut history) */
  truncated: boolean
  /** index of the opening fence line */
  startLine: number
  /** index of the closing fence line (the last line when unclosed) */
  endLine: number
}

/** True when the fence is unusable as a source: unclosed or carrying the
    truncation marker. Such a fence never becomes a canvas version and is
    never sent as the full source of an artifact. */
export function isIncompleteArtifact(f: { closed: boolean; truncated: boolean }): boolean {
  return !f.closed || f.truncated
}

/**
 * The ```artifact fences of a text, in order, with the same fence rules as
 * the renderer's parseRichBlocks (up to 3 leading spaces, a closing line of
 * at least as many backticks and nothing else). Any other fence is skipped
 * whole, so an artifact fence quoted inside a code block is not one. An
 * artifact fence with no closing line runs to the end of the text (closed
 * false). Pure.
 */
export function scanArtifactFences(text: string): ArtifactFenceSpan[] {
  const lines = String(text ?? '').split(/\r\n|\r|\n/)
  const out: ArtifactFenceSpan[] = []
  let i = 0
  while (i < lines.length) {
    const open = /^ {0,3}(`{3,})(.*)$/.exec(lines[i])
    if (!open) { i++; continue }
    const ticks = open[1].length
    const info = open[2].trim()
    let close = -1
    for (let j = i + 1; j < lines.length; j++) {
      const m = /^ {0,3}(`{3,})\s*$/.exec(lines[j])
      if (m && m[1].length >= ticks) { close = j; break }
    }
    const meta = info.split(/\s+/)[0].toLowerCase() === ARTIFACT_FENCE_KEYWORD ? parseArtifactFence(info) : null
    if (meta) {
      const body = lines.slice(i + 1, close < 0 ? lines.length : close).join('\n')
      out.push({
        meta,
        content: body,
        closed: close >= 0,
        truncated: body.includes(ARTIFACT_TRUNCATION_MARK),
        startLine: i,
        endLine: close < 0 ? lines.length - 1 : close,
      })
    }
    if (close < 0) break // an unclosed fence (any kind) runs to the end
    i = close + 1
  }
  return out
}

/** '6.2k chars' / '840 chars': the size part of a reference line. */
export function artifactSizeText(chars: number): string {
  return chars >= 1000 ? `${(chars / 1000).toFixed(1)}k chars` : `${chars} chars`
}

/** The short line an artifact body becomes in the history (row 58 part 1 b).
    Row 64 part 3 made it unmistakable so a model never copies it as a title:
    '(artifact reference: svg "Title", version 3, 6.2k characters - not a
    source)'; 'incomplete' is named when the fence was unclosed or carried the
    truncation marker; the version is left out when unknown. */
export function artifactReferenceLine(
  meta: { kind: ArtifactKind; lang?: string; title: string },
  chars: number,
  version?: number,
  incomplete = false,
): string {
  const kind = meta.kind === 'code' && meta.lang ? `code:${meta.lang}` : meta.kind
  const v = typeof version === 'number' && version > 0 ? `version ${version}, ` : ''
  const size = artifactSizeText(chars).replace(/\bchars\b/, 'characters')
  return `(artifact reference: ${kind} "${meta.title.replace(/"/g, "'")}", ${v}${incomplete ? 'incomplete, ' : ''}${size} - not a source)`
}
