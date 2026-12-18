import type { ModelMeta, ProviderInfo } from '../../shared/contracts/providers'
import type { Settings } from '../../shared/settings'
import { MAX_MODEL_CONFIGS, REASONING_LEVELS, SAMPLING_PRESETS, effectiveModelContext,
  inIntRange, inNumberRange, isValidContextWindow, modelKey,
  type ModelConfig, type ReasoningLevel, type SamplingParams, type SamplingPreset } from '../../shared/modelConfig'
import { ANTHROPIC_SAMPLING_NOTE } from '../../shared/providerPresets'
import { createDropdown } from './dropdown'

/** Per-model settings, with live reads so queued edits never use an old snapshot. */
export function createModelSettingsEditor(opts: {
  getSettings: () => Settings
  getEngine: () => { providers: ProviderInfo[]; models: ModelMeta[] }
  persist: (settings: Settings, message: string) => Promise<void>
  render: () => void
  toast: (message: string, icon?: string) => void
  contextLabel: (tokens: number) => string
}) {
  /** the model whose editor is expanded right now (null: none); UI state only */
  let expandedModelKey: string | null = null
  /** row 46 part 2: the short 'Saved' mark in the editor header (1.5 s) */
  let savedMarkKey: string | null = null
  let savedMarkUntil = 0
  /** every editor change goes through this chain: two quick edits cannot read the
      same stale settings snapshot and silently lose one of them */
  let modelPersistChain: Promise<unknown> = Promise.resolve()
  /** a queued editor change that found nothing to change: no save, no toast */
  const MC_UNCHANGED = Symbol('unchanged')

  /** Hides the 'Saved' mark shortly after it was shown; the re-render that
      follows a save draws it from the state above, this only takes it away. */
  function scheduleSavedMarkHide(key: string): void {
    window.setTimeout(() => {
      if (savedMarkKey !== key) return
      savedMarkKey = null
      const el = document.querySelector<HTMLElement>('[data-role="mc-saved"]')
      if (el && el.closest('[data-model-key]')?.getAttribute('data-model-key') === key) el.style.display = 'none'
    }, 1600)
  }

  type McTopField = 'contextWindow' | 'maxOutputTokens' | 'agentTurnTokens'

  interface McFieldSpec {
    field: McTopField | keyof SamplingParams
    label: string
    /** true: the field lives under cfg.sampling; false: a direct cfg field */
    sampling: boolean
    /** the section 1.1 validity rule, the very rules sanitizeSampling uses */
    valid: (value: unknown) => boolean
    /** the range hint of the '!' toast */
    hint: string
  }

  // row 46 part 2: the 'Output' group of the editor. Review-1 F2 (answer to
  // QUESTIONS.md 1): the row 15 context-window override stays in the editor -
  // "the seven fields" of the row name the Sampling group only, and dropping
  // the field would leave no way to correct a wrong or missing probed context
  // length (the compaction budget reads it).
  const MC_OUTPUT_FIELDS: McFieldSpec[] = [
    { field: 'contextWindow', label: 'context window', sampling: false, valid: isValidContextWindow, hint: '512 to 1048576' },
    { field: 'maxOutputTokens', label: 'max answer tokens', sampling: false, valid: (v) => inIntRange(v, 64, 131072), hint: '64 to 131072' },
    { field: 'agentTurnTokens', label: 'agent turn tokens', sampling: false, valid: (v) => inIntRange(v, 512, 65536), hint: '512 to 65536' },
  ]

  const MC_SAMPLING_FIELDS: McFieldSpec[] = [
    { field: 'temperature', label: 'temperature', sampling: true, valid: (v) => inNumberRange(v, 0, 2), hint: '0 to 2' },
    { field: 'topP', label: 'top_p', sampling: true, valid: (v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1, hint: 'above 0 up to 1' },
    { field: 'topK', label: 'top_k', sampling: true, valid: (v) => inIntRange(v, 0, 1000), hint: 'integer 0 to 1000' },
    { field: 'minP', label: 'min_p', sampling: true, valid: (v) => inNumberRange(v, 0, 1), hint: '0 to 1' },
    { field: 'repeatPenalty', label: 'repeat penalty', sampling: true, valid: (v) => inNumberRange(v, 0.5, 2), hint: '0.5 to 2' },
    { field: 'presencePenalty', label: 'presence penalty', sampling: true, valid: (v) => inNumberRange(v, -2, 2), hint: '-2 to 2' },
    { field: 'seed', label: 'seed', sampling: true, valid: (v) => inIntRange(v, 0, 2147483647), hint: 'integer 0 to 2147483647' },
  ]

  function mcFindConfig(key: string): ModelConfig | undefined {
    return (opts.getSettings().modelConfigs ?? []).find((c) => c.key === key)
  }

  /** The model name of a config key (modelKey splits on the first '::'). */
  function mcModelName(key: string): string {
    const idx = key.indexOf('::')
    return idx >= 0 ? key.slice(idx + 2) : key
  }

  function mcGet(cfg: ModelConfig | undefined, spec: McFieldSpec): number | undefined {
    if (!cfg) return undefined
    return spec.sampling ? cfg.sampling?.[spec.field as keyof SamplingParams] : cfg[spec.field as McTopField]
  }

  /** True when only the key is left: an all-cleared config is no config (the
      plan's Reset), it is never kept as a {key}-only ghost entry. */
  function mcIsEmpty(cfg: ModelConfig): boolean {
    return Object.keys(cfg).length === 1
  }

  /** The config after setting (or clearing, value undefined) one field; null
      when nothing but the key would be left. */
  function mcApply(cfg: ModelConfig, spec: McFieldSpec, value: number | undefined): ModelConfig | null {
    const next: ModelConfig = { ...cfg }
    if (spec.sampling) {
      const sampling: SamplingParams = { ...(cfg.sampling ?? {}) }
      if (value === undefined) delete sampling[spec.field as keyof SamplingParams]
      else sampling[spec.field as keyof SamplingParams] = value
      if (Object.keys(sampling).length > 0) next.sampling = sampling
      else delete next.sampling
    } else if (value === undefined) {
      delete next[spec.field as McTopField]
    } else {
      next[spec.field as McTopField] = value
    }
    return mcIsEmpty(next) ? null : next
  }

  /** Queues one editor change through the existing persist path. `build` gets
      the current config (or {key} when none exists) and returns the next config
      or null to remove it. The chain keeps two quick edits from reading the same
      stale snapshot; after each save the block re-renders, so the inputs show
      the normalized values main returned. */
  function queueModelChange(key: string, build: (base: ModelConfig) => ModelConfig | null | typeof MC_UNCHANGED, message: string): void {
    modelPersistChain = modelPersistChain.then(async () => {
      const list = opts.getSettings().modelConfigs ?? []
      const existing = mcFindConfig(key)
      if (!existing) {
        const created = build({ key })
        // nothing to remove and no config to create: the change saved nothing
        if (created === null || created === MC_UNCHANGED) return
        await opts.persist({ ...opts.getSettings(), modelConfigs: [...list, created] }, message)
      } else {
        const next = build(existing)
        if (next === MC_UNCHANGED) return
        const nextList = next === null
          ? list.filter((c) => c.key !== key)
          : list.map((c) => (c.key === key ? next : c))
        await opts.persist({ ...opts.getSettings(), modelConfigs: nextList }, message)
      }
      // row 46 part 2: the short 'Saved' mark in the editor header after a save
      savedMarkKey = key
      savedMarkUntil = Date.now() + 1500
      opts.render()
      scheduleSavedMarkHide(key)
    }).catch(() => { /* persist reports the error; the next edit may retry */ })
  }

  function commitModelField(key: string, spec: McFieldSpec, input: HTMLInputElement): void {
    const raw = input.value.trim()
    // package 66: the "unchanged" test runs INSIDE the queue, against the config
    // the earlier queued saves left. Decided here, it read the renderer's copy
    // from before a still-pending save, so clearing a field right after setting
    // it (while settings:set waits on the disk write) compared '' with the old
    // 'not set', called it unchanged and dropped the clear.
    if (raw === '') {
      // empty means "do not send the field" (plan sec. 5); nothing to remove
      queueModelChange(key, (base) => (mcGet(base, spec) === undefined ? MC_UNCHANGED : mcApply(base, spec, undefined)), 'Model settings saved')
      return
    }
    const n = Number(raw)
    if (!spec.valid(n)) {
      // row 15 decision: never clamp, never save; the input goes back to the
      // value in effect and the '!' toast names the field (and its range)
      opts.toast(`Invalid ${spec.label} (use ${spec.hint})`, '!')
      const current = mcGet(mcFindConfig(key), spec)
      input.value = current === undefined ? '' : String(current)
      return
    }
    // unchanged: no save, no toast
    queueModelChange(key, (base) => (mcGet(base, spec) === n ? MC_UNCHANGED : mcApply(base, spec, n)), 'Model settings saved')
  }

  function commitModelReasoning(key: string, sel: { value: string }): void {
    const value = sel.value === '' ? undefined : (sel.value as ReasoningLevel)
    queueModelChange(key, (base) => {
      const next: ModelConfig = { ...base }
      if (value === undefined) delete next.reasoning
      else next.reasoning = value
      return mcIsEmpty(next) ? null : next
    }, 'Model settings saved')
  }

  /** The chip replaces the model's WHOLE sampling (row 15 decision) and saves at
      once; 'Server default' carries {} and clears all seven fields. */
  function applySamplingPreset(key: string, preset: SamplingPreset): void {
    queueModelChange(key, (base) => {
      const next: ModelConfig = { ...base }
      const params: SamplingParams = { ...preset.params }
      if (Object.keys(params).length > 0) next.sampling = params
      else delete next.sampling
      return mcIsEmpty(next) ? null : next
    }, `Sampling set to ${preset.label}`)
  }

  function resetModelConfig(key: string): void {
    queueModelChange(key, () => null, `Config removed: ${mcModelName(key)}`)
  }

  /** The endpoint label of a provider id (the badges and the editor header). */
  function mcProviderLabel(pid: string): string {
    return opts.getEngine().providers.find((p) => p.id === pid)?.label ?? pid
  }

  /** row 46 part 1: one model row inside a connection card's models panel; the
      editor expands under the row whose Edit was clicked. The row 15 cap check
      and the data-model-key / data-role="model-edit" contract stay. */
  function buildModelRow(m: ModelMeta, provider: ProviderInfo, key: string): HTMLElement {
    const row = document.createElement('div')
    row.className = 'ep-row'
    row.setAttribute('data-model-key', key)
    const name = document.createElement('span')
    name.className = 'ep-name'
    name.textContent = m.name
    name.title = m.displayName && m.displayName !== m.name ? `${m.name} - ${m.displayName}` : m.name
    // row 51 part 5: the price per 1M tokens on each OpenRouter row
    if (m.pricing) {
      const price = document.createElement('span')
      price.className = 'm-badge'
      price.setAttribute('data-role', 'model-price')
      price.title = 'USD per 1M tokens (prompt / completion)'
      price.textContent = `$${m.pricing.prompt.toFixed(2)} / $${m.pricing.completion.toFixed(2)} per 1M`
      row.append(name, price)
    } else {
      row.appendChild(name)
    }
    // row 56 part 8: the effective context window ('32k context (auto)' /
    // '64k context (set)'): what an Ollama request sends as num_ctx and what
    // the loop budgets with
    const eff = effectiveModelContext(provider.kind === 'ollama', mcFindConfig(key)?.contextWindow, m.contextLength, m.contextMax)
    const ctxBadges: HTMLElement[] = []
    if (eff) {
      const ctx = document.createElement('span')
      ctx.className = 'm-badge'
      ctx.setAttribute('data-role', 'model-context')
      ctx.textContent = `${opts.contextLabel(eff.tokens)} context (${eff.source})`
      ctxBadges.push(ctx)
    }
    // owner 2026-12-17: the row sits on its connection's page, so no
    // connection badge; open, the Edit button becomes a close (X)
    const open = expandedModelKey === key
    const saved = document.createElement('span')
    saved.setAttribute('data-role', 'mc-saved')
    saved.style.cssText = 'font-size:11px;color:var(--text-3);flex:none;'
    saved.textContent = 'Saved'
    saved.style.display = open && savedMarkKey === key && Date.now() < savedMarkUntil ? '' : 'none'
    const edit = document.createElement('button')
    edit.className = open ? 'icon-btn' : 'st-btn sm'
    edit.setAttribute('data-role', 'model-edit')
    edit.setAttribute('aria-expanded', open ? 'true' : 'false')
    if (open) {
      edit.setAttribute('aria-label', `Close the settings of ${m.name}`)
      edit.title = 'Close'
      edit.style.cssText = 'width:26px;height:26px;flex:none;'
      edit.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>'
    } else {
      edit.textContent = 'Edit'
    }
    // the whole row opens and closes the settings (the note says: click a model)
    row.style.cursor = 'pointer'
    row.addEventListener('click', (ev) => {
      if ((ev.target as HTMLElement).closest('button')) return
      edit.click()
    })
    edit.addEventListener('click', () => {
      if (expandedModelKey === key) {
        expandedModelKey = null
        opts.render()
        return
      }
      // plan sec. 7: at the 50-config cap, Edit on a model without a config
      // shows the toast and saves nothing (an existing config still edits)
      if (!mcFindConfig(key) && (opts.getSettings().modelConfigs ?? []).length >= MAX_MODEL_CONFIGS) {
        opts.toast('Too many model configurations; reset one first', '!')
        return
      }
      expandedModelKey = key
      opts.render()
    })
    row.append(name, ...ctxBadges, saved, edit)
    return row
  }

  /** configs of models the last probe did not list (plan sec. 5/7): the config
      survives the model's absence; the row carries Reset only. Shown under
      the models of their own connection. */
  function renderModelAbsentInto(box: HTMLElement, providerId: string): void {
    const { models } = opts.getEngine()
    const probed = new Set(models.map((m) => modelKey(m.providerId, m.name)))
    const orphans = (opts.getSettings().modelConfigs ?? []).filter((c) => !probed.has(c.key) && c.key.startsWith(`${providerId}::`))
    if (orphans.length === 0) return
    const lab = document.createElement('div')
    lab.className = 'pop-lab'
    lab.setAttribute('data-role', 'models-absent-lab')
    lab.innerHTML = '<span>not detected</span>'
    box.appendChild(lab)
    for (const c of orphans) {
      const row = document.createElement('div')
      row.className = 'ep-row'
      row.setAttribute('data-model-key', c.key)
      row.setAttribute('data-role', 'model-absent')
      const name = document.createElement('span')
      name.className = 'ep-name'
      name.textContent = mcModelName(c.key)
      name.title = c.key
      const reset = document.createElement('button')
      reset.className = 'act'
      reset.setAttribute('data-role', 'model-reset')
      reset.textContent = 'Reset'
      reset.addEventListener('click', () => resetModelConfig(c.key))
      row.append(name, reset)
      box.appendChild(row)
    }
  }

  /** Deep equality of two sampling objects: the preset chips highlight by it
      (the active preset, or 'Custom' when the values match none). */
  function samplingEquals(a: SamplingParams | undefined, b: SamplingParams): boolean {
    const aa = a ?? {}
    const ka = Object.keys(aa)
    const kb = Object.keys(b)
    if (ka.length !== kb.length) return false
    return kb.every((k) => aa[k as keyof SamplingParams] === b[k as keyof SamplingParams])
  }

  /** row 46 part 2: the per-model editor. Header: the model name + the endpoint
      badge (+ the short 'Saved' mark). 'Output' group: max answer tokens, agent
      turn tokens, default thinking. 'Sampling' group: the preset chips FIRST
      (the active one highlighted, 'Custom' when the values match no preset),
      the seven fields under the 'Advanced' disclosure. One placeholder wording
      everywhere: 'server default'. */
  function buildModelEditor(m: ModelMeta, key: string): HTMLElement {
    const cfg = mcFindConfig(key)
    const wrap = document.createElement('div')
    wrap.setAttribute('data-role', 'model-editor')
    wrap.setAttribute('data-model-key', key)

    const labelSpan = (text: string): HTMLElement => {
      const lab = document.createElement('span')
      lab.style.cssText = 'font-size:12.5px;color:var(--st-text-2);width:140px;flex:none;'
      lab.textContent = text
      return lab
    }

    // owner 2026-12-17: no header here - the model row right above names the
    // model and carries the Saved mark and the close (X) button

    const groupLabel = (text: string): HTMLElement => {
      const g = document.createElement('div')
      g.style.cssText = 'font-size:12.5px;font-weight:600;color:var(--text);margin-top:12px;'
      g.textContent = text
      return g
    }

    const numRow = (spec: McFieldSpec, placeholder: string): HTMLElement => {
      const row = document.createElement('div')
      row.className = 'set-row'
      row.append(labelSpan(spec.label))
      const input = document.createElement('input')
      // type text, not number: see the section comment for the row 15 decision
      input.type = 'text'
      input.inputMode = 'decimal'
      input.className = 'st-input'
      input.setAttribute('data-field', spec.field)
      input.setAttribute('aria-label', `${spec.label} for ${m.name}`)
      input.placeholder = placeholder
      const v = mcGet(cfg, spec)
      if (v !== undefined) input.value = String(v)
      const rendered = input.value
      input.addEventListener('change', () => commitModelField(key, spec, input))
      // row 46 part 2: tabbing out commits too. change already fired when the
      // value differed, and commitModelField skips the unchanged case, so the
      // two never double-save.
      // Package 68: a blur commits only a value the user edited in THIS input.
      // The re-render after each queued save replaces the focused input, and
      // Chromium fires blur on it as it is removed: the value there is the one
      // that re-render wrote (an intermediate saved state, e.g. 32768 between
      // 'set 32768' and 'clear'), and committing it re-saved the old value
      // after the later queued changes, then looped (every save re-rendered,
      // every re-render blurred and saved again).
      input.addEventListener('blur', () => {
        if (input.value === rendered) return
        commitModelField(key, spec, input)
      })
      row.appendChild(input)
      return row
    }

    // 'Output' group: max answer tokens, agent turn tokens, default thinking
    wrap.appendChild(groupLabel('Output'))
    for (const spec of MC_OUTPUT_FIELDS) wrap.appendChild(numRow(spec, 'server default'))

    // default thinking: Auto sends no reasoning field at all
    const thinkRow = document.createElement('div')
    thinkRow.className = 'set-row'
    thinkRow.append(labelSpan('default thinking'))
    // row 34 (B): the custom dropdown replaces the native select; the root keeps
    // data-field="reasoning" (the tests and the commit read it)
    const thinkDD = createDropdown({
      ariaLabel: `Default thinking for ${m.name}`,
      options: [['', 'Auto'], ...REASONING_LEVELS.map((l) => [l, l.charAt(0).toUpperCase() + l.slice(1)] as [string, string])].map(([value, label]) => ({ value, label })),
      value: cfg?.reasoning ?? '',
    })
    thinkDD.setAttribute('data-field', 'reasoning')
    thinkDD.addEventListener('change', () => commitModelReasoning(key, thinkDD))
    thinkRow.appendChild(thinkDD)
    wrap.appendChild(thinkRow)

    // 'Sampling' group: the preset chips FIRST, the active one highlighted.
    // Row 51 part 3: sampling is never sent to Claude (version 2026-10-21
    // answers 400 to temperature/top_p/top_k on every model), so the controls
    // of an Anthropic preset model show the row's note instead
    const anthropicModel = opts.getSettings().endpoints.some((e) => e.id === m.providerId && e.preset === 'anthropic')
    wrap.appendChild(groupLabel('Sampling'))
    if (anthropicModel) {
      const note = document.createElement('div')
      note.className = 'set-row'
      note.setAttribute('data-role', 'mc-sampling-note')
      note.style.cssText = 'font-size:12px;color:var(--st-text-2);'
      note.textContent = ANTHROPIC_SAMPLING_NOTE
      wrap.appendChild(note)
    } else {
      const chipRow = document.createElement('div')
      chipRow.className = 'set-row'
      const activePreset = SAMPLING_PRESETS.find((p) => samplingEquals(cfg?.sampling, p.params))
      const customActive = cfg?.sampling !== undefined && Object.keys(cfg.sampling ?? {}).length > 0 && activePreset === undefined
      for (const preset of SAMPLING_PRESETS) {
        const chip = document.createElement('button')
        chip.className = 'st-chip sm' + (activePreset === preset ? ' on' : '')
        chip.setAttribute('data-preset', preset.id)
        chip.setAttribute('aria-pressed', activePreset === preset ? 'true' : 'false')
        chip.textContent = preset.label
        chip.addEventListener('click', () => applySamplingPreset(key, preset))
        chipRow.appendChild(chip)
      }
      const customChip = document.createElement('button')
      customChip.className = 'st-chip sm' + (customActive ? ' on' : '')
      customChip.setAttribute('data-preset', 'custom')
      customChip.setAttribute('aria-pressed', customActive ? 'true' : 'false')
      customChip.textContent = 'Custom'
      customChip.title = 'Set your own values in the fields below'
      // owner 2026-12-17: Custom did nothing on click. It lights up by itself
      // when the values match no preset; a click takes you to the first field
      // to type your own (it saves like any field edit)
      customChip.addEventListener('click', () => {
        const first = wrap.querySelector<HTMLInputElement>('input[data-field="temperature"]')
        if (!first) return
        first.scrollIntoView({ block: 'nearest' })
        first.focus()
        first.select()
      })
      chipRow.appendChild(customChip)
      wrap.appendChild(chipRow)

      // owner 2026-12-17: the seven sampling fields show directly, no 'Advanced' button
      for (const spec of MC_SAMPLING_FIELDS) wrap.appendChild(numRow(spec, 'server default'))
    }

    // owner 2026-12-17: no 'Reset to server defaults' here - the Server
    // default chip above covers sampling; the other fields clear by hand
    return wrap
  }

  return { buildModelRow, buildModelEditor, renderModelAbsentInto, get expandedModelKey() { return expandedModelKey } }
}
