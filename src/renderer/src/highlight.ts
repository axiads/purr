/* ============================================================
   purr - syntax highlighting for .codebox blocks (row 35).

   Pure half: highlight(code, lang) tokenizes with a table-driven,
   linear scanner - per-language keyword sets plus comment/string
   rules, no catastrophic regex. DOM half: renderCodeTokens(box,
   code, lang) fills a .codebox with <span data-t="..."> elements
   built through textContent only (the row-04 XSS rule: no innerHTML
   anywhere in this module). Nothing here touches the DOM at module
   load: scripts/test-highlight.mjs imports this in Node without a
   DOM, the same type-stripping pattern as test-rich-render.mjs.

   Token kinds (the row's frozen set):
     k keyword    s string      c comment     n number
     f call       t tag/type    p punctuation x plain text
   Row 42 part 7 adds the two diff kinds on top of that set: dm a '-' line
   and dp a '+' line of a unified diff (the .codebox CSS paints them with
   the frozen --bad/--bad-soft and --ok/--accent-soft variables).

   Documented decisions (report): the 200 KB limit counts characters;
   inputs over the limit, unknown languages and missing languages all
   degrade to one plain token; language aliases are matched
   case-insensitively per the launch clarifications.
   ============================================================ */

export type TokenKind = 'k' | 's' | 'c' | 'n' | 'f' | 't' | 'p' | 'x' | 'dm' | 'dp'

export interface Token {
  t: TokenKind
  text: string
}

/** row 35: inputs over 200 KB are not highlighted (one plain token) */
export const HIGHLIGHT_MAX_INPUT = 200 * 1024

interface StringRule {
  quote: string
  /** backslash escapes the next character ("a\"b") */
  escape?: boolean
  /** python-style ''' / """ spans (checked before the single quote) */
  triple?: boolean
  /** sql/yaml-style '' inside '...' doubles the quote */
  doubled?: boolean
  /** the string may span lines (js template literals, go raw strings) */
  multiLine?: boolean
}

interface LangSpec {
  keywords: Set<string>
  /** sql and php keywords are matched case-insensitively */
  kwInsensitive?: boolean
  lineComments: string[]
  /** '#' starts a comment only at line start or after whitespace (yaml, sh) */
  hashNeedsSpace?: boolean
  blockComments: [string, string][]
  strings: StringRule[]
  numbers: boolean
  /** css: unit letters after a number (12px, 1.5em, 50%) */
  numberUnits?: boolean
  /** css: #rrggbb colors are number tokens */
  hexColors?: boolean
  /** an identifier followed by '(' is a call token */
  calls: boolean
  /** html/xml/jsx/tsx: '<tag' is a tag token */
  tags?: boolean
  /** php: '$name' stays plain */
  dollarVars?: boolean
  /** css: '@media' and friends are keyword tokens */
  atRules?: boolean
}

const kw = (...words: string[]): Set<string> => new Set(words)

