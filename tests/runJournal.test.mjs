import test from 'node:test'
import assert from 'node:assert/strict'
import { journalText, recordEvictedTurn } from '../src/shared/runJournal.ts'

test('the rolling journal is bounded, prioritizes recent changes and excludes source bodies', () => {
  const state = { changes: [], commands: [], other: [] }
  for (let i = 0; i < 30; i++) {
    recordEvictedTurn(state, JSON.stringify({ tool: 'write_file', args: { path: `file-${i}.ts`, content: 'SOURCE_BODY_NOT_FOR_JOURNAL' } }), 'OBSERVATION from write_file:\nCreated file')
    recordEvictedTurn(state, JSON.stringify({ tool: 'run_shell', args: { command: `npm run check:${i}` } }), 'OBSERVATION from run_shell (compacted): run_shell exited with code 1.')
    recordEvictedTurn(state, JSON.stringify({ tool: 'read_file', args: { path: `file-${i}.ts` } }), 'OBSERVATION from read_file:\nContent of source file')
  }
  assert.deepEqual(Object.values(state).map((items) => items.length), [4, 4, 4])
  assert.ok(state.commands.some((entry) => entry.includes('code 1')))
  const text = journalText(state, 800)
  assert.ok(text.length <= 800)
  assert.ok(text.includes('file-29.ts'))
  assert.ok(!text.includes('SOURCE_BODY_NOT_FOR_JOURNAL'))
  assert.equal(journalText(state, 0), '')
})
