import test from 'node:test'
import assert from 'node:assert/strict'
import { ContextUsage, contextSafetyTokens, allocateAnswerTokens, estimateMessageTokens, usableContextWindow } from '../src/shared/contextPolicy.ts'

const prompt = [{ role: 'system', content: 'System instructions' }, { role: 'user', content: 'Fix the bug' }]

test('automatic safety scales down for small contexts and stays bounded on large ones', () => {
  assert.equal(contextSafetyTokens(8192), 512)
  assert.equal(contextSafetyTokens(32768), 2048)
  assert.equal(contextSafetyTokens(131072), 4096)
  for (const size of [64, 512, 2048, 8192, 32768, 131072, 1_000_000]) {
    const safety = contextSafetyTokens(size)
    const output = allocateAnswerTokens(size, safety, 8192)
    assert.ok(safety <= size / 8)
    assert.ok(safety + output <= size)
  }
  for (const unknown of [undefined, NaN, 0, -1, Infinity]) {
    assert.equal(usableContextWindow(unknown), 8192)
    assert.equal(contextSafetyTokens(unknown), 512)
  }
})

test('large protected tasks keep honest reply space without exceeding the output setting', () => {
  const answer = allocateAnswerTokens(8192, contextSafetyTokens(8192), 8192, 5000)
  assert.ok(answer >= 64 && answer < 8192)
  assert.ok(answer + 5000 + contextSafetyTokens(8192) <= 8192)
  assert.equal(allocateAnswerTokens(8192, 512, 512, 8000), 0)
  assert.equal(allocateAnswerTokens(8192, 512, NaN), 0)
})

test('reported prompt counts replace fallback only for the unchanged prefix, estimating new messages', () => {
  const usage = new ContextUsage()
  usage.record(prompt, 3200)
  const tail = [{ role: 'assistant', content: '{"tool":"read_file"}' }, { role: 'user', content: 'OBSERVATION from read_file:\nSource code' }]
  assert.equal(usage.estimate(prompt), 3200)
  assert.equal(usage.estimate([...prompt, ...tail]), 3200 + estimateMessageTokens(tail))
  assert.notEqual(usage.estimate(prompt), estimateMessageTokens(prompt))
})

test('compaction, changed system notes, edited tasks and removed history invalidate server counts', () => {
  const usage = new ContextUsage()
  usage.record(prompt, 5000)
  for (const messages of [
    [{ ...prompt[0], content: 'New system and summary' }, prompt[1]],
    [prompt[0], { ...prompt[1], content: 'A new task' }],
    prompt.slice(0, 1),
    [...prompt].reverse(),
  ]) assert.equal(usage.estimate(messages), estimateMessageTokens(messages))
})

test('measurements snapshot content, reject invalid counts and remain isolated between runs', () => {
  const usage = new ContextUsage()
  const request = prompt.map((message) => ({ ...message }))
  usage.record(request, 3000)
  request[0].content = 'Compacted in place'
  assert.equal(usage.estimate(request), estimateMessageTokens(request))
  assert.equal(new ContextUsage().estimate(prompt), estimateMessageTokens(prompt))
  for (const invalid of [undefined, 0, -1, NaN, Infinity]) {
    usage.record(prompt, invalid)
    assert.equal(usage.estimate(prompt), estimateMessageTokens(prompt))
  }
})

test('a corrective retry with unpersisted instructions cannot anchor an unrelated next turn', () => {
  const usage = new ContextUsage()
  usage.record([...prompt, { role: 'system', content: 'Correct your JSON' }], 3000)
  const next = [...prompt, { role: 'assistant', content: 'The repaired tool call' }]
  assert.equal(usage.estimate(next), estimateMessageTokens(next))
})