const JS_KEYWORDS = kw(
  'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'do',
  'switch', 'case', 'default', 'break', 'continue', 'class', 'extends', 'new',
  'import', 'export', 'from', 'as', 'async', 'await', 'try', 'catch', 'finally',
  'throw', 'typeof', 'instanceof', 'in', 'of', 'void', 'delete', 'yield',
  'static', 'get', 'set', 'this', 'null', 'true', 'false', 'super',
)
const TS_KEYWORDS = kw(
  ...JS_KEYWORDS,
  'interface', 'type', 'enum', 'implements', 'namespace', 'declare', 'readonly',
  'keyof', 'unique', 'never', 'unknown', 'any', 'string', 'number', 'boolean',
  'object', 'symbol', 'bigint', 'is', 'satisfies', 'public', 'private',
  'protected', 'abstract', 'override',
)
const PY_KEYWORDS = kw(
  'def', 'return', 'if', 'elif', 'else', 'for', 'while', 'in', 'not', 'and',
  'or', 'is', 'None', 'True', 'False', 'import', 'from', 'as', 'class', 'with',
  'try', 'except', 'finally', 'raise', 'lambda', 'pass', 'break', 'continue',
  'global', 'nonlocal', 'yield', 'assert', 'del', 'async', 'await', 'match',
)
const PHP_KEYWORDS = kw(
  'function', 'return', 'if', 'else', 'elseif', 'foreach', 'for', 'while', 'do',
  'switch', 'case', 'default', 'break', 'continue', 'class', 'extends', 'new',
  'echo', 'print', 'array', 'try', 'catch', 'finally', 'throw', 'use',
  'namespace', 'const', 'static', 'public', 'private', 'protected', 'global',
  'null', 'true', 'false', 'fn', 'match', 'declare', 'enum', 'readonly',
  'interface', 'abstract', 'final', 'implements', 'require', 'include',
  'and', 'or', 'xor',
)
const SH_KEYWORDS = kw(
  'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done',
  'case', 'esac', 'function', 'return', 'in', 'select', 'time', 'export',
  'local', 'readonly', 'declare', 'typeset', 'set', 'unset', 'shift', 'source',
  'alias', 'coproc',
)
const SQL_KEYWORDS = kw(
  'select', 'from', 'where', 'insert', 'into', 'values', 'update', 'set',
  'delete', 'create', 'table', 'drop', 'alter', 'add', 'column', 'join',
  'left', 'right', 'inner', 'outer', 'full', 'cross', 'natural', 'on', 'group',
  'by', 'order', 'having', 'limit', 'offset', 'union', 'all', 'except',
  'intersect', 'as', 'and', 'or', 'not', 'null', 'is', 'in', 'like',
  'between', 'case', 'when', 'then', 'else', 'end', 'distinct', 'count',
  'sum', 'avg', 'min', 'max', 'exists', 'primary', 'foreign', 'key',
  'references', 'constraint', 'check', 'unique', 'index', 'view', 'truncate',
)
const GO_KEYWORDS = kw(
  'func', 'package', 'import', 'var', 'const', 'type', 'struct', 'interface',
  'map', 'chan', 'go', 'defer', 'select', 'case', 'default', 'switch', 'for',
  'range', 'if', 'else', 'break', 'continue', 'return', 'nil', 'true', 'false',
  'string', 'int', 'int8', 'int16', 'int32', 'int64', 'uint', 'uint8', 'uint16',
  'uint32', 'uint64', 'float32', 'float64', 'complex64', 'complex128', 'bool',
  'byte', 'rune', 'error', 'make', 'new', 'len', 'cap', 'append', 'copy',
  'close', 'delete', 'panic', 'recover',
)
const RUST_KEYWORDS = kw(
  'fn', 'let', 'mut', 'const', 'static', 'struct', 'enum', 'union', 'impl',
  'trait', 'for', 'in', 'if', 'else', 'match', 'while', 'loop', 'break',
  'continue', 'return', 'pub', 'use', 'mod', 'crate', 'super', 'self', 'Self',
  'where', 'as', 'async', 'await', 'move', 'ref', 'box', 'dyn', 'unsafe',
  'extern', 'true', 'false', 'Some', 'None', 'Ok', 'Err', 'Option', 'Result',
  'Vec', 'String', 'Box', 'Rc', 'Arc',
)
const JAVA_KEYWORDS = kw(
  'public', 'private', 'protected', 'class', 'interface', 'extends',
  'implements', 'new', 'return', 'if', 'else', 'for', 'while', 'do', 'switch',
  'case', 'default', 'break', 'continue', 'static', 'final', 'void', 'int',
  'long', 'double', 'float', 'boolean', 'char', 'byte', 'short', 'try',
  'catch', 'finally', 'throw', 'throws', 'import', 'package', 'this', 'super',
  'null', 'true', 'false', 'abstract', 'synchronized', 'volatile', 'transient',
  'instanceof', 'enum', 'var', 'record', 'sealed', 'permits',
)
const C_KEYWORDS = kw(
  'int', 'char', 'float', 'double', 'void', 'long', 'short', 'unsigned',
  'signed', 'const', 'static', 'struct', 'union', 'enum', 'typedef', 'sizeof',
  'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break',
  'continue', 'goto', 'extern', 'register', 'volatile', 'inline', 'restrict',
  'size_t', 'ptrdiff_t', 'bool', 'true', 'false',
)
const CPP_EXTRA = kw(
  'class', 'template', 'typename', 'namespace', 'using', 'new', 'delete',
  'public', 'private', 'protected', 'virtual', 'override', 'final',
  'constexpr', 'nullptr', 'auto', 'bool', 'mutable', 'operator', 'friend',
  'explicit',
)
const CSHARP_KEYWORDS = kw(
  'using', 'namespace', 'class', 'struct', 'interface', 'enum', 'record',
  'public', 'private', 'protected', 'internal', 'static', 'readonly', 'const',
  'void', 'int', 'uint', 'long', 'ulong', 'double', 'float', 'decimal',
  'char', 'bool', 'string', 'object', 'var', 'new', 'return', 'if', 'else',
  'for', 'foreach', 'while', 'do', 'switch', 'case', 'default', 'break',
  'continue', 'try', 'catch', 'finally', 'throw', 'null', 'true', 'false',
  'get', 'set', 'override', 'virtual', 'abstract', 'sealed', 'async', 'await',
  'partial', 'event', 'delegate', 'yield', 'fixed', 'lock', 'unsafe',
)

