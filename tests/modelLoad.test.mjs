/* Guard tests for the model load/unload controls (owner 2026-12-17): the AI
   section's model rows name the button "Load model" while the model is not in
   memory, the loaded row offers Unload to free the memory for another one,
   and loading a second model while the engine serves one asks in
   #modelLoadModal before stopping the running model. Source guards, like the
   rest of the repo's tests: no DOM harness, no new dependencies. Run: npm test */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const at = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')
const ai = at('../src/renderer/src/aiSection.ts')
const html = at('../src/renderer/index.html')

test('a model not in memory says Load model; the loaded one offers Unload', () => {
  assert.ok(/\$\{m\.running === true \? 'Use' : 'Load model'\}/.test(ai), 'the button is named Load model while the model is not running')
  assert.ok(/data-act="unload-model"/.test(ai), 'the loaded row carries an Unload button')
  assert.ok(/case 'unload-model':/.test(ai), 'the Unload button is wired to a case')
  assert.ok(/stopEngine\(engineId as EngineId\)/.test(ai), 'Unloading stops the engine serving the model')
})

test('loading while the engine serves another model asks before stopping it', () => {
  assert.ok(/openModelLoadModal\(engineId as EngineId, m\)/.test(ai), 'the conflict routes to the confirm')
  // the confirm only fires where a start would fail: a running engine, the
  // target not the in-use model, and not Ollama (it switches the model in place)
  assert.ok(/e\?\.running && !inUseLocal\(m\) && engineId !== 'ollama'/.test(ai), 'the conflict condition names running, not-in-use and not-ollama')
  assert.ok(/id="modelLoadModal"/.test(html), 'the confirm modal exists in index.html')
  assert.ok(/id="btnModelLoadOk">Stop and load</.test(html), 'the confirm offers Stop and load')
  assert.ok(/btnModelLoadCancel'\)\?\.addEventListener\('click', closeModelLoadModal\)/.test(ai), 'Cancel closes the confirm')
  assert.ok(/btnModelLoadOk'\)\?\.addEventListener\('click', \(\) => \{ void confirmModelLoad\(\) \}\)/.test(ai), 'the confirm button stops and then loads')
})