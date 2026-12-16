/* Refactor C2: the skill caps and name rules, the SKILL.md frontmatter reader and validateSkill (agentskills.io rules), moved verbatim from skills.ts. */
import { join } from 'node:path'

export const SKILLS_PROMPT_MAX_SKILLS = 20
export const SKILLS_PROMPT_MAX_CHARS = 2400
export const SKILL_BODY_MAX_CHARS = 16_000
export const SKILL_FILE_MAX_CHARS = 16_000
/** agentskills.io: the name is 1-64 chars, lowercase a-z, 0-9 and hyphens */
export const SKILL_NAME_MAX = 64
/** the settings cap of the disabledSkills list (addendum 3) */
export const DISABLED_SKILLS_MAX = 200
/** the file list of use_skill stays bounded (progressive disclosure) */
export const SKILL_LIST_MAX_FILES = 200
/** a file bigger than this (bytes) is never read by read_skill_file:
    the cap is SKILL_FILE_MAX_CHARS chars, and UTF-8 needs at most
    4 bytes per char, so 4x the cap plus slack bounds every readable file */
export const SKILL_READ_MAX_BYTES = SKILL_FILE_MAX_CHARS * 4 + 64

/** The agentskills.io name rule: 1-64 chars of [a-z0-9-], no leading
    or trailing hyphen, no double hyphen. Exported: the Settings
    normalizer (disabledSkills entries) checks names with it too. */
export function isValidSkillName(name: unknown): boolean {
  if (typeof name !== 'string') return false
  if (name.length < 1 || name.length > SKILL_NAME_MAX) return false
  if (!/^[a-z0-9-]+$/.test(name)) return false
  if (name.startsWith('-') || name.endsWith('-')) return false
  if (name.includes('--')) return false
  return true
}

/** The disabledSkills entry rule (addendum 3): `global:<name>` or
    `project:<name>`, the name checked with the skill name rule. */
export function isValidDisabledSkillEntry(entry: unknown): boolean {
  if (typeof entry !== 'string') return false
  const m = /^(global|project):(.+)$/.exec(entry)
  return m !== null && isValidSkillName(m[2])
}

/* ---------------- the minimal frontmatter reader (§3) ---------------- */

interface BlockScalar { style: '>' | '|' | '>-' | '|-'; indent: number; lines: string[] }

/**
 * The minimal YAML subset of §3: a '---' fenced block at the very
 * start of the text, `key: value` lines (values optionally quoted
 * with ' or "), `>` / `|` block scalars (with the optional - / +
 * chomping marker) and ONE level of `metadata:` map. Everything
 * else - no fence, an unterminated fence, a list item, a nested
 * map, a tab-indented line - makes the text invalid: null.
 * Returns the parsed fields and the body after the closing fence.
 */
export function parseSkillFrontmatter(text: string): { fields: Record<string, unknown>; body: string } | null {
  if (typeof text !== 'string') return null
  // a leading UTF-8 BOM is not part of the frontmatter (row 02 pattern)
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const lines = src.split('\n')
  // the fence must open on the very first line: '---' exactly
  if ((lines[0] ?? '').replace(/\r$/, '') !== '---') return null
  const fields: Record<string, unknown> = {}
  let i = 1
  let closed = false
  while (i < lines.length) {
    const raw = lines[i]
    const line = raw.replace(/\r$/, '')
    if (line === '---') {
      closed = true
      i++
      break
    }
    // blank lines and comments end any open block scalar but are
    // otherwise skipped; a tab-indented line is not this subset
    if (/^\t/.test(line)) return null
    if (line.trim().length === 0 || /^\s*#/.test(line)) {
      // blanks and comments BETWEEN entries are skipped; blanks inside a
      // block scalar never reach here (readBlockScalar consumes its own
      // block, trailing blanks included)
      i++
      continue
    }
    // an entry line: no leading whitespace (the subset has no nesting
    // other than the one-level metadata map, handled below)
    const entry = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line)
    if (!entry) return null
    const key = entry[1]
    const rest = entry[2]
    // block scalar: `key: >`, `key: |-` etc.
    const scalar = /^([>|-])([+-]?)\s*$/.exec(rest)
    if (scalar) {
      const style = (scalar[1] + scalar[2]) as BlockScalar['style']
      const block = readBlockScalar(lines, i + 1, style)
      if (block === null) return null
      fields[key] = block.value
      i = block.next
      continue
    }
    // the one-level metadata map: `metadata:` with NO value, followed
    // by more-indented `key: value` lines
    if (rest.trim().length === 0 && key === 'metadata') {
      const map = readMetadataMap(lines, i + 1)
      if (map === null) return null
      if (fields['metadata'] !== undefined) return null // two metadata maps
      fields['metadata'] = map.value
      i = map.next
      continue
    }
    if (rest.trim().length === 0) return null // `key:` empty: not this subset
    // a plain or quoted value
    const value = parseScalarValue(rest)
    if (value === null) return null
    if (fields[key] !== undefined) return null // duplicate key
    fields[key] = value
    i++
  }
  if (!closed) return null
  const body = lines.slice(i).join('\n')
  return { fields, body }
}