const DQ: StringRule = { quote: '"', escape: true }
const SQ: StringRule = { quote: "'", escape: true }

/** one spec per language family; the alias map below resolves the names */
const SPECS: Record<string, LangSpec> = {
  js: {
    keywords: JS_KEYWORDS, lineComments: ['//'], blockComments: [['/*', '*/']],
    strings: [DQ, SQ, { quote: '`', escape: true, multiLine: true }],
    numbers: true, calls: true,
  },
  ts: {
    keywords: TS_KEYWORDS, lineComments: ['//'], blockComments: [['/*', '*/']],
    strings: [DQ, SQ, { quote: '`', escape: true, multiLine: true }],
    numbers: true, calls: true,
  },
  jsx: {
    keywords: JS_KEYWORDS, lineComments: ['//'], blockComments: [['/*', '*/']],
    strings: [DQ, SQ, { quote: '`', escape: true, multiLine: true }],
    numbers: true, calls: true, tags: true,
  },
  tsx: {
    keywords: TS_KEYWORDS, lineComments: ['//'], blockComments: [['/*', '*/']],
    strings: [DQ, SQ, { quote: '`', escape: true, multiLine: true }],
    numbers: true, calls: true, tags: true,
  },
  json: {
    keywords: kw(), lineComments: [], blockComments: [],
    strings: [DQ], numbers: true, calls: false,
  },
  py: {
    keywords: PY_KEYWORDS, lineComments: ['#'],
    blockComments: [],
    strings: [
      { quote: '"', escape: true, triple: true },
      { quote: "'", escape: true, triple: true },
    ],
    numbers: true, calls: true,
  },
  php: {
    keywords: PHP_KEYWORDS, kwInsensitive: true, lineComments: ['//', '#'],
    blockComments: [['/*', '*/']],
    strings: [DQ, SQ], numbers: true, calls: true, dollarVars: true,
  },
  sh: {
    keywords: SH_KEYWORDS, lineComments: ['#'], hashNeedsSpace: true,
    blockComments: [],
    strings: [{ quote: "'", escape: false }, { quote: '"', escape: true }],
    numbers: true, calls: true,
  },
  html: {
    keywords: kw(), lineComments: [], blockComments: [['<!--', '-->']],
    strings: [{ quote: '"', escape: false }, { quote: "'", escape: false }],
    numbers: false, calls: false, tags: true,
  },
  css: {
    keywords: kw(), lineComments: [], blockComments: [['/*', '*/']],
    strings: [DQ, SQ], numbers: true, numberUnits: true, hexColors: true,
    calls: false, atRules: true,
  },
  sql: {
    keywords: SQL_KEYWORDS, kwInsensitive: true, lineComments: ['--'],
    blockComments: [['/*', '*/']],
    strings: [{ quote: "'", escape: false, doubled: true }],
    numbers: true, calls: true,
  },
  go: {
    keywords: GO_KEYWORDS, lineComments: ['//'], blockComments: [['/*', '*/']],
    strings: [DQ, { quote: '`', escape: false, multiLine: true }],
    numbers: true, calls: true,
  },
  rust: {
    keywords: RUST_KEYWORDS, lineComments: ['//'], blockComments: [['/*', '*/']],
    strings: [DQ], numbers: true, calls: true,
  },
  java: {
    keywords: JAVA_KEYWORDS, lineComments: ['//'], blockComments: [['/*', '*/']],
    strings: [DQ, SQ], numbers: true, calls: true,
  },
  c: {
    keywords: C_KEYWORDS, lineComments: ['//'], blockComments: [['/*', '*/']],
    strings: [DQ, SQ], numbers: true, calls: true,
  },
  cpp: {
    keywords: kw(...C_KEYWORDS, ...CPP_EXTRA), lineComments: ['//'],
    blockComments: [['/*', '*/']],
    strings: [DQ, SQ], numbers: true, calls: true,
  },
  csharp: {
    keywords: CSHARP_KEYWORDS, lineComments: ['//'], blockComments: [['/*', '*/']],
    strings: [DQ, SQ], numbers: true, calls: true,
  },
  yaml: {
    keywords: kw(), lineComments: ['#'], hashNeedsSpace: true,
    blockComments: [],
    strings: [{ quote: "'", escape: false, doubled: true }, DQ],
    numbers: true, calls: false,
  },
  md: {
    keywords: kw(), lineComments: [], blockComments: [],
    strings: [{ quote: '`', escape: false }],
    numbers: false, calls: false,
  },
}

