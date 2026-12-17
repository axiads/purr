/* ============================================================
   Purr - row 83: engine Settings > "Edit as text". The launch
   settings purr keeps per engine and model (row 70 tuning, the
   fields setup:tuning returns) shown as the command purr starts
   the engine with, and read back with every option checked
   before anything is saved: an unknown option, a value the
   engine does not take or a change to what purr itself sets
   (the model, the port, the address) is refused in plain words.
   The flags are the ones main launches with (src/main/domains/
   setup/internal/engineCommands.ts). Pure: no DOM, no window.
   ============================================================ */
import type { EngineId, EngineTuningPreview, TuningField } from '../../shared/contracts/setup'

export type ParseResult = { ok: true; overrides: Record<string, string> } | { ok: false; error: string }

export interface CommandCtx {
  /** the model file or id purr starts the engine with */
  model: string
  /** the port purr chose, '' before the first start */
  port: string
}

/** The fields the Simple tab shows first (context and speculation). */
export const PRIMARY_KEYS = ['context', 'contextLength', 'maxContext', 'spec']

export function fieldTitle(key: string, fallback: string): string {
  if (key === 'context' || key === 'contextLength' || key === 'maxContext') return 'Context length'
  if (key === 'spec') return 'Speculative decoding (MTP)'
  if (key === 'ngl') return 'GPU layers'
  if (key === 'flashAttn' || key === 'flashAttention') return 'Flash attention'
  if (key === 'threads') return 'CPU threads'
  if (key === 'kv' || key === 'kvCacheType') return 'KV cache'
  if (key === 'drafting') return 'Drafter'
  if (key === 'mtp') return 'MTP layer'
  if (key === 'gpu') return 'GPU index'
  return fallback
}

export function fieldHelp(key: string, label: string): string {
  const flag = /\(([^)]*)\)/.exec(label)?.[1]
  const tail = flag ? ` (${flag})` : ''
  if (key === 'context' || key === 'contextLength' || key === 'maxContext') return `How much the model can keep in mind. More uses more memory.${tail}`
  if (key === 'spec') return `Drafts several tokens at once. Faster on supported models.${tail}`
  if (key === 'ngl') return `How much of the model sits on the GPU.${tail}`
  if (key === 'flashAttn' || key === 'flashAttention') return `A faster attention kernel where the card supports it.${tail}`
  if (key === 'threads') return `Empty: the engine decides.${tail}`
  if (key === 'kv' || key === 'kvCacheType') return `Smaller formats leave room for a longer context.${tail}`
  return label
}

interface Flag {
  key: string
  /** the text of the option for a value; null = left out (engine default) */
  render: (v: string) => string | null
}

const FLAGS: Record<EngineId, Flag[]> = {
  strata: [
    { key: 'spec', render: (v) => (v ? `--set spec=${v}` : null) },
    { key: 'context', render: (v) => (v ? `--context ${v}` : null) },
    { key: 'kv', render: (v) => (v ? `--kv ${v}` : null) },
    { key: 'drafting', render: (v) => (v ? `--drafting ${v}` : null) },
    { key: 'mtp', render: (v) => (v ? `--mtp ${v}` : null) },
  ],
  llamacpp: [
    { key: 'context', render: (v) => (v ? `-c ${v}` : null) },
    { key: 'ngl', render: (v) => (v ? `-ngl ${v}` : null) },
    { key: 'flashAttn', render: (v) => (v ? `-fa ${v}` : null) },
    { key: 'threads', render: (v) => (v ? `-t ${v}` : null) },
    { key: 'spec', render: (v) => (v === 'on' ? '--spec-type ngram-mod' : null) },
  ],
  ollama: [
    { key: 'contextLength', render: (v) => (v ? `OLLAMA_CONTEXT_LENGTH=${v}` : null) },
    { key: 'flashAttention', render: (v) => (v === 'on' ? 'OLLAMA_FLASH_ATTENTION=1' : v === 'off' ? 'OLLAMA_FLASH_ATTENTION=0' : null) },
    { key: 'kvCacheType', render: (v) => (v ? `OLLAMA_KV_CACHE_TYPE=${v}` : null) },
  ],
  basalt: [
    { key: 'kv', render: (v) => (v ? `kv: ${v}` : null) },
    { key: 'maxContext', render: (v) => (v ? `max-context: ${v}` : null) },
    { key: 'gpu', render: (v) => (v ? `gpu: ${v}` : null) },
  ],
  vllm: [],
}

