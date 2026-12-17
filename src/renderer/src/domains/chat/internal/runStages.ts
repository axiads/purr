/* chat: the run card's four stages (owner 2026-12-17 redesign) - Find,
   Modify, Verify, Respond - built from the activity rows, and their times.
   One timeline for everything: from the run's start to now (running) or to
   its end, cut at each tool call's start; every slice belongs to the stage
   of the call that opened it (reading the request and planning before the
   first call is Find; writing the answer after the last call is Respond).
   So the stage times always add up to the total the summary chip shows.
   Pure. */
import type { RunMsg } from './types'

export type StageId = 'find' | 'modify' | 'verify' | 'respond'
export const STAGES: Array<{ id: StageId; label: string }> = [
  { id: 'find', label: 'Find' },
  { id: 'modify', label: 'Modify' },
  { id: 'verify', label: 'Verify' },
  { id: 'respond', label: 'Respond' },
]

export interface StageView { id: StageId; label: string; ms: number; state: 'done' | 'active' | 'pending' }
export interface StagesView { stages: StageView[]; totalMs: number; active: StageId | null }

/** A tool family's stage: reading, searching and the rest of the
    non-changing tools find; edits modify; commands verify. */
export function stageOfFamily(family: string): StageId {
  if (family === 'edit') return 'modify'
  if (family === 'run') return 'verify'
  return 'find'
}

function durMs(durS: string | undefined): number {
  const n = durS ? Number.parseFloat(durS) : NaN
  return Number.isFinite(n) && n > 0 ? n * 1000 : 0
}

export function computeStages(m: RunMsg, now: number): StagesView {
  const calls = [...(m.calls ?? [])].filter((c) => typeof c.ts === 'number').sort((a, b) => a.ts - b.ts)
  const firstStep = m.steps.find((s) => typeof s.startTs === 'number')?.startTs
  const start = Math.min(firstStep ?? Infinity, calls[0]?.ts ?? Infinity, m.startedAt ?? Infinity)
  const ms: Record<StageId, number> = { find: 0, modify: 0, verify: 0, respond: 0 }
  const last = calls[calls.length - 1]
  const lastEnd = last ? last.ts + durMs(last.durS) : null
  const end = m.status === 'running' ? now : (m.endedAt ?? Math.max(lastEnd ?? 0, start === Infinity ? 0 : start))
  if (start === Infinity || end <= start) {
    const active = m.status === 'running' ? 'find' : null
    return { stages: STAGES.map((s) => ({ ...s, ms: 0, state: s.id === active ? 'active' : 'pending' })), totalMs: 0, active }
  }
  const hasAnswer = typeof m.answer === 'string' && m.answer.trim() !== ''
  if (calls.length === 0) {
    // an answer-only run: the model read the request and answered
    if (hasAnswer) ms.respond = end - start
    else ms.find = end - start
  } else {
    ms.find += Math.max(0, calls[0].ts - start)
    for (let i = 0; i < calls.length - 1; i++) ms[stageOfFamily(calls[i].family)] += Math.max(0, calls[i + 1].ts - calls[i].ts)
    const lastStage = stageOfFamily(last.family)
    const open = m.status === 'running' && last.ok === null
    if (open || !hasAnswer) ms[lastStage] += Math.max(0, end - last.ts)
    else {
      const own = Math.min(end, lastEnd ?? end)
      ms[lastStage] += Math.max(0, own - last.ts)
      ms.respond += Math.max(0, end - own)
    }
  }
  let active: StageId | null = null
  if (m.status === 'running') {
    const openCall = [...calls].reverse().find((c) => c.ok === null)
    if (openCall) active = stageOfFamily(openCall.family)
    else if (hasAnswer) active = 'respond'
    else active = last ? stageOfFamily(last.family) : 'find'
  }
  const totalMs = ms.find + ms.modify + ms.verify + ms.respond
  return {
    stages: STAGES.map((s) => ({ ...s, ms: ms[s.id], state: s.id === active ? 'active' : ms[s.id] > 0 ? 'done' : 'pending' })),
    totalMs,
    active,
  }
}

/** 8.4s, 111.3s, 2m 05s */
export function fmtStageTime(ms: number): string {
  const s = ms / 1000
  if (s < 100) return `${s.toFixed(1)}s`
  const m = Math.floor(s / 60)
  return `${m}m ${String(Math.round(s - m * 60)).padStart(2, '0')}s`
}

/** 37.8k */
export function fmtK(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}