/**
 * Launch clarifications (2026-12-15): language names are matched
 * case-insensitively with the common aliases; anything else degrades to
 * one plain token.
 */
const ALIASES: Record<string, string> = {
  js: 'js', javascript: 'js', mjs: 'js', cjs: 'js',
  ts: 'ts', typescript: 'ts',
  jsx: 'jsx', tsx: 'tsx',
  json: 'json',
  py: 'py', python: 'py',
  php: 'php',
  sh: 'sh', bash: 'sh', shell: 'sh', zsh: 'sh',
  html: 'html', htm: 'html', xml: 'html', svg: 'html',
  css: 'css', sql: 'sql',
  go: 'go', golang: 'go', rs: 'rust', rust: 'rust',
  java: 'java',
  c: 'c', h: 'c', cpp: 'cpp', 'c++': 'cpp', cc: 'cpp', hpp: 'cpp',
  cs: 'csharp', csharp: 'csharp', 'c#': 'csharp',
  yml: 'yaml', yaml: 'yaml',
  md: 'md', markdown: 'md',
}

function resolveSpec(lang?: string): LangSpec | null {
  const key = String(lang ?? '').trim().toLowerCase()
  const family = ALIASES[key]
  return family ? SPECS[family] ?? null : null
}

/** row 42 part 7: the diff aliases (row 35 matches languages
    case-insensitively; the same rule applies here). */
const DIFF_ALIASES: ReadonlySet<string> = new Set(['diff', 'patch', 'udiff'])

/** The unified-diff line headers and metadata: 'diff --git ...', 'index ...',
    '--- a/x', '+++ b/x', 'new file mode ...', '@@ ...' and friends. They
    render muted (the 'c' kind), per row 42 part 7 ("header muted"). The
    patterns are anchored and specific so a removed line '- ---' stays a
    diff-minus line: '--- ' needs three dashes AND a space. */
const DIFF_HEADER_RE = /^(?:diff |index |--- |\+\+\+ |new file|deleted file|old mode|new mode|similarity |rename |copy |\\)/

/**
 * row 42 part 7: the diff tokenizer - one token per line, merged with the
 * next line of the same kind (newlines ride along, so the concatenated
 * texts are the input verbatim, like highlight()):
 *   '-' line      -> dm  (painted --bad on --bad-soft)
 *   '+' line      -> dp  (painted --ok on --accent-soft)
 *   header/hunk   -> c   (muted, the existing comment kind)
 *   context/other -> x
 * An all-context diff collapses into the single plain token, so the
 * .codebox keeps its plain textContent rendering byte for byte.
 */
function diffTokens(src: string): Token[] {
  const out: Token[] = []
  const lines = src.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string
    const nl = i < lines.length - 1 ? '\n' : ''
    let t: TokenKind = 'x'
    if (line.startsWith('@@') || DIFF_HEADER_RE.test(line)) t = 'c'
    else if (line.startsWith('-')) t = 'dm'
    else if (line.startsWith('+')) t = 'dp'
    const text = line + nl
    const last = out[out.length - 1]
    if (last && last.t === t) last.text += text
    else out.push({ t, text })
  }
  return out
}

const isDigit = (c: string): boolean => c >= '0' && c <= '9'
const isHexDigit = (c: string): boolean => /^[0-9a-fA-F]$/.test(c)
// Unicode letters are identifier/word characters: a non-ASCII word (e.g.
// Romanian diacritics in a markdown or a comment-less line) stays plain text,
// never a dimmed punctuation token per character
const isIdentStart = (c: string): boolean => /[\p{L}_]/u.test(c)
const isIdentPart = (c: string): boolean => /[\p{L}\p{N}_]/u.test(c)

