/* Guard tests for the run card's playful status (task 2026-12-17): the card
   markup and the CSS invariants the spec names, checked by reading the
   source files - the repo has no DOM test harness and the task forbids new
   dependencies, so these are source guards. Every absence guard carries a
   positive control: the same pattern must match a violation the test writes
   itself before it is allowed to clear the real file. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const runCard = at('../src/renderer/src/domains/chat/internal/runCard.ts')
const runStages = at('../src/renderer/src/domains/chat/internal/runStages.ts')
const runActivity = at('../src/renderer/src/domains/chat/internal/runActivity.ts')
const trajectory = at('../src/renderer/src/domains/chat/internal/trajectory.ts')
const css = at('../src/renderer/index.html')

/** The guard pattern must catch a violation before it can clear the file. */
function guards(rx, text, sample) {
  assert.ok(rx.test(sample), 'positive control: the pattern must match the sample violation')
  assert.ok(!rx.test(text), 'guard: the pattern must not match the real file')
}

test('header has no stage pills left', () => {
  guards(/rs-pill|data-stage-time|CHECK_ICON/, runCard, '<span class="rs-pills"><span class="rs-time"></span></span>')
  assert.ok(/class="agent-mark run-mark"/.test(runCard), 'the purr mark stays in the header')
  assert.ok(/tok\/s/.test(runCard), 'the tok/s figure lives in the footer row (owner 2026-12-19 moved it off the header)')
  // owner 2026-12-17: the cat glyph shows once - the static logo next to the
  // wordmark was removed so the animated one is the only cat on the card
  assert.equal((runCard.match(/\$\{LOGO_SVG\}/g) ?? []).length, 1, 'the cat glyph appears once in the card header')
})

test('cat glyph animates in CSS on the existing logo', () => {
  assert.ok(/@keyframes cat-bob\{/.test(css), 'the bob keyframes exist')
  assert.ok(/\.run-card\[data-status="running"\] \.run-mark svg\{[^}]*animation:cat-bob/.test(css), 'the mark logo bobs while the run works')
  assert.ok(/class="agent-mark run-mark">\$\{LOGO_SVG\}/.test(runCard), 'the mark carries the existing logo, not a new file')
  // owner 2026-12-17: no "purr" wordmark beside the mood - the logo alone,
  // the rotating text carries the words while the run works
  assert.ok(/class="agent-mark run-mark">\$\{LOGO_SVG\}<\/span>/.test(runCard), 'the mark is the logo alone')
})

test('mood lines rotate in the spec order', () => {
  const want = ['Purring…', 'Sniffing files…', 'Chasing the bug…', 'Meow-thinking…', 'Kneading the code…', 'Stalking the answer…', 'Napping on the keyboard…']
  let from = 0
  for (const w of want) {
    const i = runCard.indexOf(w)
    assert.ok(i >= from, 'the mood line ' + w + ' is present, in order')
    from = i + 1
  }
  assert.ok(/setInterval\(tickRunMoods, 2500\)/.test(runCard), 'the rotation runs every 2.5 s')
})

test('owner 2026-12-18: the open call lives on the live line under the bar, not in the header', () => {
  // positive control: the pattern does find a violation when one exists
  assert.ok(/class="run-now"/.test('<span class="run-now">Reading a</span>'), 'positive control')
  assert.ok(!/class="run-now"/.test(runCard), 'the header no longer repeats the open call')
  assert.ok(/syncStepsLine\(steps, m\)/.test(runCard), 'the live line under the bar is synced with the run')
})

test('owner 2026-12-17: no seconds on the card - no elapsed node, no ticker rewrite', () => {
  // positive control: the pattern does find a violation when one exists
  assert.ok(/data-role="run-elapsed"/.test('<span data-role="run-elapsed">5.9s</span>'), 'positive control')
  assert.ok(!/data-role="run-elapsed"/.test(runCard), 'the elapsed node is gone')
  assert.ok(!/run-elapsed/.test(css), 'the elapsed style is gone')
  assert.ok(!/elapsed\.textContent/.test(runCard), 'the ticker no longer rewrites an elapsed node')
})

test('ended line shows only the status word, no total', () => {
  assert.ok(/m\.status === 'stopped' \? 'stopped' : m\.endedWithError === true \? 'error' : ''/.test(runCard), 'the word comes from stopped or endedWithError')
  const endedBranch = runCard.slice(runCard.indexOf('const word ='), runCard.indexOf('top.innerHTML'))
  assert.ok(!/run-mood|rs-cat|run-status/.test(endedBranch), 'the ended line carries no cat or mood')
  assert.ok(!/fmtStageTime/.test(endedBranch), 'the ended line carries no total')
  // positive control for the absence pin above
  assert.ok(/fmtStageTime/.test('const x = fmtStageTime(sv.totalMs)'), 'positive control')
})

test('bar pulses while running and fills at the end', () => {
  guards(/doneStages/, runCard, "const doneStages = sv.stages.filter((x) => x.state === 'done').length")
  assert.ok(/fill\.style\.width = '100%'/.test(runCard), 'the bar is full once the run ended')
  assert.ok(/fill\.classList\.add\('indet'\)/.test(runCard), 'while running the bar takes the pulse class')
  assert.ok(/\.run-bar>div\.indet\{width:100%;animation:pulse/.test(css), 'the pulse class animates with the existing keyframes')
})

test('reduced motion kills the animations', () => {
  assert.ok(/@media \(prefers-reduced-motion:reduce\)\{\s*\*\{animation:none !important/.test(css), 'the existing block stops every animation')
})

test('the total comes from computeStages alone', () => {
  assert.ok(/computeStages\(m, now\)/.test(runCard), 'the header reads the one timeline')
  assert.ok(/sv\.totalMs/.test(runCard), 'header times are sv.totalMs')
  assert.ok(/computeStages\(m, Date\.now\(\)\)\.totalMs/.test(runActivity), 'the summary chip reads the same')
})

test('runActivity and trajectory still read runStages', () => {
  assert.ok(/from '\.\/runStages'/.test(runActivity), 'runActivity imports runStages')
  assert.ok(/from '\.\/runStages'/.test(trajectory), 'trajectory imports runStages')
  guards(/rs-pill/, runActivity, '<span class="rs-pill done"></span>')
})

test('renderer only: no main or node imports in the card', () => {
  guards(/from '(node:|electron)/, runCard, "import { app } from 'electron'")
})

test('no em or en dash in the changed files', () => {
  guards(/[\u2013\u2014]/, runCard + runStages + css, 'a \u2014 dash')
})

test('rotation writes text nodes in place', () => {
  const tick = runCard.slice(runCard.indexOf('function tickRunMoods'))
  assert.ok(/el\.textContent = MOODS\[next % MOODS\.length\]/.test(tick), 'the mood node is rewritten, not re-rendered')
  assert.ok(!/renderMessages\(/.test(tick), 'the tickers never re-render the card')
})