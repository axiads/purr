/* Guard test for the settings gear's place in the shell (owner 2026-12-18):
    the gear moved from the sidebar brand row up to the topbar, sitting
    between the theme toggle and the files panel toggle. Source guard, like
    the rest of the repo's tests: no DOM harness, no new dependencies.
    Every guard carries a positive control. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const html = at('../src/renderer/index.html')

/** true when theme, then settings, then the files panel toggle appear in
    that order inside `text` (all three present) */
const orderOk = (text) => {
  const theme = text.indexOf('id="btnTheme"')
  const settings = text.indexOf('id="btnSettings"')
  const right = text.indexOf('id="btnRightToggle"')
  return theme !== -1 && settings !== -1 && right !== -1 && theme < settings && settings < right
}

const headerBlock = (text) => text.slice(text.indexOf('<header>'), text.indexOf('</header>'))
const brandBlock = (text) => text.slice(text.indexOf('<div class="brand">'), text.indexOf('</div>', text.indexOf('<div class="brand">')))

test('the gear sits in the topbar between theme and the panel toggle', () => {
  const good = '<button id="btnTheme"></button><button id="btnSettings"></button><button id="btnRightToggle"></button>'
  const bad = '<button id="btnTheme"></button><button id="btnRightToggle"></button><button id="btnSettings"></button>'
  assert.ok(orderOk(good), 'control: the check sees the requested order')
  assert.ok(!orderOk(bad), 'control: the check rejects a gear outside the pair')
  assert.ok(orderOk(headerBlock(html)), 'the topbar holds theme, then settings, then the files panel toggle')
})

test('the gear is no longer in the sidebar brand row', () => {
  assert.ok(brandBlock('<div class="brand"><button id="btnSettings"></button></div>').includes('id="btnSettings"'), 'control: the slice sees a gear inside a brand row')
  assert.ok(!brandBlock(html).includes('id="btnSettings"'), 'the brand row no longer carries the gear')
})