/**
 * Scans one string literal starting at i (the caller matched rule.quote).
 * Returns the index just past the literal. Unterminated literals end at
 * the end of the input (or at the line end for non-multi-line strings):
 * the scanner never hangs, it always makes progress (row 35 tests).
 */
function scanString(code: string, i: number, rule: StringRule): number {
  const n = code.length
  const q = rule.quote
  if (rule.triple && code.startsWith(q + q + q, i)) {
    const end = code.indexOf(q + q + q, i + 3)
    return end < 0 ? n : end + 3
  }
  let j = i + q.length
  while (j < n) {
    const c = code[j]
    if (rule.escape && c === '\\') { j += 2; continue }
    if (rule.doubled && c === q && code[j + 1] === q) { j += 2; continue }
    if (c === q) return j + 1
    if (!rule.multiLine && c === '\n') return j
    j++
  }
  return n
}

/** Scans one numeric literal starting at i; returns the index just past it. */
function scanNumber(code: string, i: number, spec: LangSpec): number {
  const n = code.length
  let j = i
  if (code[j] === '0' && (code[j + 1] === 'x' || code[j + 1] === 'X')) {
    j += 2
    while (j < n && (isHexDigit(code[j]) || code[j] === '_')) j++
  } else {
    while (j < n && (isDigit(code[j]) || code[j] === '_')) j++
    if (code[j] === '.') {
      j++
      while (j < n && (isDigit(code[j]) || code[j] === '_')) j++
    }
    if (code[j] === 'e' || code[j] === 'E') {
      let k = j + 1
      if (code[k] === '+' || code[k] === '-') k++
      if (isDigit(code[k])) {
        k++
        while (k < n && isDigit(code[k])) k++
        j = k
      }
    }
  }
  if (spec.numberUnits) {
    // unit letters after the value (12px, 1.5em, 50%): part of the number
    while (j < n && /[a-zA-Z%]/.test(code[j])) j++
  }
  return j
}

/**
 * The linear scanner: every character is consumed exactly once (comments
 * and strings use indexOf from the current position), so the scan is O(n)
 * with no backtracking regex (row 35: no regex catastrophes). Adjacent
 * tokens of the same kind merge; plain runs buffer so a huge plain region
 * stays linear too.
 */
