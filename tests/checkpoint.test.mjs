import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { checkpointFixture } from '../scripts/checkpoint-fixture.mjs'

const electronStub = 'data:text/javascript,export const app = {getPath: () => "/unused-test-profile"}'
registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'electron') return { url: electronStub, shortCircuit: true }
  try { return next(specifier, context) } catch (error) {
    if (specifier.startsWith('.') && !/\.(ts|mjs|js|json)$/.test(specifier)) return next(specifier + '.ts', context)
    throw error
  }
} })
const checkpoint = await import('../src/shared/checkpoint.ts')
const summary = await import('../src/shared/summary.ts')
const context = await import('../src/main/domains/agent-runtime/internal/context.ts')
const history = await import('../src/shared/history.ts')
const { ContinuityStore, readRunHistory } = await import('../src/main/domains/agent-runtime/internal/continuityStore.ts')

test('non-checkpoint replies are rejected; recorded verification overrides a false success', () => {
  for (const bad of ['I cannot do that.', '{"tool":"run_shell"}', 'assistant tool call read: x', '']) assert.equal(checkpoint.checkedCheckpoint(bad), null)
  const state = checkpoint.emptyWorkingState()
  state.checks.push({ command: 'npm test', ok: false, exitCode: 1 })
  const checked = checkpoint.checkedCheckpoint(checkpointFixture('All checks passed.'), checkpoint.workingStateSections(state))
  assert.ok(checked.includes('"ok":false'))
  for (const name of checkpoint.CHECKPOINT_SECTIONS) assert.ok(checked.includes(`## ${name}`))
  assert.ok(checkpoint.summaryOutputTokens(32768) > checkpoint.summaryOutputTokens(8192))
})

test('user instructions keep both ends verbatim and never treat UI notes as steering', () => {
  const sources = [{ kind: 'text', role: 'user', id: 'root', text: 'ROOT_EXACT_CONSTRAINT' }, { kind: 'run', notes: ['UI STOP NOTE'], userInstructions: [{ id: 'steer', text: 'LATEST_CORRECTION', source: 'steering' }] }]
  const instructions = checkpoint.collectUserInstructions(sources)
  assert.equal(instructions.length, 2)
  const block = checkpoint.userInstructionsBlock([instructions[0], ...Array.from({ length: 10 }, (_, index) => ({ id: `middle-${index}`, text: 'middle '.repeat(100), source: 'user' })), instructions[1]], 300)
  assert.ok(block.includes('ROOT_EXACT_CONSTRAINT') && block.includes('LATEST_CORRECTION'))
  assert.ok(block.includes('omitted'))
  assert.ok(!block.includes('UI STOP NOTE'))
})

test('normal history and summary inputs carry identical document evidence and typed steering', () => {
  const sources = [{ kind: 'text', role: 'user', text: 'Read the document.' }, { kind: 'run', status: 'done', answer: 'Reviewed.', docsRead: [{ path: '/work/design.md', digest: 'KEEP_LOCAL_STORAGE' }], userInstructions: [{ id: 'n', text: 'DO_NOT_CHANGE_API', source: 'steering' }] }]
  const projected = history.sourceToEntry(sources[1])
  const items = summary.sessionItems(sources, 0, sources.length)
  assert.equal(items[1], `assistant: ${projected.content}`)
  assert.ok(items[1].includes('KEEP_LOCAL_STORAGE') && items[1].includes('DO_NOT_CHANGE_API'))
  assert.throws(() => summary.buildSummaryRequest(null, ['user: ' + 'exact '.repeat(2000)], 2000), /protected user/)
})

test('failed summary preserves all observations, the valid checkpoint and the cooldown', async () => {
  const messages = [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Exact task' }]
  for (let index = 0; index < 8; index++) messages.push({ role: 'assistant', content: '{"tool":"read_file","args":{}}' }, { role: 'user', content: `OBSERVATION from read_file:\nSource ${index}: ${'body '.repeat(1000)} END_${index}` })
  const options = { protectedHead: 1, budget: context.contextBudget(8192, 512, 512), divisor: 3.5 }
  const state = { baseSystem: 'Rules', notes: checkpointFixture('Previous valid state'), calls: 0 }
  let calls = 0
  const fail = async () => { calls++; return 'I cannot summarize.' }
  const result = await summary.compactWithNotes(messages, options, state, fail, context)
  assert.equal(result.summaryFailed, true)
  assert.deepEqual(result.messages, messages)
  assert.ok(state.notes.includes('Previous valid state'))
  assert.equal(calls, 2)
  await summary.compactWithNotes(messages, options, state, fail, context)
  assert.equal(calls, 2, 'an unchanged failing input must not be retried on every turn')
})

test('later facts remain in semantic checkpoints after more than three compactions', async () => {
  for (const window of [8192, 32768, 262144]) {
    let messages = [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'ROOT_TASK_EXACT' }]
    const state = { baseSystem: 'Rules', notes: null, calls: 0 }
    const options = { protectedHead: 1, budget: context.contextBudget(window, Math.min(4096, window / 16), 512), divisor: 3.5 }
    for (let round = 0; round < 8; round++) {
      for (let index = 0; index < 5; index++) messages.push({ role: 'assistant', content: '{"tool":"read_file","args":{}}' }, { role: 'user', content: `OBSERVATION from read_file:\n${'material '.repeat(Math.floor(window / 8))}\nFACT_ROUND_${round}` })
      const result = await summary.compactWithNotes(messages, options, state, async (request) => {
        const facts = [...request.at(-1).content.matchAll(/FACT_ROUND_\d+/g)].map((match) => match[0])
        return checkpointFixture([...new Set(facts)].join(' '))
      }, context)
      assert.equal(result.summaryFailed, false)
      assert.equal(result.overBudget, false)
      messages = result.messages
    }
    assert.ok(state.calls > 3)
    const next = await summary.compactWithNotes([...messages, { role: 'assistant', content: '{}' }, { role: 'user', content: 'OBSERVATION from read_file:\n' + 'new '.repeat(Math.floor(window / 2)) }], options, state, async (request) => checkpointFixture(request.at(-1).content.match(/FACT_ROUND_\d+/g)?.join(' ') ?? 'No fact omitted'), context)
    assert.ok(next.messages.some((item) => item.content.includes('FACT_ROUND_6') || item.content.includes('FACT_ROUND_7')))
    assert.equal(next.messages[0].content, 'Rules')
  }
})

