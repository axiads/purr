/**
 * Row 17 (§2.2): canalele setup:probe / setup:recommend / setup:catalog.
 * Row 19 (§2.2): setup:install / download / start / stop / remove / cancel;
 * setup:progress e push (main -> renderer), throttled de manager (4/s per
 * task + fiecare schimbare de faza).
 * Validarea payload-urilor sta aici (in main), ca la restul canalelor: un
 * payload care nu e un obiect (sau lipsa) e refuzat, niciodata ghicit.
 * Caietele (modelsDir, enginesDir) vin din setari + userData, nu din IPC.
 */
import { app, ipcMain } from 'electron'
import { join } from 'node:path'
import type { ApplyOptimizeResult, CatalogModel, LocalModelInfo, OptimizeReport, Recommendation, SetupProbeResult, TooLargeOption, EngineTuningPreview } from '../../../../shared/contracts/setup'
import { folderApproved, getApprovals, getSettings, setSettings } from '../../memory/index'
import { resolveModelsDir, type ModelsDirState } from './modelsDir'
import { recommend, tooLargeOptions } from './recommend'
import { loadCatalog } from './catalog'
import {
  initSetupManager,
  parseCancelPayload,
  parseDownloadPayload,
  parseEnginePayload,
  parseRemovePayload,
  parseStartPayload,
  parseStopPayload,
  parseTuningPayload,
  parseTuningSetPayload,
} from './manager'

function requireEmptyPayload(req: unknown): void {
  // cele trei canale din row 17 nu primesc decat {} (sau niciun payload)
  if (req !== undefined && (typeof req !== 'object' || req === null || Array.isArray(req))) {
    throw new Error('Invalid setup payload')
  }
}

/** Row 60: a custom settings.modelsDir counts only once main approved it
    through the folder picker (row 59 record); otherwise <userData>/models. */
export function modelsDirState(): ModelsDirState {
  return resolveModelsDir(getSettings().modelsDir, (p) => folderApproved(p, getApprovals()), join(app.getPath('userData'), 'models'))
}

function modelsDirOf(): string {
  return modelsDirState().dir
}

export function regSetup(): void {
  // row 19: task-urile de instalare/download/start + controlul lor. Validarea
  // payload-urilor e pura in manager.ts (G19 o testeaza direct); un engine /
  // model id necunoscut e refuzat aici, in main, niciodata ghicit.
  const manager = initSetupManager({
    enginesDir: join(app.getPath('userData'), 'engines'),
    modelsDir: modelsDirOf,
    modelsDirUnapproved: () => modelsDirState().unapproved,
    getSettings,
    setSettings: (next) => setSettings(next),
  })

  // row 21: probe-ul trece prin manager: statusurile motoarelor se completeaza
  // din registrul runner-ului (motoarele pornite de purr apar ca running).
  ipcMain.handle('setup:probe', (_ev, req: unknown): Promise<SetupProbeResult> => {
    requireEmptyPayload(req)
    return manager.probe()
  })
  ipcMain.handle('setup:recommend', (_ev, req: unknown): Promise<Recommendation[]> => {
    requireEmptyPayload(req)
    return manager.probe().then((probe) => recommend({ hardware: probe.hardware, engines: probe.engines, catalog: loadCatalog() }))
  })
  ipcMain.handle('setup:catalog', (_ev, req: unknown): Promise<CatalogModel[]> => {
    requireEmptyPayload(req)
    return Promise.resolve(loadCatalog())
  })
  // row 76: the Optimize panel - the engines' current settings, read from
  // each engine's own documented endpoints (engineSettings.ts cites every
  // one); no new process scanning beyond the existing setup detection
  ipcMain.handle('setup:optimize', (_ev, req: unknown): Promise<OptimizeReport> => {
    requireEmptyPayload(req)
    return manager.optimizeReport()
  })
  // row 76: 'Apply' on an engine purr manages (row 70's tuning decides what the
  // restart launches with; the restart goes through the existing stop + start
  // path with visible progress). The modelId is the engine's current model
  // when the caller knows it; like setup:start's, it is optional.
  ipcMain.handle('setup:apply-optimize', (_ev, req: unknown): Promise<ApplyOptimizeResult> => {
    const { engine } = parseEnginePayload(req, 'setup:apply-optimize')
    const raw = (req as { modelId?: unknown } | null | undefined)?.modelId
    const modelId = typeof raw === 'string' && raw.trim() !== '' ? raw.slice(0, 300) : undefined
    return manager.applyOptimize(engine, modelId)
  })
  // row 71 part 2: intrarile 'Too large' ale listei Other options din wizard;
  // aceleasi reguli de fit ca setup:recommend (tooLargeOptions e pur)
  ipcMain.handle('setup:too-large', (_ev, req: unknown): Promise<TooLargeOption[]> => {
    requireEmptyPayload(req)
    return manager.probe().then((probe) => tooLargeOptions({ hardware: probe.hardware, catalog: loadCatalog() }))
  })

  ipcMain.handle('setup:install', (_ev, req: unknown) => {
    const { engine } = parseEnginePayload(req, 'setup:install')
    return manager.install(engine)
  })
  ipcMain.handle('setup:download', (_ev, req: unknown) => {
    const payload = parseDownloadPayload(req)
    return manager.download(payload)
  })
  ipcMain.handle('setup:start', (_ev, req: unknown) => {
    const payload = parseStartPayload(req)
    return manager.start(payload.engine, payload.modelId)
  })
  ipcMain.handle('setup:stop', async (_ev, req: unknown): Promise<boolean> => {
    const { engine } = parseStopPayload(req)
    return manager.stop(engine)
  })
  ipcMain.handle('setup:remove', async (_ev, req: unknown): Promise<boolean> => {
    const payload = parseRemovePayload(req)
    return manager.remove(payload)
  })
  // row 69 (server controls): the engine's last output lines for Show log
  ipcMain.handle('setup:engine-log', (_ev, req: unknown): string[] => {
    const { engine } = parseEnginePayload(req, 'setup:engine-log')
    return manager.engineLog(engine)
  })
  ipcMain.handle('setup:cancel', (_ev, req: unknown): boolean => {
    const { taskId } = parseCancelPayload(req)
    return manager.cancel(taskId)
  })
  // row 21 (§7): managerul listeaza modelele cunoscute (catalog + GGUF-uri
  // custom din modelsDir); nu primeste payload
  ipcMain.handle('setup:models', (_ev, req: unknown): Promise<LocalModelInfo[]> => {
    requireEmptyPayload(req)
    return manager.listModels()
  })
  // row 70 (partea 2): tuning-ul de lansare - preview-ul (linia + campurile
  // panoului Advanced) si salvare/uitare overrides per engine + model.
  // Validarea payload-urilor e pura in managerPayloads.ts (G19); valorile
  // overrides-urilor sunt normalizate in tuning.ts la salvare.
  ipcMain.handle('setup:tuning', (_ev, req: unknown): Promise<EngineTuningPreview> => {
    const payload = parseTuningPayload(req)
    return manager.tuningPreview(payload.engine, payload.modelId)
  })
  ipcMain.handle('setup:tuning:set', (_ev, req: unknown): Promise<EngineTuningPreview> => {
    const payload = parseTuningSetPayload(req)
    return manager.setTuningOverrides(payload.engine, payload.modelId, payload.overrides)
  })
}

/**
 * Row 19: index.ts leaga push-ul setup:progress (manager.setProgressSink) dupa
 * crearea ferestrei si omorta motoarele pornite de purr la quit (decizia 1.5,
 * cand keepEnginesRunning e off).
 */