function scan(code: string, spec: LangSpec): Token[] {
  const out: Token[] = []
  let pendingX = ''
  const flushX = (): void => {
    if (!pendingX) return
    const last = out[out.length - 1]
    if (last && last.t === 'x') last.text += pendingX
    else out.push({ t: 'x', text: pendingX })
    pendingX = ''
  }
  const push = (t: TokenKind, text: string): void => {
    if (!text) return
    if (t === 'x') { pendingX += text; return }
    flushX()
    const last = out[out.length - 1]
    if (last && last.t === t) last.text += text
    else out.push({ t, text })
  }
  const n = code.length
  let i = 0
  while (i < n) {
    const ch = code[i]
    // 1. block comments
    let matched = false
    for (const [open, close] of spec.blockComments) {
      if (code.startsWith(open, i)) {
        const end = code.indexOf(close, i + open.length)
        const stop = end < 0 ? n : end + close.length
        push('c', code.slice(i, stop))
        i = stop
        matched = true
        break
      }
    }
    if (matched) continue
    // 2. line comments (end at the newline, never past it)
    for (const pre of spec.lineComments) {
      if (code.startsWith(pre, i)) {
        if (pre === '#' && spec.hashNeedsSpace && i > 0 && !/\s/.test(code[i - 1])) break
        let end = code.indexOf('\n', i)
        if (end < 0) end = n
        push('c', code.slice(i, end))
        i = end
        matched = true
        break
      }
    }
    if (matched) continue
    // 3. strings (a string keeps its contents: "//" and "#" inside stay text)
    for (const rule of spec.strings) {
      if (code.startsWith(rule.quote, i)) {
        const end = scanString(code, i, rule)
        push('s', code.slice(i, end))
        i = end
        matched = true
        break
      }
    }
    if (matched) continue
    // 4. css hex colors
    if (spec.hexColors && ch === '#' && isHexDigit(code[i + 1] ?? '')) {
      let j = i + 1
      while (j < n && isHexDigit(code[j])) j++
      const len = j - i - 1
      if (len === 3 || len === 4 || len === 6 || len === 8) {
        push('n', code.slice(i, j))
        i = j
        continue
      }
    }
    // 5. numbers
    if (spec.numbers && (isDigit(ch) || (ch === '.' && isDigit(code[i + 1] ?? '')))) {
      const end = scanNumber(code, i, spec)
      if (end > i) {
        push('n', code.slice(i, end))
        i = end
        continue
      }
    }
    // 6. identifiers: keywords, calls, php variables, plain words
    if (spec.dollarVars && ch === '$' && isIdentStart(code[i + 1] ?? '')) {
      let j = i + 1
      while (j < n && isIdentPart(code[j])) j++
      push('x', code.slice(i, j))
      i = j
      continue
    }
    if (isIdentStart(ch)) {
      let j = i
      while (j < n && isIdentPart(code[j])) j++
      const word = code.slice(i, j)
      const hit = spec.kwInsensitive
        ? spec.keywords.has(word.toLowerCase())
        : spec.keywords.has(word)
      if (hit) {
        push('k', word)
        i = j
        continue
      }
      if (spec.calls) {
        let k = j
        while (k < n && (code[k] === ' ' || code[k] === '\t')) k++
        if (code[k] === '(') {
          push('f', word)
          i = j
          continue
        }
      }
      push('x', word)
      i = j
      continue
    }
    // 7. tags (html/xml/jsx/tsx): '<tag', '</tag', '<!doctype', '<?xml'
    if (spec.tags && ch === '<') {
      const next = code[i + 1] ?? ''
      if (next === '!' || next === '?') {
        const end = code.indexOf('>', i)
        const stop = end < 0 ? n : end + 1
        push('t', code.slice(i, stop))
        i = stop
        continue
      }
      if (next === '/' || /[A-Za-z]/.test(next)) {
        let j = i + 1
        if (code[j] === '/') j++
        const nameStart = j
        while (j < n && /[A-Za-z0-9_:.-]/.test(code[j])) j++
        if (j > nameStart) {
          push('t', code.slice(i, j))
          i = j
          continue
        }
      }
    }
    // 8. css at-rules
    if (spec.atRules && ch === '@' && isIdentStart(code[i + 1] ?? '')) {
      let j = i + 1
      while (j < n && isIdentPart(code[j])) j++
      push('k', code.slice(i, j))
      i = j
      continue
    }
    // 9. whitespace and plain characters merge into the plain run
    if (/\s/.test(ch)) {
      pendingX += ch
      i++
      continue
    }
    // 10. punctuation (digits with numbers off stay plain)
    if (!spec.numbers && isDigit(ch)) {
      pendingX += ch
      i++
      continue
    }
    push('p', ch)
    i++
  }
  flushX()
  return out
}

/**
 * highlight(code, lang): the token list for one code block. Empty input
 * gives an empty list; an input over 200 KB, an unknown language or a
 * missing language gives exactly one plain token (the .codebox then keeps
 * its previous textContent rendering). The concatenated token texts are
 * always the input verbatim - the renderer never rewrites the code.
 */
export function highlight(code: string, lang?: string): Token[] {
  const src = String(code ?? '')
  if (!src) return []
  if (src.length > HIGHLIGHT_MAX_INPUT) return [{ t: 'x', text: src }]
  // row 42 part 7: diff is line-based, not the character scanner
  if (DIFF_ALIASES.has(String(lang ?? '').trim().toLowerCase())) return diffTokens(src)
  const spec = resolveSpec(lang)
  if (!spec) return [{ t: 'x', text: src }]
  return scan(src, spec)
}

/* ---------------- DOM half ---------------- */

/**
 * Fills a .codebox element with the highlighted code: one <span> per token
 * carrying the kind in data-t and the raw text in textContent (row 04 rule:
 * createElement/textContent only, never innerHTML - a '<script>' inside the
 * code is text, never an element). A single plain token (unknown language,
 * over the limit) keeps the plain textContent rendering byte for byte.
 */
export function renderCodeTokens(box: HTMLElement, code: string, lang?: string): void {
  box.textContent = ''
  const tokens = highlight(code, lang)
  if (tokens.length === 0) return
  if (tokens.length === 1 && tokens[0].t === 'x') {
    box.textContent = code
    return
  }
  for (const tok of tokens) {
    const span = document.createElement('span')
    span.setAttribute('data-t', tok.t)
    span.textContent = tok.text
    box.appendChild(span)
  }
}