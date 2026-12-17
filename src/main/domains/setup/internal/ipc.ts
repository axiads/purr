/**
 * Row 17 (§2.2): canalele setup:probe / setup:recommend / setup:catalog.
 * Row 19 (§2.2): setup:install / download / start / stop / remove / cancel;
 * setup:progress e push (main -> renderer), throttled de manager (4/s per
 * task + fiecare schimbare de faza).
 * Validarea payload-urilor sta aici (in main), ca la restul canalelor: un
 * payload care nu e un obiect (sau lipsa) e refuzat, niciodata ghicit.
 * Caietele (modelsDir, enginesDir) vin din setari + userData, nu din IPC.
 */
import { BrowserWindow, app, dialog, ipcMain } from 'electron'
import { join } from 'node:path'
import type { ApplyOptimizeResult, CatalogModel, HardwareReport, LocalModelInfo, ModelSearchResult, OptimizeReport, Recommendation, SetupProbeResult, TooLargeOption, EngineTuningPreview } from '../../../../shared/contracts/setup'
import { folderApproved, getApprovals, getSettings, setSettings } from '../../memory/index'
import { resolveModelsDir, type ModelsDirState } from './modelsDir'
import { recommend, tooLargeOptions } from './recommend'
import { loadCatalog } from './catalog'
import { probeHardware } from './hardware'
import { searchModels } from './modelSearch'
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
  // row 84 part 2: the model search of the 0.1.4 settings UI (row 83): the
  // catalog + the Strata packs (the catalog's strata entries) + the Hugging
  // Face GGUF repos; the fit uses the recommend.ts budget rules on this
  // machine's hardware (probed once a minute at most: a search per keystroke
  // must not spawn nvidia-smi each time). Offline or timeout answers the
  // local rows with a note (modelSearch.ts). Payload { query: string },
  // trimmed and capped to 200 characters here.
  let searchHw: { at: number; dir: string; hw: Promise<HardwareReport> } | null = null
  const searchHardware = (): Promise<HardwareReport> => {
    const dir = modelsDirOf()
    if (!searchHw || searchHw.dir !== dir || Date.now() - searchHw.at > 60_000) {
      const hw = probeHardware({ modelsDir: dir })
      searchHw = { at: Date.now(), dir, hw }
      hw.catch(() => { searchHw = null })
    }
    return searchHw.hw
  }
  ipcMain.handle('setup:model-search', async (_ev, req: unknown): Promise<ModelSearchResult> => {
    const raw = req && typeof req === 'object' && !Array.isArray(req) ? (req as { query?: unknown }).query : undefined
    if (typeof raw !== 'string') throw new Error('Invalid setup payload')
    const query = raw.trim().slice(0, 200)
    return searchModels({ query, hardware: await searchHardware() })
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
  // owner 2026-12-17: the telemetry panel's live figures for a Strata/Basalt
  ipcMain.handle('setup:liveStats', async (_ev, req: unknown) => {
    const providerId = req && typeof req === 'object' && typeof (req as { providerId?: unknown }).providerId === 'string' ? (req as { providerId: string }).providerId : ''
    if (!providerId || providerId.length > 300) return null
    return manager.liveStats(providerId)
  })
  // owner 2026-12-17: the confirm of a model delete
  ipcMain.handle('setup:deletePlan', async (_ev, req: unknown) => {
    const modelId = req && typeof req === 'object' && typeof (req as { modelId?: unknown }).modelId === 'string' ? (req as { modelId: string }).modelId : ''
    if (!modelId || modelId.length > 300) throw new Error('Invalid setup delete plan payload')
    return manager.deletePlan(modelId)
  })
  // row 69 (server controls): the engine's last output lines for Show log
  ipcMain.handle('setup:engine-log', (_ev, req: unknown): string[] => {
    const { engine } = parseEnginePayload(req, 'setup:engine-log')
    return manager.engineLog(engine)
  })
  // row 82: 'Use an existing install...' - main shows the file dialog and
  // checks the picked binary with the engine's documented version/help
  // command before it is saved; the renderer never names a path, so purr
  // runs only a file the user picked. The hidden test mode answers the
  // dialog with PURR_TEST_PICK_ENGINE_BINARY (honoured only with
  // PURR_TEST_HIDDEN=1).
  ipcMain.handle('setup:pick-engine-binary', async (ev, req: unknown): Promise<{ picked: boolean; ok: boolean; message: string }> => {
    const { engine } = parseEnginePayload(req, 'setup:pick-engine-binary')
    let path: string | undefined
    if (process.env['PURR_TEST_HIDDEN'] === '1') {
      path = process.env['PURR_TEST_PICK_ENGINE_BINARY'] || undefined
    } else {
      const win = BrowserWindow.fromWebContents(ev.sender) ?? undefined
      const options: Electron.OpenDialogOptions = { title: 'Choose the engine program', properties: ['openFile', 'showHiddenFiles'] }
      const r = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
      path = r.canceled ? undefined : r.filePaths[0]
    }
    if (!path) return { picked: false, ok: false, message: '' }
    const res = await manager.adoptEngineBinary(engine, path)
    return { picked: true, ...res }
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