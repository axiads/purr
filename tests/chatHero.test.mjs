/* Guard tests for the empty chat's greeting (owner 2026-12-18): a session
   without messages shows the centered mark and one greeting line in the
   middle column, with the engine card or the offline notice below it.
   Source guards, like the rest of the repo's tests: no DOM harness, no new
   dependencies. Every guard carries a positive control. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const messages = at('../src/renderer/src/domains/chat/internal/messages.ts')
const html = at('../src/renderer/index.html')

const heroInEmptyBranch = /if \(!s\.messages\.length\) \{[\s\S]*?box\.appendChild\(chatHero\(\)\)/
const heroMarkup = /chat-hero-logo">\$\{LOGO_SVG\}/
const heroStyles = /\.chat-hero\{[^}]*align-items:center[^}]*justify-content:center[^}]*\}/

test('the empty session appends the greeting hero', () => {
  assert.ok(heroInEmptyBranch.test('if (!s.messages.length) {\n  box.appendChild(chatHero())'), 'control: the pattern sees a hero in the empty branch')
  assert.ok(heroInEmptyBranch.test(messages), 'renderMessages appends the hero while the session has no message')
})

test('the hero is the purr mark with a greeting line', () => {
  assert.ok(heroMarkup.test('<div class="chat-hero-logo">${LOGO_SVG}</div>'), 'control: the pattern sees the mark')
  assert.ok(heroMarkup.test(messages), 'the hero carries the purr logo')
  assert.ok(/chat-hero-title">Hi, how can I help you\?</.test(messages), 'the greeting line is there')
})

test('the hero is centered by its own styles', () => {
  assert.ok(heroStyles.test('.chat-hero{display:flex;align-items:center;justify-content:center;}'), 'control: the pattern sees centered flex styles')
  assert.ok(heroStyles.test(html), 'the hero styles center it in the column')
})