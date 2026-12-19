/* Guard tests for the user bubble with attached images (owner 2026-12-19):
   a message sent with a picture showed the text bubble and the image row as
   two flex siblings, so the thumbnail sat beside the text. The images now
   ride inside the bubble under the text, as rounded cards. Source guards,
   like the rest of the repo's tests: no DOM harness, no new dependencies.
   Every guard carries a positive control. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const messages = at('../src/renderer/src/domains/chat/internal/messages.ts')
const html = at('../src/renderer/index.html')

const siblingAppend = /div\.appendChild\(imgs\)/
const insideBubble = /b\.appendChild\(imgs\)/
const rowClass = /imgs\.className = 'bubble-imgs'/
const columnRule = /\.msg\.user\{display:flex;flex-direction:column;align-items:flex-end;\}/
const rowRule = /\.bubble-imgs\{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;\}/
const cardRule = /\.bubble-imgs img\{max-width:240px;max-height:240px;border-radius:8px;cursor:zoom-in;display:block;border:1px solid var\(--surface-3\);\}/
const oldRowRule = /\.msg\.user\{display:flex;justify-content:flex-end;\}/
const mobileCap = /\.bubble-imgs img\{max-width:min\(240px,60vw\);max-height:min\(240px,60vw\);\}/

test('the attached images ride inside the user bubble', () => {
  assert.ok(siblingAppend.test('div.appendChild(imgs)'), 'control: the absence check sees a sibling row')
  assert.ok(!siblingAppend.test(messages), 'the image row is not a sibling of the bubble')
  assert.ok(insideBubble.test(messages), 'the image row is appended inside the bubble')
  assert.ok(rowClass.test(messages), 'the row carries its own class, not inline styles')
  assert.ok(!/imgs\.style\.cssText/.test(messages), 'the row has no inline styles left')
})

test('the user column stacks the bubble and the image row to the end', () => {
  assert.ok(oldRowRule.test('.msg.user{display:flex;justify-content:flex-end;}'), 'control: the absence check sees the old row rule')
  assert.ok(!oldRowRule.test(html), 'the user row is a column again')
  assert.ok(columnRule.test(html), 'the column aligns the bubble and the images to the end')
})

test('the images are rounded cards with a small-screen cap', () => {
  assert.ok(rowRule.test(html), 'the image row wraps with its own spacing')
  assert.ok(cardRule.test(html), 'each image is a rounded card with the surface border')
  assert.ok(mobileCap.test(html), 'the small-screen block caps the images too')
})