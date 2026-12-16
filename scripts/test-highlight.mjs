#!/usr/bin/env node
/**
 * Unit tests for highlight.ts (row 35, package 35). Imports the module
 * through the Node 24 type-stripping + .ts resolve-hook pattern of
 * test-rich-render.mjs: NO DOM. The <script>-never-an-element check below
 * uses a hand-rolled fake document inside the test body only (the module
 * itself loads with no DOM at all).
 *
 * Per-language fixtures say in their name which token kinds they assert
 * (launch clarification): json has no comment or call, markdown/yaml have
 * no call. Every fixture also proves the lossless invariant: the token
 * texts concatenate back to the input verbatim.
 *
 * Run: node scripts/test-highlight.mjs
 */
import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        try {
          return nextResolve(specifier + '.ts', context)
        } catch {
          /* let the original error propagate */
        }
      }
      throw e
    }
  },
})

const { highlight, renderCodeTokens, HIGHLIGHT_MAX_INPUT } = await import('../src/renderer/src/highlight.ts')

const scriptDir = dirname(fileURLToPath(import.meta.url))
let passed = 0
let failed = 0
const pending = []
function check(name, fn) {
  try {
    const r = fn()
    if (r && typeof r.then === 'function') {
      pending.push(r.then(
        () => { passed++; console.log(`PASS  ${name}`) },
        (e) => { failed++; console.log(`FAIL  ${name}: ${e.message}`) },
      ))
      return
    }
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}: ${e.message}`)
  }
}

const kindsOf = (tokens) => new Set(tokens.map((t) => t.t))
const textOf = (tokens) => tokens.map((t) => t.text).join('')

/**
 * Per-language fixtures. `kinds` are the token kinds the fixture must
 * produce, `absent` the kinds the language does not have (the fixture
 * must NOT produce them). Each fixture carries a keyword, a string with
 * an escaped quote, a comment, a number and a call wherever the language
 * has them (row 35), minus the languages the clarification exempts.
 */
const LANG_FIXTURES = [
  {
    name: 'fixtures: js produces k/s/c/n/f/p/x and never t (keyword, string (escaped quote), comment, number, call, punctuation, plain)',
    code: 'const msg = "hi \\"there\\""; // say hi\nfunction greet(name) { return name }\nlet count = 42\n',
    kinds: ['k', 's', 'c', 'n', 'f', 'p', 'x'], absent: ['t'],
  },
  {
    name: 'fixtures: ts produces k/s/c/n/f/p/x and never t (keyword (incl. number), string, comment, number, call, punctuation, plain)',
    code: "const total: number = 7; // sum\nfunction add(a: number, b: number): number { return a + b }\nconst label = 'x'\n",
    kinds: ['k', 's', 'c', 'n', 'f', 'p', 'x'], absent: ['t'],
  },
  {
    name: 'fixtures: jsx produces k/s/c/n/f/t/p/x (keyword, string, comment, number, call, tag, punctuation, plain)',
    code: 'const run = (x) => x; // c\nconst el = <Panel title="v">hi {run(1)}</Panel>\nlet n = 3\n',
    kinds: ['k', 's', 'c', 'n', 'f', 't', 'p', 'x'], absent: [],
  },
  {
    name: 'fixtures: tsx produces k/s/c/n/f/t/p/x (keyword, string, comment, number, call, tag, punctuation, plain)',
    code: 'let total: number = 7; // c\nconst el = <Panel title="v">hi</Panel>\nfunction go(x: string): void { }\n',
    kinds: ['k', 's', 'c', 'n', 'f', 't', 'p', 'x'], absent: [],
  },
  {
    name: 'fixtures: json produces s/n/p/x and never k/c/f/t (string, number, punctuation, plain; json has no comment, no call, no keyword)',
    code: '{\n  "name": "purr",\n  "count": 42,\n  "ratio": 1.5e3,\n  "ok": true\n}\n',
    kinds: ['s', 'n', 'p', 'x'], absent: ['k', 'c', 'f', 't'],
  },
  {
    name: 'fixtures: py produces k/s/c/n/f/p/x and never t (keyword, string (escaped quote), comment, number, call, punctuation, plain)',
    code: 'def greet(name):\n    # comment\n    msg = "hi \\"there\\""\n    total = 42\n    return greet(msg)\n',
    kinds: ['k', 's', 'c', 'n', 'f', 'p', 'x'], absent: ['t'],
  },
  {
    name: 'fixtures: php produces k/s/c/n/f/p/x and never t (keyword, string (escaped quote), comment, number, call, punctuation, plain)',
    code: '<?php\n// comment\n$name = "world \\"quoted\\"";\nfunction greet($n) {\n    echo "hi " . $n;\n}\n$count = 42;\n',
    kinds: ['k', 's', 'c', 'n', 'f', 'p', 'x'], absent: ['t'],
  },
  {
    name: 'fixtures: sh produces k/s/c/n/f/p/x and never t (keyword, string (escaped quote), comment, number, call, punctuation, plain)',
    code: '#!/bin/sh\n# real comment\nrun() {\n    echo "hi \\"there\\""\n    if [ "$1" = "x" ]; then\n        count=42\n    fi\n}\n',
    kinds: ['k', 's', 'c', 'n', 'f', 'p', 'x'], absent: ['t'],
  },
  {
    name: 'fixtures: html produces c/t/s/p/x and never k/n/f (comment, tag, string (attribute), punctuation, plain; html has no keyword/number/call)',
    code: '<!-- v43 comment -->\n<!DOCTYPE html>\n<div class="wrap">\n  <p>hello &amp; bye</p>\n</div>\n',
    kinds: ['c', 't', 's', 'p', 'x'], absent: ['k', 'n', 'f'],
  },
  {
    name: 'fixtures: xml produces t/s/p/x and never k/c/n/f (tag, string (attribute), punctuation, plain; xml has no comment/keyword/number/call)',
    code: '<svg xmlns="http://www.w3.org/2000/svg">\n  <rect width="10" height="20" />\n</svg>\n',
    kinds: ['t', 's', 'p', 'x'], absent: ['k', 'c', 'n', 'f'],
  },
  {
    name: 'fixtures: css produces k/s/c/n/p/x and never f/t (at-rule keyword, string, comment, number (units + hex), punctuation, plain; css has no call/tag)',
    code: '/* v43 */\n@media (max-width: 600px) {\n  .card { content: "hi"; color: #2DD4BF; margin: 12px 1.5em 50%; }\n}\n',
    kinds: ['k', 's', 'c', 'n', 'p', 'x'], absent: ['f', 't'],
  },
  {
    name: 'fixtures: sql produces k/s/c/n/f/p/x and never t (keyword (case-insensitive), string (doubled quote), comment (-- and /* */), number, call, punctuation, plain)',
    code: "-- v43 comment\nSELECT UPPER(name), COUNT(*) AS n FROM users /* block */\nWHERE id IN (1, 2) AND name LIKE 'a''b';\n",
    kinds: ['k', 's', 'c', 'n', 'f', 'p', 'x'], absent: ['t'],
  },
  {
    name: 'fixtures: go produces k/s/c/n/f/p/x and never t (keyword, string, comment, number, call, punctuation, plain)',
    code: 'package main\n\nimport "fmt"\n\n// v43 comment\nfunc main() {\n    name := "world"\n    fmt.Println(name)\n    count := 42\n}\n',
    kinds: ['k', 's', 'c', 'n', 'f', 'p', 'x'], absent: ['t'],
  },
  {
    name: 'fixtures: rust produces k/s/c/n/f/p/x and never t (keyword, string, comment, number, call, punctuation, plain)',
    code: '// v43 comment\nfn greet(name: &str) -> String {\n    let msg = String::from("hi");\n    let total = 42;\n    msg\n}\n',
    kinds: ['k', 's', 'c', 'n', 'f', 'p', 'x'], absent: ['t'],
  },
  {
    name: 'fixtures: java produces k/s/c/n/f/p/x and never t (keyword, string, comment, number, call, punctuation, plain)',
    code: '// v43\npublic class Main {\n    public static void main(String[] args) {\n        String name = "world";\n        System.out.println(name);\n        int count = 42;\n    }\n}\n',
    kinds: ['k', 's', 'c', 'n', 'f', 'p', 'x'], absent: ['t'],
  },
  {
    name: 'fixtures: c produces k/s/c/n/f/p/x and never t (keyword, string, comment, number, call, punctuation, plain)',
    code: '/* v43 */\n#include <stdio.h>\nint main(void) {\n    char *name = "world"; // comment\n    int count = 42;\n    return 0;\n}\n',
    kinds: ['k', 's', 'c', 'n', 'f', 'p', 'x'], absent: ['t'],
  },
  {
    name: 'fixtures: cpp produces k/s/c/n/f/p/x and never t (keyword, string, comment, number, call, punctuation, plain)',
    code: '#include <iostream>\n// v43\nclass Widget {\npublic:\n    std::string name = "world";\n    int run(int n) { return n + 42; }\n};\n',
    kinds: ['k', 's', 'c', 'n', 'f', 'p', 'x'], absent: ['t'],
  },
  {
    name: 'fixtures: csharp produces k/s/c/n/f/p/x and never t (keyword, string, comment, number, call, punctuation, plain)',
    code: '// v43\nusing System;\npublic class Widget {\n    public string Name = "world";\n    public int Run(int n) { return n + 42; }\n}\n',
    kinds: ['k', 's', 'c', 'n', 'f', 'p', 'x'], absent: ['t'],
  },
  {
    name: 'fixtures: yaml produces c/s/n/p/x and never k/f/t (comment, string, number, punctuation, plain; yaml has no call (and no keyword))',
    code: '# v43 comment\nname: purr\ncount: 42\nratio: 1.5\ntag: "a # b"\nlist:\n  - one\n  - two\n',
    kinds: ['c', 's', 'n', 'p', 'x'], absent: ['k', 'f', 't'],
  },
  {
    name: 'fixtures: md produces s/p/x and never k/c/n/f/t (string (code span), punctuation, plain; markdown has no comment/keyword/number/call)',
    code: '# Title\n\nSome `inline code` and **bold**.\n\n- item\n',
    kinds: ['s', 'p', 'x'], absent: ['k', 'c', 'n', 'f', 't'],
  },
]

for (const fx of LANG_FIXTURES) {
  check(fx.name, () => {
    const lang = /^fixtures: (\S+) produces/.exec(fx.name)[1]
    const tokens = highlight(fx.code, lang)
    assert.ok(tokens.length > 0, 'the fixture must tokenize')
    // lossless: the rendered code is the input verbatim
    assert.equal(textOf(tokens), fx.code, 'token texts must concatenate back to the input')
    const kinds = kindsOf(tokens)
    for (const k of fx.kinds) assert.ok(kinds.has(k), `expected kind ${k} in the ${lang} fixture`)
    for (const k of fx.absent) assert.ok(!kinds.has(k), `kind ${k} must not appear in the ${lang} fixture`)
  })
}

check('aliases: language names resolve case-insensitively (js/javascript/mjs/cjs, ts/typescript, py/python, bash/shell/zsh, htm/xml/svg, golang, rs, c++/cc/hpp, cs/c#, yml, md)', () => {
  const jsCode = 'const a = 1;\n'
  for (const alias of ['js', 'JS', 'Js', 'javascript', 'JavaScript', 'mjs', 'MJS', 'cjs', ' CJS ']) {
    assert.deepEqual(highlight(jsCode, alias), highlight(jsCode, 'js'), `alias ${alias} must resolve like js`)
  }
  const tsCode = 'let a: number = 1;\n'
  for (const alias of ['ts', 'TS', 'typescript', 'TypeScript']) {
    assert.deepEqual(highlight(tsCode, alias), highlight(tsCode, 'ts'), `alias ${alias} must resolve like ts`)
  }
  const pyCode = 'def f():\n    return 1\n'
  for (const alias of ['py', 'PY', 'python', 'Python', ' py ']) {
    assert.deepEqual(highlight(pyCode, alias), highlight(pyCode, 'py'), `alias ${alias} must resolve like py`)
  }
  const shCode = 'if true; then\n    echo "x"\nfi\n'
  for (const alias of ['sh', 'bash', 'BASH', 'shell', 'zsh', 'Zsh']) {
    assert.deepEqual(highlight(shCode, alias), highlight(shCode, 'sh'), `alias ${alias} must resolve like sh`)
  }
  const htmlCode = '<div class="a">x</div>\n'
  for (const alias of ['html', 'htm', 'HTM', 'xml', 'svg', 'SVG', 'Xml']) {
    assert.deepEqual(highlight(htmlCode, alias), highlight(htmlCode, 'html'), `alias ${alias} must resolve like html`)
  }
  const goCode = 'func main() {}\n'
  for (const alias of ['go', 'golang', 'Go']) {
    assert.deepEqual(highlight(goCode, alias), highlight(goCode, 'go'), `alias ${alias} must resolve like go`)
  }
  const rsCode = 'fn main() {}\n'
  for (const alias of ['rs', 'rust', 'Rust']) {
    assert.deepEqual(highlight(rsCode, alias), highlight(rsCode, 'rs'), `alias ${alias} must resolve like rust`)
  }
  const cppCode = 'class A {};\n'
  for (const alias of ['cpp', 'c++', 'C++', 'cc', 'hpp', 'CC']) {
    assert.deepEqual(highlight(cppCode, alias), highlight(cppCode, 'cpp'), `alias ${alias} must resolve like cpp`)
  }
  const cCode = 'int main() { return 0; }\n'
  for (const alias of ['c', 'h', 'C']) {
    assert.deepEqual(highlight(cCode, alias), highlight(cCode, 'c'), `alias ${alias} must resolve like c`)
  }
  const csCode = 'class A {}\n'
  for (const alias of ['cs', 'csharp', 'C#', 'c#', 'CSharp']) {
    assert.deepEqual(highlight(csCode, alias), highlight(csCode, 'csharp'), `alias ${alias} must resolve like csharp`)
  }
  const yamlCode = 'a: 1\n'
  for (const alias of ['yaml', 'yml', 'YAML', 'YML']) {
    assert.deepEqual(highlight(yamlCode, alias), highlight(yamlCode, 'yaml'), `alias ${alias} must resolve like yaml`)
  }
  const mdCode = '# T\n'
  for (const alias of ['md', 'markdown', 'MD', 'Markdown']) {
    assert.deepEqual(highlight(mdCode, alias), highlight(mdCode, 'md'), `alias ${alias} must resolve like md`)
  }
  const phpCode = '<?php echo 1;\n'
  assert.deepEqual(highlight(phpCode, 'PHP'), highlight(phpCode, 'php'), 'PHP must resolve like php')
  const jsonCode = '{"a":1}\n'
  assert.deepEqual(highlight(jsonCode, 'JSON'), highlight(jsonCode, 'json'), 'JSON must resolve like json')
  const jsxCode = 'const a = <b>x</b>;\n'
  assert.deepEqual(highlight(jsxCode, 'JSX'), highlight(jsxCode, 'jsx'), 'JSX must resolve like jsx')
  const tsxCode = 'const a = <b>x</b>;\n'
  assert.deepEqual(highlight(tsxCode, 'TSX'), highlight(tsxCode, 'tsx'), 'TSX must resolve like tsx')
  const sqlCode = 'SELECT 1;\n'
  assert.deepEqual(highlight(sqlCode, 'SQL'), highlight(sqlCode, 'sql'), 'SQL must resolve like sql')
  const cssCode = 'a { color: red; }\n'
  assert.deepEqual(highlight(cssCode, 'CSS'), highlight(cssCode, 'css'), 'CSS must resolve like css')
  const javaCode = 'class A {}\n'
  assert.deepEqual(highlight(javaCode, 'Java'), highlight(javaCode, 'java'), 'Java must resolve like java')
})

check('unknown or missing language: exactly one plain token, text verbatim', () => {
  const code = 'const a = 1;\n'
  for (const lang of ['brainfuck', '', '   ', 'javascript2', 'nu', 'ruby', 'perl']) {
    const tokens = highlight(code, lang)
    assert.equal(tokens.length, 1, `lang ${JSON.stringify(lang)} must give one token`)
    assert.equal(tokens[0].t, 'x')
    assert.equal(tokens[0].text, code)
  }
  // missing language (undefined / null): the tool-result .codebox path
  assert.deepEqual(highlight(code, undefined), [{ t: 'x', text: code }])
  assert.deepEqual(highlight(code, null), [{ t: 'x', text: code }])
  assert.deepEqual(highlight('', 'js'), [], 'empty input gives no tokens')
  assert.deepEqual(highlight('', undefined), [])
})

check('a string containing // or # stays a string (js, python, bash, php)', () => {
  // js: the URL inside the string keeps its // and #, the real comment is separate
  const js = highlight('const u = "http://x#y"; // real\n', 'js')
  const jsStr = js.filter((t) => t.t === 's').map((t) => t.text)
  assert.ok(jsStr.includes('"http://x#y"'), 'the string token must keep http://x#y whole')
  const jsC = js.filter((t) => t.t === 'c').map((t) => t.text)
  assert.deepEqual(jsC, ['// real'], 'only the real comment may be a comment token')
  // python: '#' inside the string stays text; the trailing # starts the comment
  const py = highlight('x = "# not comment" # real\n', 'py')
  assert.ok(py.some((t) => t.t === 's' && t.text === '"# not comment"'), 'the python string must keep its #')
  assert.deepEqual(py.filter((t) => t.t === 'c').map((t) => t.text), ['# real'])
  // bash: same rule inside double quotes
  const sh = highlight('echo "# hi" # real\n', 'sh')
  assert.ok(sh.some((t) => t.t === 's' && t.text === '"# hi"'), 'the bash string must keep its #')
  assert.deepEqual(sh.filter((t) => t.t === 'c').map((t) => t.text), ['# real'])
  // php: '#' inside the string stays text, // is the real comment
  const php = highlight('$s = "# hash"; // real\n', 'php')
  assert.ok(php.some((t) => t.t === 's' && t.text === '"# hash"'), 'the php string must keep its #')
  assert.deepEqual(php.filter((t) => t.t === 'c').map((t) => t.text), ['// real'])
  // positive control: the same shapes OUTSIDE strings do tokenize as comments
  assert.ok(highlight('# real\n', 'py').some((t) => t.t === 'c'), 'a bare # line is a python comment')
  assert.ok(highlight('# real\n', 'sh').some((t) => t.t === 'c'), 'a bare # line is a bash comment')
  assert.ok(highlight('echo a#b\n', 'sh').every((t) => t.t !== 'c'), 'a # glued to a word is not a bash comment')
  assert.ok(highlight('key: a#b\n', 'yaml').every((t) => t.t !== 'c'), 'a # glued to a word is not a yaml comment')
})

check('unterminated strings and comments end at the end of the input without hanging (time bound)', () => {
  const deadline = (fn, ms) => {
    const t0 = Date.now()
    const r = fn()
    const dt = Date.now() - t0
    assert.ok(dt < ms, `the scan took ${dt}ms, bound ${ms}ms`)
    return r
  }
  // js: an unterminated string (no newline, no close quote) ends at EOF
  const a = deadline(() => highlight('const s = "abc', 'js'), 2000)
  assert.equal(a[a.length - 1].t, 's')
  assert.equal(a[a.length - 1].text, '"abc')
  assert.equal(textOf(a), 'const s = "abc')
  // js: an unterminated block comment ends at EOF
  const b = deadline(() => highlight('/* abc', 'js'), 2000)
  assert.deepEqual(b, [{ t: 'c', text: '/* abc' }])
  // python: an unterminated triple-quoted string ends at EOF
  const c = deadline(() => highlight('x = """abc', 'py'), 2000)
  assert.equal(c[c.length - 1].t, 's')
  assert.equal(c[c.length - 1].text, '"""abc')
  // html: an unterminated comment ends at EOF
  const d = deadline(() => highlight('<!-- abc', 'html'), 2000)
  assert.deepEqual(d, [{ t: 'c', text: '<!-- abc' }])
  // a 150 KB unterminated string and a 150 KB unterminated block comment
  // both finish well inside the bound (linear scan, no hang)
  const bigStr = deadline(() => highlight('"' + 'a'.repeat(150000), 'js'), 3000)
  assert.equal(bigStr.length, 1)
  assert.equal(bigStr[0].t, 's')
  assert.equal(bigStr[0].text.length, 150001)
  const bigComment = deadline(() => highlight('/*' + 'a'.repeat(150000), 'js'), 3000)
  assert.equal(bigComment.length, 1)
  assert.equal(bigComment[0].t, 'c')
  // an unterminated string that stops at a newline: the rest still scans
  const e = deadline(() => highlight('const s = "abc\nconst ok = 1;\n', 'js'), 2000)
  assert.ok(e.some((t) => t.t === 's' && t.text === '"abc'))
  assert.ok(e.some((t) => t.t === 'n' && t.text === '1'))
})

check('review: non-ASCII words stay plain text, never one punctuation token per letter', () => {
  const md = highlight('# Titlu \u0103\u00ee\u0219\u021b', 'md')
  assert.ok(md.every((t) => !(t.t === 'p' && /\p{L}/u.test(t.text))), JSON.stringify(md))
  assert.equal(textOf(md), '# Titlu \u0103\u00ee\u0219\u021b')
  // a keyword still wins next to a non-ASCII identifier
  const js = highlight('const \u00e9t\u00e9 = 1', 'js')
  assert.deepEqual(js.slice(0, 1), [{ t: 'k', text: 'const' }])
  assert.ok(js.some((t) => t.t === 'x' && t.text.includes('\u00e9t\u00e9')))
  // positive control: real punctuation is still a p token
  assert.ok(md.some((t) => t.t === 'p' && t.text === '#'))
})

check('inputs over 200 KB are not highlighted: one plain token (the limit boundary is exclusive)', () => {
  // over the limit, even keyword-rich code, is one plain token
  const unit = 'let value = 1; // pad pad pad\n'
  let big = ''
  while (big.length <= HIGHLIGHT_MAX_INPUT) big += unit
  big = big.slice(0, HIGHLIGHT_MAX_INPUT + 1)
  const over = highlight(big, 'js')
  assert.equal(over.length, 1, 'over 200 KB must give exactly one token')
  assert.equal(over[0].t, 'x')
  assert.equal(over[0].text, big, 'the plain token must be the input verbatim')
  // at the limit the same code IS highlighted (the boundary is exclusive)
  const atLimit = big.slice(0, HIGHLIGHT_MAX_INPUT)
  const tokens = highlight(atLimit, 'js')
  assert.ok(tokens.length > 1, 'at the limit the code must still be tokenized')
  assert.equal(textOf(tokens), atLimit)
})

check('<script> text in a code block becomes text spans, never an element (fake document, no DOM)', () => {
  // a hand-rolled fake document: the test proves the renderer only ever
  // creates <span> elements and fills them through textContent
  const makeEl = (tag) => {
    const el = {
      tag, attrs: {}, children: [], _text: '',
      setAttribute(k, v) { el.attrs[k] = v },
      appendChild(c) { el.children.push(c); return c },
      get textContent() { return el._text + el.children.map((c) => c.textContent).join('') },
      set textContent(v) { el._text = String(v); el.children = [] },
    }
    madeTags.push(tag)
    return el
  }
  const madeTags = []
  const fakeDoc = { createElement: makeEl }
  const hadDoc = typeof globalThis.document !== 'undefined'
  globalThis.document = fakeDoc
  try {
    // html code carrying a script tag: every token is a span, the text is
    // verbatim, and no <script> element is ever created
    const box = makeEl('div')
    renderCodeTokens(box, '<script>alert(1)</script>', 'html')
    assert.ok(!madeTags.includes('script'), 'the renderer must never create a script element')
    assert.ok(madeTags.length > 0, 'the renderer must create spans')
    assert.ok(madeTags.every((t) => t === 'span' || t === 'div'), 'only span elements (plus the test box)')
    assert.equal(box.textContent, '<script>alert(1)</script>', 'the text must stay verbatim')
    assert.ok(box.children.length > 0)
    for (const child of box.children) {
      assert.ok(child.attrs['data-t'], 'every span must carry the data-t attribute')
    }
    // the plain path (unknown language): textContent only, no spans at all
    const plainBox = makeEl('div')
    madeTags.length = 0
    renderCodeTokens(plainBox, 'const a = 1;', 'brainfuck')
    assert.equal(plainBox.textContent, 'const a = 1;')
    assert.equal(madeTags.length, 0, 'the plain path must not create any element')
    // a highlighted block (js): spans with data-t, text verbatim
    const jsBox = makeEl('div')
    madeTags.length = 0
    renderCodeTokens(jsBox, 'const a = "x"; // c\n', 'js')
    assert.equal(jsBox.textContent, 'const a = "x"; // c\n')
    assert.ok(madeTags.filter((t) => t === 'span').length >= 4, 'js code must produce several spans')
  } finally {
    if (!hadDoc) delete globalThis.document
  }
})

/* ============ row 42 part 7: the diff tokenizer (highlight diff/patch) ============ */

check('diff: - lines are dm, + lines are dp, headers and hunks muted, texts verbatim', () => {
  const diff = [
    'diff --git a/x.ts b/x.ts',
    'index 1111111..2222222 100644',
    '--- a/x.ts',
    '+++ b/x.ts',
    '@@ -1,3 +1,4 @@',
    ' context line',
    '-removed line',
    '+added line',
    '+another added',
  ].join('\n')
  const tokens = highlight(diff, 'diff')
  assert.equal(tokens.map((t) => t.text).join(''), diff, 'the concatenated token texts are the input verbatim')
  // the five header lines merge into one muted 'c' token
  const head = tokens[0]
  assert.equal(head.t, 'c', 'the file headers merge into one muted token')
  assert.ok(head.text.includes('@@') && head.text.includes('--- a/x.ts'), head.text)
  const ctx = tokens.find((t) => t.text.includes('context line'))
  assert.equal(ctx.t, 'x', 'a context line stays plain')
  const dm = tokens.find((t) => t.text.includes('removed line'))
  assert.equal(dm.t, 'dm', 'a - line is a dm token')
  const dp = tokens.find((t) => t.text.includes('added line'))
  assert.equal(dp.t, 'dp', 'a + line is a dp token')
  assert.ok(dp.text.includes('another added'), 'adjacent + lines merge into one dp token')
})

check('diff: the patch alias and the case-insensitive name work; an all-context diff is one plain token', () => {
  assert.equal(highlight('-a\n+b', 'patch')[0].t, 'dm')
  assert.equal(highlight('-a\n+b', 'DIFF')[0].t, 'dm')
  const allContext = highlight('line one\nline two\n', 'diff')
  assert.equal(allContext.length, 1, 'an all-context diff collapses to one token')
  assert.equal(allContext[0].t, 'x')
  assert.equal(allContext[0].text, 'line one\nline two\n')
})

check('diff: the approval mini-diff (prompts.ts confirmPreview) colours its marker lines', () => {
  // the edit_file preview: "Edit path:", then the - old and + new lines
  const preview = 'Edit src/a.ts:\n- const a = 1\n+ const a = 2\n- ...'
  const tokens = highlight(preview, 'diff')
  assert.equal(tokens[0].t, 'x', 'the Edit path header line stays plain')
  assert.ok(tokens.filter((t) => t.t === 'dm').length >= 2, 'both - lines are dm')
  assert.ok(tokens.filter((t) => t.t === 'dp').length >= 1, 'the + line is dp')
  assert.equal(tokens.map((t) => t.text).join(''), preview, 'verbatim')
})

check('diff: an unknown language still degrades to one plain token (no diff colouring)', () => {
  const tokens = highlight('-a\n+b', 'nope-not-a-lang')
  assert.equal(tokens.length, 1)
  assert.equal(tokens[0].t, 'x')
  // positive control: the same input under the diff alias is NOT plain
  assert.notEqual(highlight('-a\n+b', 'diff')[0].t, 'x')
})

check('guard: highlight.ts assigns no innerHTML and no className (row 04 XSS rule, positive controls included)', () => {
  const src = readFileSync(join(scriptDir, '../src/renderer/src/highlight.ts'), 'utf8')
  // positive controls: both patterns must catch a violation written here
  const innerRe = /\.innerHTML\s*=/
  assert.ok(innerRe.test('el.innerHTML = modelText'), 'the innerHTML pattern must match a sample violation')
  assert.ok(!innerRe.test(src), 'highlight.ts must not assign innerHTML')
  const classRe = /\.className\s*=/
  assert.ok(classRe.test("x.className = 'brand-new-class'"), 'the className pattern must match a sample violation')
  assert.ok(!classRe.test(src), 'highlight.ts must not assign className (frozen visual language)')
  // the DOM half must not touch the document at module load: the import
  // above worked in Node with no DOM, re-affirm the environment
  assert.equal(typeof document, 'undefined')
  assert.equal(typeof window, 'undefined')
})

await Promise.all(pending)
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
console.log('ALL_HIGHLIGHT_TESTS_PASSED')