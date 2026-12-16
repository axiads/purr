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
 * delete)"): a file-based model (llama.cpp GGUF, Basalt pack) is downloaded
 * when missing, started or deleted when present; an Ollama model lives in the
 * shared Ollama store (decision 1.2), so purr pulls it but never deletes it;
 * Strata and vLLM fetch their weights themselves at launch.
 */
export function modelActions(engine: EngineId, m: LocalModelInfo): ModelAction[] {
  if (engine === 'llamacpp' || engine === 'basalt') {
    if (!m.downloaded) return m.custom ? [] : ['download']
    return ['start', 'delete']
  }
  return m.downloaded ? [] : ['download']
}
