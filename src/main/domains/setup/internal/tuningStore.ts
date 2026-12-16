/**
 * Row 70 (partea 2): overrides-urile de tuning tinute per motor + model, in
 * <enginesDir>/tuning.json (folderul de langa motoarele instalate de purr,
 * NU ~/.config/purr si NU setarile globale: tuning-ul e specific masinii si
 * modelelor instalate, nu unei preferinte de utilizator).
 *
 * Forma: { <engine>: { <modelId>: { <cheie>: <valoare> } } }. La citire,
 * intrarile cu engine necunoscut sau cu overrides care nu supravietuiesc
 * normalizeTuningOverrides sunt eliminate (un fisier coruput nu opreste
 * niciodata startul); la scriere, un overrides null/empty sterge intrarea.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EngineId } from '../../../../shared/contracts/setup'
import { ENGINE_IDS } from './engines'
import { normalizeTuningOverrides } from './tuning'

export type TuningStore = Record<string, Record<string, Record<string, string>>>

export function tuningStorePath(enginesDir: string): string {
  return join(enginesDir, 'tuning.json')
}

/** Citirea store-ului; un fisier lipsa/corupt = store gol (nu arunca). */
export function loadTuningStore(enginesDir: string): TuningStore {
  let parsed: unknown
  try {
    if (!existsSync(tuningStorePath(enginesDir))) return {}
    parsed = JSON.parse(readFileSync(tuningStorePath(enginesDir), 'utf8'))
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const out: TuningStore = {}
  for (const [engine, byModel] of Object.entries(parsed as Record<string, unknown>)) {
    if (!ENGINE_IDS.includes(engine as EngineId)) continue
    if (!byModel || typeof byModel !== 'object' || Array.isArray(byModel)) continue
    for (const [modelId, raw] of Object.entries(byModel as Record<string, unknown>)) {
      if (!modelId || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const normalized = normalizeTuningOverrides(engine as EngineId, raw as Record<string, unknown>)
      if (Object.keys(normalized).length > 0) {
        ;(out[engine] ??= {})[modelId] = normalized
      }
    }
  }
  return out
}

/**
 * Scrierea unei intrari (engine + modelId). `overrides` null sau gol = sterge
 * intrarea (si fisierul, cand nu mai ramane nimic). Erorile de fs se
 * propaga: un efect de salvare trebuie vazut de UI (invoke-ul respinge).
 */
export function saveTuningOverrides(
  enginesDir: string,
  engine: EngineId,
  modelId: string,
  overrides: Record<string, string> | null,
): void {
  const store = loadTuningStore(enginesDir)
  // ATENTIE: byModel trebuie rescris in store (store[engine] ??= {}); un obiect
  // nou care nu e atașat de store nu ajunge niciodata in fisier
  if (overrides && Object.keys(overrides).length > 0) {
    ;(store[engine] ??= {})[modelId] = overrides
  } else if (store[engine]) {
    delete store[engine][modelId]
    if (Object.keys(store[engine]).length === 0) delete store[engine]
  }
  mkdirSync(enginesDir, { recursive: true })
  if (Object.keys(store).length === 0) {
    // nu mai ramane nimic: fisierul dispare (cat timp poate fi creat)
    try {
      rmSync(tuningStorePath(enginesDir), { force: true })
    } catch {
      // un fisier care nu se poate sterge e inofensiv (cititorul il normalizeaza)
    }
    return
  }
  writeFileSync(tuningStorePath(enginesDir), `${JSON.stringify(store, null, 2)}\n`, 'utf8')
}

/** Overrides-urile pastrate pentru un engine + model ({} cand nu exist). */
export function tuningOverridesFor(enginesDir: string, engine: EngineId, modelId: string | null): Record<string, string> {
  if (!modelId) return {}
  return loadTuningStore(enginesDir)[engine]?.[modelId] ?? {}
}