function value(t: EngineTuningPreview, key: string): string {
  return t.fields.find((f) => f.key === key)?.value ?? ''
}

function has(t: EngineTuningPreview, key: string): boolean {
  return t.fields.some((f) => f.key === key)
}

/** The launch command for the current values (one option per line). */
export function buildCommandText(engine: EngineId, t: EngineTuningPreview, ctx: CommandCtx): string {
  const opts = FLAGS[engine].filter((f) => has(t, f.key)).map((f) => f.render(value(t, f.key))).filter((x): x is string => x !== null)
  const model = ctx.model || '<model>'
  if (engine === 'strata') return [`strata launch --model ${model}`, ...opts].join(' \\\n  ')
  if (engine === 'llamacpp') return [`llama-server -m ${model}${ctx.port ? ` --port ${ctx.port}` : ''}`, ...opts].join(' \\\n  ')
  if (engine === 'ollama') return [...opts, 'ollama serve'].join(' \\\n')
  if (engine === 'basalt') return ['basalt serve --config basalt.yaml', '# basalt.yaml', ...opts].join('\n')
  return `vllm serve ${model}${ctx.port ? ` --port ${ctx.port}` : ''}`
}

function checkValue(f: TuningField | undefined, v: string, label: string): string | null {
  if (!f) return `${label} is not an option purr can set for this model.`
  if (f.options && !f.options.includes(v)) return `${label} takes ${f.options.join(', ')}; "${v}" is not one of them.`
  if (!f.options) {
    if (f.key === 'context' && /[kKmM]$/.test(v)) return /^\d+[kKmM]$/.test(v) ? null : `${label} needs a number like 64k.`
    if (!/^\d+$/.test(v)) return `${label} needs a whole number; "${v}" is not one.`
  }
  return null
}

function tokens(text: string): string[] {
  return text.replace(/\\\r?\n/g, ' ').split(/\s+/).filter(Boolean)
}

const SET_BY_PURR = 'is set by purr and cannot change here'

