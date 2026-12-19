import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// house pattern (credentialPersistence.test.mjs): the TS sources import each
// other without extensions; node's resolver needs the .ts suffix appended
registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context) } catch (error) {
      if (specifier.startsWith('.') && !/\.(ts|mjs|js|json)$/.test(specifier)) {
        return next(specifier + '.ts', context)
      }
      throw error
    }
  },
})

const {
  EXTRACT_PROMPT, EXTRACT_MAX_OPS, AGENT_LINE_MAX_CHARS, buildConversation, parseOps,
} = await import('../src/main/domains/memory/internal/memory.ts')
const shared = await import('../src/shared/memory.ts')

test('the extraction prompt is the grounded add-only contract (row 88, verbatim)', () => {
  // save only cross-session facts, never one-off task artifacts
  assert.ok(EXTRACT_PROMPT.includes('Save to memory only facts that apply to EVERY future session'))
  assert.ok(EXTRACT_PROMPT.includes('Never save what this task produced'))
  assert.ok(EXTRACT_PROMPT.includes('"User needs a landing page for a laser cutting company"'))
  assert.ok(EXTRACT_PROMPT.includes('"User writes in Romanian"'))
  // grounded in a user line; A lines are context only
  assert.ok(EXTRACT_PROMPT.includes('Each fact must come from a user line (U1, U2, ...)'))
  assert.ok(EXTRACT_PROMPT.includes("A lines are the assistant's own shortened replies, context only"))
  // [] is the normal answer
  assert.ok(EXTRACT_PROMPT.includes('then reply []'))
  // the reply shape and the cap; verify-runtime filters by the 'JSON array' phrase
  assert.ok(EXTRACT_PROMPT.includes('{"target":"user"|"notes","fact":"...","from":"U<n>"}'))
  assert.ok(EXTRACT_PROMPT.includes('At most 3 items.'))
  assert.ok(EXTRACT_PROMPT.includes('JSON array'))
  // positive control: the old op-based curator contract is gone
  assert.ok(!EXTRACT_PROMPT.includes('"op":"add"'))
  assert.ok(!EXTRACT_PROMPT.includes('At most 5 operations'))
})

test('buildConversation numbers the lines and shortens agent replies (row 88)', () => {
  const page = '<!DOCTYPE html><html><body><h1>Laser Cut Pro</h1>' + 'x'.repeat(5000) + '</body></html>'
  const userText = 'fa-mi un design html pentru o firma de taiere laser numita Laser Cut Pro ' + 'y'.repeat(400)
  const out = buildConversation([
    { role: 'user', text: userText },
    { role: 'agent', text: page },
    { role: 'agent', text: 'short reply' },
  ])
  const lines = out.split('\n')
  assert.equal(lines.length, 3)
  assert.equal(lines[0], `U1: ${userText}`)
  assert.equal(lines[1], `A1: ${page.slice(0, AGENT_LINE_MAX_CHARS)}...`)
  assert.ok(!out.includes('</body>'), 'the end of the page reached the curator')
  assert.equal(lines[2], 'A2: short reply')
})

test('parseOps keeps only adds grounded in a user line of this request (row 88)', () => {
  const conversation = 'U1: writes in Romanian\nA1: noted\nU2: prefers strict typing'
  // valid from U1 and U2 are kept, in order, with their target
  const kept = parseOps(
    '[{"target":"user","fact":"User writes in Romanian","from":"U1"},{"target":"notes","fact":"Prefers strict typing","from":"U2"}]',
    conversation,
  )
  assert.equal(kept.length, 2)
  assert.deepEqual(kept[0], { target: 'user', fact: 'User writes in Romanian' })
  assert.deepEqual(kept[1], { target: 'notes', fact: 'Prefers strict typing' })
  // positive controls: each ungrounded or non-add item is dropped
  assert.deepEqual(parseOps('[{"target":"user","fact":"x","from":"A1"}]', conversation), [], 'an A line')
  assert.deepEqual(parseOps('[{"target":"user","fact":"x","from":"U9"}]', conversation), [], 'no such user line')
  assert.deepEqual(parseOps('[{"target":"user","fact":"x"}]', conversation), [], 'a missing from')
  assert.deepEqual(parseOps('[{"op":"delete","id":"mem-1"}]', conversation), [], 'delete is ignored')
  assert.deepEqual(parseOps('[{"op":"update","id":"mem-1","fact":"x"}]', conversation), [], 'update is ignored')
  // more than EXTRACT_MAX_OPS items are cut to EXTRACT_MAX_OPS
  const many = JSON.stringify(Array.from({ length: 6 }, () => ({ target: 'user', fact: 'f', from: 'U1' })))
  assert.equal(parseOps(many, conversation).length, EXTRACT_MAX_OPS)
  assert.equal(EXTRACT_MAX_OPS, 3)
  // invalid JSON / no array is [], never a throw
  assert.deepEqual(parseOps('not json', conversation), [])
  assert.deepEqual(parseOps('{"a":1}', conversation), [])
})

