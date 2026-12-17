/* ============================================================
   Purr - row 21 (setup design §5, §7): the pure rules
   behind the setup modal, kept free of DOM and window.purr so
   scripts/test-setup.mjs can test them directly.
   ============================================================ */
import type { EngineId, EngineStatus, LocalModelInfo, Recommendation } from '../../shared/contracts/setup'

export interface PlanStep {
  kind: 'install-engine' | 'download-model' | 'start-engine'
  engine: EngineId
  modelId?: string
  label: string
}

export const ENGINE_LABELS: Record<EngineId, string> = {
  ollama: 'Ollama',
  llamacpp: 'llama.cpp',
  strata: 'Strata',
  basalt: 'Basalt',
  vllm: 'vLLM',
}

/**
 * The wizard plan for a recommendation: install the engine when it is
 * missing, get the model, start the engine. An Ollama model is pulled
 * through a running Ollama server (manager.pullTask refuses otherwise), so
 * for Ollama the server starts first and the pull follows; every other
 * engine needs its model on disk before it can start.
 */
export function buildWizardPlan(
  rec: Recommendation,
  status: EngineStatus | null,
  models: LocalModelInfo[],
): PlanStep[] {
  const name = ENGINE_LABELS[rec.engine]
  const plan: PlanStep[] = []
  if (!status || status.installed === 'none') {
    plan.push({ kind: 'install-engine', engine: rec.engine, label: `Install ${name}` })
  }
  const known = models.find((m) => m.id === rec.model.id)
  const download: PlanStep | null =
    !known || !known.downloaded
      ? { kind: 'download-model', engine: rec.engine, modelId: rec.model.id, label: `Download ${rec.model.label}` }
      : null
  const start: PlanStep = { kind: 'start-engine', engine: rec.engine, modelId: rec.model.id, label: `Start ${name}` }
  if (rec.engine === 'ollama') {
    plan.push(start)
    if (download) plan.push(download)
  } else {
    if (download) plan.push(download)
    plan.push(start)
  }
  return plan
}

export type ModelAction = 'start' | 'download' | 'delete'

/**
 * The manager's buttons on a model row (§7 "models per engine (download,
 * delete)") - row 82: a model that is not on disk gets Download only; one
 * that is gets 'start' (shown as Use: switch to it) unless the engine serves
 * it now, and 'delete' (the trash with its confirmation) only when purr put
 * it there (m.removable: a file purr downloaded, an Ollama tag purr pulled;
 * Strata documents no delete for its packs). vLLM fetches its weights itself.
 */
export function modelActions(engine: EngineId, m: LocalModelInfo): ModelAction[] {
  if (!m.downloaded) return m.custom || engine === 'vllm' ? [] : ['download']
  const out: ModelAction[] = []
  // a Strata pack outside the catalog is the one the server serves; purr
  // cannot launch it by name
  if (m.running !== true && !(engine === 'strata' && m.custom)) out.push('start')
  if (m.removable === true) out.push('delete')
  return out
}

/** Row 82 (a): Tune belongs to a model that is on disk (never to a Download
 *  row); vLLM has no tuned settings. */
export function canTune(engine: EngineId, m: LocalModelInfo): boolean {
  return m.downloaded && engine !== 'vllm'
}

/** Row 82 (owner): the 'models' list shows the catalog of an engine only
 *  when that engine is installed or found running; the models already on
 *  disk are always shown. */
export function engineHasModels(e: { installed: string; running: boolean } | undefined): boolean {
  return !!e && (e.installed !== 'none' || e.running)
}