/** Reads the text back into the tuning overrides, every option checked. */
export function parseCommandText(engine: EngineId, text: string, t: EngineTuningPreview, ctx: CommandCtx): ParseResult {
  const field = (k: string): TuningField | undefined => t.fields.find((f) => f.key === k)
  const out: Record<string, string> = {}
  const set = (key: string, v: string, label: string): string | null => {
    const err = checkValue(field(key), v, label)
    if (err) return err
    if (out[key] !== undefined) return `${label} is given twice.`
    out[key] = v
    return null
  }
  if (engine === 'strata') {
    const tk = tokens(text)
    if (tk[0] !== 'strata' || tk[1] !== 'launch') return { ok: false, error: 'The command starts with "strata launch".' }
    for (let i = 2; i < tk.length; i++) {
      const a = tk[i]
      const v = tk[i + 1]
      if (a === '--model') {
        if (ctx.model && v !== ctx.model) return { ok: false, error: `The model ${SET_BY_PURR}: pick another one with Use in AI.` }
        i++
        continue
      }
      if (a === '--port' || a === '--host') return { ok: false, error: `The ${a.slice(2)} ${SET_BY_PURR}.` }
      if (a === '--set') {
        const m = /^spec=(.*)$/.exec(v ?? '')
        if (!m) return { ok: false, error: `--set ${v ?? ''} is not an option purr can set; Strata takes --set spec=N here.` }
        const err = set('spec', m[1], '--set spec')
        if (err) return { ok: false, error: err }
        i++
        continue
      }
      const map: Record<string, string> = { '--context': 'context', '--kv': 'kv', '--drafting': 'drafting', '--mtp': 'mtp' }
      if (map[a]) {
        if (v === undefined || v.startsWith('-')) return { ok: false, error: `${a} needs a value.` }
        const err = set(map[a], v, a)
        if (err) return { ok: false, error: err }
        i++
        continue
      }
      return { ok: false, error: `Unknown option ${a}. Strata options purr can set: --set spec=N, --context, --kv, --drafting, --mtp.` }
    }
    return { ok: true, overrides: out }
  }
  if (engine === 'llamacpp') {
    const tk = tokens(text)
    if (tk[0] !== 'llama-server') return { ok: false, error: 'The command starts with "llama-server".' }
    let spec = false
    for (let i = 1; i < tk.length; i++) {
      const a = tk[i]
      const v = tk[i + 1]
      if (a === '-m') {
        if (ctx.model && v !== ctx.model) return { ok: false, error: `The model file ${SET_BY_PURR}: pick another one with Use in AI.` }
        i++
        continue
      }
      if (a === '--port') {
        if (ctx.port && v !== ctx.port) return { ok: false, error: `The port ${SET_BY_PURR}.` }
        i++
        continue
      }
      if (a === '--host' || a === '--api-key') return { ok: false, error: `${a} ${SET_BY_PURR}.` }
      if (a === '--spec-type') {
        if (v !== 'ngram-mod') return { ok: false, error: '--spec-type takes ngram-mod here (the other kinds need a draft model purr does not ship).' }
        if (!field('spec')) return { ok: false, error: 'This model does not support speculative decoding.' }
        spec = true
        i++
        continue
      }
      const map: Record<string, string> = { '-c': 'context', '-ngl': 'ngl', '-fa': 'flashAttn', '-t': 'threads' }
      if (map[a]) {
        if (v === undefined) return { ok: false, error: `${a} needs a value.` }
        const err = set(map[a], v, a)
        if (err) return { ok: false, error: err }
        i++
        continue
      }
      return { ok: false, error: `Unknown option ${a}. llama.cpp options purr can set: -c, -ngl, -fa, -t, --spec-type ngram-mod.` }
    }
    if (field('spec')) out.spec = spec ? 'on' : 'off'
    return { ok: true, overrides: out }
  }
  if (engine === 'ollama') {
    const tk = tokens(text)
    const at = tk.indexOf('ollama')
    if (at < 0 || tk[at + 1] !== 'serve' || tk.length > at + 2) return { ok: false, error: 'The command ends with "ollama serve".' }
    for (const a of tk.slice(0, at)) {
      const m = /^([A-Z_]+)=(.*)$/.exec(a)
      if (!m) return { ok: false, error: `"${a}" is not a setting; Ollama reads NAME=value before "ollama serve".` }
      const [, name, v] = m
      if (name === 'OLLAMA_HOST') return { ok: false, error: `OLLAMA_HOST ${SET_BY_PURR}.` }
      if (name === 'OLLAMA_CONTEXT_LENGTH') {
        const err = set('contextLength', v, name)
        if (err) return { ok: false, error: err }
      } else if (name === 'OLLAMA_FLASH_ATTENTION') {
        if (v !== '1' && v !== '0') return { ok: false, error: 'OLLAMA_FLASH_ATTENTION takes 1 or 0.' }
        const err = set('flashAttention', v === '1' ? 'on' : 'off', name)
        if (err) return { ok: false, error: err }
      } else if (name === 'OLLAMA_KV_CACHE_TYPE') {
        const err = set('kvCacheType', v, name)
        if (err) return { ok: false, error: err }
      } else {
        return { ok: false, error: `Unknown setting ${name}. Ollama settings purr can set: OLLAMA_CONTEXT_LENGTH, OLLAMA_FLASH_ATTENTION, OLLAMA_KV_CACHE_TYPE.` }
      }
    }
    return { ok: true, overrides: out }
  }
  if (engine === 'basalt') {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    if (!lines[0] || !/^basalt serve --config\s+\S+$/.test(lines[0])) return { ok: false, error: 'The first line is "basalt serve --config basalt.yaml".' }
    for (const l of lines.slice(1)) {
      const m = /^([a-z-]+):\s*(\S+)$/.exec(l)
      if (!m) return { ok: false, error: `"${l}" is not a setting; write name: value.` }
      const map: Record<string, string> = { kv: 'kv', 'max-context': 'maxContext', gpu: 'gpu' }
      if (m[1] === 'port' || m[1] === 'host' || m[1] === 'api-key') return { ok: false, error: `${m[1]} ${SET_BY_PURR}.` }
      if (!map[m[1]]) return { ok: false, error: `Unknown setting ${m[1]}. Basalt settings purr can set: kv, max-context, gpu.` }
      const err = set(map[m[1]], m[2], m[1])
      if (err) return { ok: false, error: err }
    }
    return { ok: true, overrides: out }
  }
  const tk = tokens(text)
  if (tk[0] !== 'vllm' || tk[1] !== 'serve') return { ok: false, error: 'The command starts with "vllm serve".' }
  const extra = tk.slice(3).filter((x, i, arr) => !(x === '--port' || arr[i - 1] === '--port'))
  if (extra.length) return { ok: false, error: `purr sets no other vLLM option; ${extra[0]} is not one it can change.` }
  return { ok: true, overrides: {} }
}