/** A quoted value: '...' (fully literal) or "..." (backslash escapes
    for " \ n t only); anything else is the trimmed raw text. A quote
    that opens but never closes, or trailing text after a closing
    quote, is not this subset: null. */
function parseScalarValue(rest: string): string | null {
  const v = rest.trim()
  if (v.startsWith("'")) {
    const end = v.indexOf("'", 1)
    if (end === -1) return null
    if (v.slice(end + 1).trim().length > 0) return null
    return v.slice(1, end)
  }
  if (v.startsWith('"')) {
    let j = 1
    let out = ''
    while (j < v.length) {
      const c = v[j]
      if (c === '\\') {
        const e = v[j + 1]
        if (e === '"' || e === '\\' || e === 'n' || e === 't') {
          out += e === 'n' ? '\n' : e === 't' ? '\t' : e
          j += 2
          continue
        }
        out += c
        j++
        continue
      }
      if (c === '"') {
        if (v.slice(j + 1).trim().length > 0) return null
        return out
      }
      out += c
      j++
    }
    return null // unterminated double quote
  }
  // an unquoted value may not carry a comment marker of YAML; the
  // subset keeps '#' literal (a description about "#tags" stays intact)
  return v.length > 0 ? v : null
}

/** Reads the indented lines of a `>` / `|` block scalar starting at
    `start`. The block indent is the indentation of the first non-blank
    line; blank lines inside are kept. `>-` / `|-` strip the final
    newline (the common authors' form); plain `>` folds newlines to
    spaces, plain `|` keeps them. Returns null when no line of the
    block is indented (an empty scalar with following entries is the
    `key:` empty case and invalid). */
function readBlockScalar(lines: string[], start: number, style: BlockScalar['style']): { value: string; next: number } | null {
  const want = style.startsWith('>') ? 'fold' : 'literal'
  const strip = style.endsWith('-')
  let indent = -1
  const out: string[] = []
  let i = start
  for (; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '')
    if (line.trim().length === 0) {
      out.push('')
      continue
    }
    const ws = /^[ ]*/.exec(line)![0].length
    if (indent === -1) {
      if (ws === 0) break // the block is empty: invalid
      indent = ws
    }
    if (ws < indent) break
    out.push(line.slice(indent))
  }
  // drop trailing blank lines the block does not own
  while (out.length > 0 && out[out.length - 1].trim().length === 0) out.pop()
  if (out.length === 0) return null
  let value: string
  if (want === 'literal') {
    value = out.join('\n')
  } else {
    // fold: a newline between two non-blank lines becomes a space;
    // each blank line becomes one newline (n blank lines -> n)
    value = ''
    let prevBlank = true
    for (const l of out) {
      if (l.trim().length === 0) {
        value += '\n'
        prevBlank = true
        continue
      }
      value += (prevBlank ? '' : ' ') + l
      prevBlank = false
    }
  }
  if (!strip) value += '\n'
  return { value, next: i }
}

