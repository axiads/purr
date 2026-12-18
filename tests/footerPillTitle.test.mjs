/* Guard test for the footer model pill (owner 2026-12-18): the pill shows
   the provider title alone ('Qwen 4'), not 'title · model'; the model name
   stays reachable in the tooltip and in the panel. Source guard, with a
   positive control. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const src = readFileSync(fileURLToPath(new URL('../src/renderer/src/domains/providers/internal/footer.ts', import.meta.url)), 'utf8')

test('the pill renders the provider title alone when a model is named', () => {
  const wired = /pill\.model \? `<b>\$\{esc\(pill\.where\)\}<\/b>`/
  assert.ok(wired.test('x = pill.model ? `<b>${esc(pill.where)}</b>` : y'), 'control: the pattern sees the title-only render')
  assert.ok(wired.test(src), 'footer.ts renders only the provider title in the pill')
  assert.ok(!/pill\.where\} · <b>/.test(src), 'the pill no longer appends the model name')
})

test('the pill carries the picker local/cloud mark, one definition for both', () => {
  const picker = readFileSync(fileURLToPath(new URL('../src/renderer/src/domains/providers/internal/picker.ts', import.meta.url)), 'utf8')
  const icons = readFileSync(fileURLToPath(new URL('../src/renderer/src/domains/providers/internal/groupIcons.ts', import.meta.url)), 'utf8')
  assert.ok(/pill-ico st-\$\{dotState\}" aria-hidden="true">\$\{mark\}/.test(src), 'the pill renders the mark span before the title, coloured by the state')
  assert.ok(/LOCAL_GROUP_ICON, CLOUD_GROUP_ICON/.test(src) && /LOCAL_GROUP_ICON, CLOUD_GROUP_ICON/.test(picker), 'both places import the one definition')
  assert.ok(/rect x="3" y="4" width="18" height="12"/.test(icons), 'the definition carries the computer glyph')
  assert.ok(!/rect x="3" y="4" width="18" height="12"/.test(picker), 'control+real: the picker no longer inlines its own copy')
  assert.ok(/providerIsLocal/.test(picker) && /providerIsLocal/.test(src), 'the local/cloud decision has one function, used by both')
})

test('the model name stays reachable: tooltip and panel keep it', () => {
  const titleKeeps = /\$\{i\.model \? `, model \$\{i\.model\}` : ''\}/
  const uxFixes = readFileSync(fileURLToPath(new URL('../src/shared/uxFixes.ts', import.meta.url)), 'utf8')
  assert.ok(titleKeeps.test(uxFixes), 'control+real: footerPill title still names the model')
  assert.ok(/#modelMeta/.test(src), 'the panel model line still renders')
})

test('owner 2026-12-18: no status dot on the pill; the icon is filled green or red by the state', () => {
  const html = readFileSync(fileURLToPath(new URL('../src/renderer/index.html', import.meta.url)), 'utf8')
  assert.ok(html.includes('#modelPill #engineDot{display:none;}'), 'the dot is hidden')
  assert.ok(html.includes('.pill .pill-ico svg{fill:currentColor;}'), 'the icon is filled, not only outlined')
  assert.ok(html.includes('.pill .pill-ico.st-ok,.pill .pill-ico.st-run,.pill .pill-ico.st-wait{color:var(--ok);}'), 'reachable is green')
  assert.ok(html.includes('.pill .pill-ico.st-off{color:var(--bad);}'), 'offline is red')
  assert.ok(/dotState = pill\.state === 'none' \|\| pill\.state === 'offline' \? 'off'/.test(src), 'none and offline map to red')
})
