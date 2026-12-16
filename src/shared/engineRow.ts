/**
 * Row 34 (C1): the engine manager's state -> buttons table, pure and shared -
 * the unit tests of scripts/test-setup.mjs import the same functions the
 * renderer (src/renderer/src/setupView.ts) renders from, so one definition
 * serves both. The detection facts (running, installed) come from
 * src/main/setup/engines.ts detectOne; the manager annotates startedByPurr
 * from the runner registry (src/main/setup/manager.ts detectWithRunner).
 */
import type { EngineStatus } from './contracts/setup'

/** The external badge's title: an engine answering on its port that purr did
 *  not install and did not start belongs to the user; purr neither installs
 *  over it nor stops it. */
export const EXTERNAL_TITLE = 'purr only stops engines it started; this one is not started by purr'

/** Row 69: the plain-words hint of vLLM's disabled Start. */
export const VLLM_START_HINT = 'Enter a Hugging Face model (owner/name) in the vLLM field below to start vLLM'

/** Row 69: a Hugging Face repository id, owner/name (main checks the same
 *  pattern, managerPayloads.ts REPO_PATTERN). */
export function isHfRepoId(v: string): boolean {
  return /^[\w.-]+\/[\w.-]+$/.test(v) && !v.split('/').some((p) => p === '.' || p === '..')
}

export interface EngineRowButton {
  act: 'install' | 'update' | 'start' | 'stop' | 'remove-engine'
  label: string
  disabled?: boolean
  title?: string
}

/** Row 34 (C1): external = answers on its port but not installed by purr and
 *  no binary found. One definition, read by the renderer and the tests. */
export function isExternalEngine(e: EngineStatus): boolean {
  return e.running && e.installed === 'none'
}

/** The buttons an engine row offers (README row 34 C1):
 *  - Install only when not installed and not running;
 *  - Update and Remove only for purr installs;
 *  - Start only when installed (purr or system) and not running - the rows
 *    19-20 rule stays: the llamacpp/basalt Start is disabled until a model is
 *    chosen below;
 *  - Stop only for children purr started (the runner registry knows them);
 *  - an external engine (running, not installed, not started by purr) offers
 *    nothing: no Install, no Stop;
 *  - an unsupported engine offers nothing. */
export function engineRowButtons(e: EngineStatus): EngineRowButton[] {
  if (!e.supported) return []
  const out: EngineRowButton[] = []
  if (e.installed === 'none' && !e.running) out.push({ act: 'install', label: 'Install' })
  if (e.installed === 'purr') out.push({ act: 'update', label: 'Update' })
  if (e.installed !== 'none' && !e.running) {
    if (e.id === 'llamacpp' || e.id === 'basalt') {
      out.push({ act: 'start', label: 'Start', disabled: true, title: 'Choose a model below' })
    } else if (e.id === 'vllm') {
      // row 69: vLLM serves a Hugging Face model the user names; a bare Start
      // always failed ("vLLM needs a model to start"). The manager's vLLM
      // field (owner/name) starts it.
      out.push({ act: 'start', label: 'Start', disabled: true, title: VLLM_START_HINT })
    } else {
      out.push({ act: 'start', label: 'Start' })
    }
  }
  if (e.running && e.startedByPurr === true) out.push({ act: 'stop', label: 'Stop' })
  if (e.installed === 'purr') out.push({ act: 'remove-engine', label: 'Remove' })
  // An external engine (running, not installed, not started by purr) falls out
  // of these rules with nothing: Install needs not-running, Update/Remove need
  // a purr install, Start needs not-running, Stop needs startedByPurr. No
  // special case - and a child purr did start always keeps its Stop, even in
  // the state detection cannot produce (purr never starts what it did not
  // install or find).
  return out
}