test('formatMemoryBlocks builds the two blocks with fill headers and the footer last (row 88)', () => {
  const facts = [
    { id: 'u1', fact: 'User writes in Romanian.', scope: 'global', target: 'user', source: 'explicit', updatedAt: 100 },
    { id: 'n1', fact: 'Global note.', scope: 'global', target: 'notes', source: 'auto', updatedAt: 200 },
  ]
  // a General session: NOTES fills against the one global notes store (1,500)
  const block = shared.formatMemoryBlocks(facts, null)
  const lines = block.split('\n')
  assert.equal(lines.at(-1), shared.FACTS_BLOCK_FOOTER)
  assert.ok(lines[0].includes('USER PROFILE (who the user is)'))
  assert.ok(lines[0].includes('[2% - 24/1,000 chars]'))
  assert.ok(lines[1] === '- User writes in Romanian.')
  assert.ok(lines[2].includes('NOTES (your notes: environment, conventions)'))
  assert.ok(lines[2].includes('[1% - 12/1,500 chars]'))
  assert.ok(lines[3] === '- Global note.')
  // a user fact only lives in global: a user fact in a project scope is not shown
  const misplaced = [{ id: 'u2', fact: 'x', scope: 'proj1', target: 'user', source: 'explicit', updatedAt: 50 }]
  assert.equal(shared.formatMemoryBlocks(misplaced, 'proj1'), '')
  // no entries at all gives '' (no header, no footer)
  assert.equal(shared.formatMemoryBlocks([], 'proj1'), '')
  // an empty store gives no block: notes-only leaves out USER PROFILE
  const notesOnly = shared.formatMemoryBlocks([facts[1]], null)
  assert.ok(notesOnly.startsWith('NOTES'))
  assert.ok(!notesOnly.includes('USER PROFILE'))
  // a project session with both notes scopes fills NOTES against 3,000 chars
  const withProject = shared.formatMemoryBlocks(
    [facts[1], { id: 'n2', fact: 'Project note.', scope: 'proj1', target: 'notes', source: 'explicit', updatedAt: 300 }],
    'proj1',
  )
  const notesHeader = withProject.split('\n').find((l) => l.startsWith('NOTES'))
  assert.ok(notesHeader.includes('/3,000 chars]'))
})

test('formatMemoryBlocks keeps the newest up to a budget (row 88)', () => {
  // the user budget is 1,000; 300-char facts, newest first, stop at the budget
  const many = Array.from({ length: 8 }, (_, i) => ({
    id: `u${i}`, fact: `u${i}`.padEnd(300, 'x'), scope: 'global', target: 'user', source: 'explicit', updatedAt: 1000 + i,
  }))
  const block = shared.formatMemoryBlocks(many, null)
  const factLines = block.split('\n').filter((l) => l.startsWith('- '))
  // 3 facts fit (900 chars); the 4th would pass 1,000
  assert.equal(factLines.length, 3)
  // the newest are kept, newest first
  assert.ok(factLines[0].startsWith('- u7'))
  assert.ok(factLines[1].startsWith('- u6'))
  assert.ok(factLines[2].startsWith('- u5'))
  // positive control: the fill header reflects the kept total (900/1,000)
  assert.ok(block.split('\n')[0].includes('[90% - 900/1,000 chars]'))
})