/** Reads the one-level `key: value` map under a `metadata:` entry.
    Every line must be more indented than the entry and match
    `key: value`; a line at the entry's own indentation (or less)
    ends the map, a less-indented or non-matching deeper line is
    invalid (the subset has no deeper nesting). */
function readMetadataMap(lines: string[], start: number): { value: Record<string, string>; next: number } | null {
  const map: Record<string, string> = {}
  let i = start
  let indent = -1
  for (; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '')
    if (line.trim().length === 0) continue
    const ws = /^[ ]*/.exec(line)![0].length
    if (ws === 0) break // back at the top level: the map ended
    if (indent === -1) indent = ws
    if (ws < indent) return null // a shallower indented line: not this subset
    const m = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line.slice(indent))
    if (!m) return null
    const value = parseScalarValue(m[2])
    if (value === null) return null
    if (map[m[1]] !== undefined) return null // duplicate key inside the map
    map[m[1]] = value
  }
  return { value: map, next: i }
}

/* ---------------- validateSkill (agentskills.io rules, §0) ---------------- */

export type SkillValidation =
  | { ok: true; meta: { name: string; description: string; license?: string; compatibility?: string } }
  | { ok: false; error: string }

/**
 * The agentskills.io validation of the parsed frontmatter (§0):
 * name 1-64 [a-z0-9-] without leading/trailing or double hyphen and
 * EQUAL to the folder name; description 1-1024; optional license,
 * compatibility (1-500), metadata (string map) and allowed-tools
 * (experimental: a string or a list of strings). Unknown keys are
 * ignored (the format is open); a wrong-typed known key is an error.
 */
export function validateSkill(fields: Record<string, unknown>, folderName: string): SkillValidation {
  const name = fields['name']
  if (typeof name !== 'string' || name.trim().length === 0) {
    return { ok: false, error: 'the frontmatter has no "name"' }
  }
  if (name !== folderName) {
    return { ok: false, error: `the name "${truncateFor(name, 40)}" does not equal the folder name "${truncateFor(folderName, 40)}"` }
  }
  if (!isValidSkillName(name)) {
    return { ok: false, error: `invalid name "${truncateFor(name, 64)}": 1-${SKILL_NAME_MAX} chars of a-z, 0-9 and hyphens, no leading, trailing or double hyphen` }
  }
  const description = fields['description']
  if (typeof description !== 'string' || description.trim().length === 0) {
    return { ok: false, error: 'the frontmatter has no "description"' }
  }
  if (description.trim().length > 1024) {
    return { ok: false, error: `the description is ${description.trim().length} chars; the limit is 1024` }
  }
  const meta: { name: string; description: string; license?: string; compatibility?: string } = {
    name,
    description: description.trim(),
  }
  if (fields['license'] !== undefined) {
    if (typeof fields['license'] !== 'string') return { ok: false, error: '"license" must be a string' }
    meta.license = fields['license']
  }
  if (fields['compatibility'] !== undefined) {
    if (typeof fields['compatibility'] !== 'string') return { ok: false, error: '"compatibility" must be a string' }
    const c = fields['compatibility'].trim()
    if (c.length === 0 || c.length > 500) return { ok: false, error: `"compatibility" must be 1-500 chars` }
    meta.compatibility = c
  }
  if (fields['metadata'] !== undefined) {
    const md = fields['metadata']
    if (!md || typeof md !== 'object' || Array.isArray(md)) return { ok: false, error: '"metadata" must be a string map' }
    for (const [k, v] of Object.entries(md as Record<string, unknown>)) {
      if (typeof v !== 'string') return { ok: false, error: `"metadata.${k}" is not a string` }
    }
  }
  if (fields['allowed-tools'] !== undefined) {
    const at = fields['allowed-tools']
    const okShape = typeof at === 'string'
      || (Array.isArray(at) && at.every((x) => typeof x === 'string'))
    if (!okShape) return { ok: false, error: '"allowed-tools" must be a string or a list of strings' }
  }
  return { ok: true, meta }
}

function truncateFor(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + '...' : s
}
