/* runtime-impact (npm run test:impact) replays the 0.1.8 release run
   (owner 2026-12-19): eleven runtime checks broke between release 0.1.7
   (17ec93b) and 598688a, every one by a behaviour change with its tokens
   still in place, and the removed-token scan saw none of them. The touched
   tokens and the behaviour areas must flag all eleven, most of them near
   the top. Needs the private history (the public export has one commit):
   skipped where the two commits are missing. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const has = (ref) => {
  try { execFileSync('git', ['cat-file', '-e', `${ref}^{commit}`], { cwd: root, stdio: 'ignore' }); return true } catch { return false }
}
const replayable = has('17ec93b') && has('598688a')

const BROKEN = [
  'V26 switch: back on the streaming session',
  'V38: mid-stream a closed fence',
  'row34 A1: at 1280x800',
  'row34 A1: at 1280x600',
  'row42-10: the inline html script runs',
  'row42-10 (review 1 F2)',
  'row58 part 1 (b)',
  'row58 part 1 (c)',
  'row47-6a',
  'V56a part 2: on a remote',
  'slow engine: the live tok/s',
]

test('the impact scan flags every check the 0.1.8 run broke', { skip: !replayable && 'the private history is not here' }, () => {
  const out = execFileSync(process.execPath, ['scripts/runtime-impact.mjs', '--base', '17ec93b', '--head', '598688a', '--tests-at', '598688a', '--top', '1000'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const ranked = out.split('\n').filter((l) => /^ {2}\[\d+\] /.test(l))
  const rankOf = (name) => ranked.findIndex((l) => l.includes(name))
  const ranks = Object.fromEntries(BROKEN.map((n) => [n, rankOf(n)]))
  for (const [n, r] of Object.entries(ranks)) assert.ok(r >= 0, `flagged: ${n} (${JSON.stringify(ranks)})`)
  const top60 = Object.values(ranks).filter((r) => r < 60).length
  assert.ok(top60 >= 9, `at least 9 of the 11 in the default top 60, got ${top60}: ${JSON.stringify(ranks)}`)
  assert.ok(/RUNTIME_IMPACT_DONE \(\d+ tokens? to review, \d+ checks? flagged, \d+ page scripts? that cannot parse\)/.test(out), 'the closing line names the counts')
  // the V56a part 2 probe of 598688a lost its backslash (/tok\/s/ inside a
  // template became /tok/s/): both reads are named, by line
  assert.ok(/verify-runtime\.mjs:12856 .*Unexpected token/.test(out) && /verify-runtime\.mjs:12872 .*Unexpected token/.test(out),
    'the syntax pass names the two broken page scripts')
})

test('the current test scripts send only page scripts that parse', () => {
  const out = execFileSync(process.execPath, ['scripts/runtime-impact.mjs', ...(replayable ? ['--base', '17ec93b'] : ['--base', 'HEAD'])],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  assert.match(out, /, 0 page scripts that cannot parse\)/, out.split('PAGE SCRIPTS')[1]?.slice(0, 400) ?? '')
})