test('head and tail survive reductions with a recoverable gap', () => {
  const full = 'FIRST\n' + 'middle\n'.repeat(2000) + '\nLAST_ERROR_EXPECTED_409_GOT_500'
  const cut = checkpoint.resultExcerpt(full, 1000, 'read_file path purr-history:run-test:1')
  assert.ok(cut.startsWith('FIRST') && cut.endsWith('LAST_ERROR_EXPECTED_409_GOT_500'))
  assert.ok(cut.includes('purr-history:run-test:1'))
  assert.ok(cut.length <= 1000)
  const original = checkpoint.observationExcerpt('a short result', 6000, 'purr-history:run-probe:8')
  assert.ok(original.endsWith('[Original result: purr-history:run-probe:8]'))
  const again = checkpoint.resultExcerpt(checkpoint.observationExcerpt(full, 2000, 'purr-history:run-probe:8'), 400)
  assert.ok(again.includes('purr-history:run-probe:8'))
})

test('durable transcripts are session scoped, ordered and survive a separate process', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'purr-checkpoint-test-'))
  try {
    const store = new ContinuityStore('session-a', 'run-probe', root)
    const state = { version: 1, runId: 'run-probe', workFolder: '/work', modelKey: 'local::test', coveredThrough: '', instructions: [{ id: 'exact', text: 'KEEP_API', source: 'steering' }], working: checkpoint.emptyWorkingState(), summary: checkpointFixture('Run interrupted after a failed check'), status: 'stopped' }
    const observation = 'HEAD\n' + 'original source\n'.repeat(2000) + 'TAIL'
    const id = await store.append('tool_result', { call: { name: 'read_file' }, observation })
    state.coveredThrough = id
    state.working.checks.push({ command: 'npm test', ok: false, exitCode: 1 })
    await store.save(state)
    const reloaded = new ContinuityStore('session-a', 'run-next', root)
    assert.deepEqual(await reloaded.load('/work'), state)
    assert.equal(await reloaded.load('/different-project'), null)
    assert.equal(await readRunHistory('session-a', `purr-history:${id}`, root), observation)
    await assert.rejects(() => readRunHistory('session-b', `purr-history:${id}`, root))
    await assert.rejects(() => readRunHistory('session-a', 'purr-history:../../secret', root))
    const moduleUrl = new URL('../src/main/domains/agent-runtime/internal/continuityStore.ts', import.meta.url).href
    const childScript = `import {registerHooks} from 'node:module'; registerHooks({resolve(s,c,n){if(s==='electron')return {url:${JSON.stringify(electronStub)},shortCircuit:true};try{return n(s,c)}catch(e){if(s.startsWith('.')&&!/\\.(ts|js|mjs|json)$/.test(s))return n(s+'.ts',c);throw e}}}); const {ContinuityStore}=await import(${JSON.stringify(moduleUrl)});const state=await new ContinuityStore('session-a','run-restarted',${JSON.stringify(root)}).load('/work');if(state.instructions[0].text!=='KEEP_API'||state.working.checks[0].ok!==false)process.exit(2);process.stdout.write(state.coveredThrough);`
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', childScript], { encoding: 'utf8' })
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout, id)
    await fs.appendFile(store.transcriptPath, '{incomplete event')
    assert.equal(await readRunHistory('session-a', `purr-history:${id}`, root), observation)
    assert.ok((await readRunHistory('session-a', 'purr-history:run-probe', root)).includes('damaged'))
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})


test('batched edits retain verification for every changed path', async () => {
  const { VerificationTracker } = await import('../src/main/domains/agent-runtime/internal/plan.ts')
  const tracker = new VerificationTracker()
  tracker.afterTool('edit_file', true, undefined, { args: { edits: [{ path: '/work/a.ts' }, { path: '/work/b.ts' }] } })
  assert.deepEqual(tracker.snapshot().paths.sort(), ['/work/a.ts', '/work/b.ts'])
  tracker.afterTool('read_file', true, undefined, { args: { path: '/work/a.ts' } })
  assert.ok(tracker.finalWarning())
  tracker.afterTool('read_file', true, undefined, { args: { path: '/work/b.ts' } })
  assert.equal(tracker.finalWarning(), null)
})
