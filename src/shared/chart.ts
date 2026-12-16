/* ============================================================
   Row 64 part 1: native charts, pure half. One module for the
   ```chart fence: the spec types, the strict validation (with
   the one-line reason of an invalid spec) and the SVG builder
   as a STRING, so scripts/ unit tests check the tick maths and
   the SVG structure of every type in Node, with no DOM and no
   dependency (the row: purr renders the chart itself).

   The DOM half stays in the renderer (richRender.ts): it
   resolves the palette from the app's CSS variables, parses
   this string with DOMParser and builds the card. Both themes
   work because every colour enters through the palette object
   (the renderer reads --accent, --text-2, --accent-soft,
   --warn, --text, --text-3, --border-2; the fallbacks below
   are the dark theme's own values, so a standalone SVG file
   still paints).
   ============================================================ */

/** The seven chart types of the row. */
export type ChartType = 'bar' | 'line' | 'area' | 'pie' | 'donut' | 'scatter' | 'stacked-bar'

export const CHART_TYPES: ChartType[] = ['bar', 'line', 'area', 'pie', 'donut', 'scatter', 'stacked-bar']

export interface ChartSpec {
  type: ChartType
  title?: string
  /** the x labels: the fence's labels[] or x.values (at most CHART_MAX_LABELS) */
  labels: string[]
  /** x.label: the axis caption, when the fence used the x form */
  xLabel?: string
  /** at most CHART_MAX_SERIES series, values aligned with labels */
  series: { name?: string; values: number[] }[]
  /** appended to the y tick labels ('10 $') */
  unit?: string
  yMin?: number
  yMax?: number
}

export const CHART_MAX_LABELS = 24
export const CHART_MAX_SERIES = 4
/** the one viewBox every chart type shares (plan sec. 2.1, row 04) */
export const CHART_W = 640
export const CHART_H = 360
export const CHART_PNG_SCALE = 2
export const CHART_SVG_DOWNLOAD_NAME = 'purr-chart.svg'
export const CHART_PNG_DOWNLOAD_NAME = 'purr-chart.png'

/** The colours of the active theme, resolved by the renderer from the
    app's CSS variables. The fallbacks are the dark theme's values. */
export interface ChartPalette {
  accent: string
  accentSoft: string
  text: string
  text2: string
  text3: string
  border2: string
  warn: string
}

export const CHART_PALETTE_FALLBACK: ChartPalette = {
  accent: '#2DD4BF',
  accentSoft: 'rgba(45,212,191,.13)',
  text: '#F3F4F6',
  text2: '#8A93A2',
  text3: '#5B6479',
  border2: 'rgba(255,255,255,.12)',
  warn: '#E5A93C',
}

/** The fixed series palette, accent first (the row: "colours from a fixed
    series palette built on the existing CSS variables (accent first)").
    --accent-soft is NOT a series colour: at 11-13% alpha a bar, a line or a
    pie slice in it is all but invisible on the card in both themes. */
export function chartSeriesColors(pal: ChartPalette): string[] {
  return [pal.accent, pal.text2, pal.warn, pal.text3]
}

/* ---------------- validation ---------------- */

export type ChartValidation = { ok: true; spec: ChartSpec } | { ok: false; reason: string }

const SPEC_KEYS = new Set(['type', 'title', 'x', 'labels', 'series', 'unit', 'yMin', 'yMax'])

/**
 * Strict spec validation (the row: "purr validates it (strict schema,
 * caps on points/series, numbers only)"): known keys only, one of the
 * seven types, labels from labels[] or x.values (never both), 1-24
 * string labels, 1-4 series with finite numbers aligned with the
 * labels, optional unit string and finite yMin < yMax. Never throws;
 * an invalid spec comes back with its one-line reason (the card
 * shows the JSON plus that reason, never a raw failure). Pure.
 */
export function validateChartSpecEx(raw: unknown): ChartValidation {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: 'the chart body is not a JSON object' }
  }
  const o = raw as Record<string, unknown>
  for (const key of Object.keys(o)) {
    if (!SPEC_KEYS.has(key)) return { ok: false, reason: `unknown field "${key}" (allowed: type, title, x, labels, series, unit, yMin, yMax)` }
  }
  if (typeof o.type !== 'string' || !CHART_TYPES.includes(o.type as ChartType)) {
    return { ok: false, reason: `type must be one of ${CHART_TYPES.join(', ')} (got "${String(o.type).slice(0, 24)}")` }
  }
  const type = o.type as ChartType
  // the labels: labels[] or x.values, never both (the row's "x / labels")
  let labels: string[] | null = null
  let xLabel: string | undefined
  if (o.x !== undefined) {
    if (o.labels !== undefined) return { ok: false, reason: 'use either x or labels, not both' }
    if (typeof o.x !== 'object' || o.x === null || Array.isArray(o.x)) {
      return { ok: false, reason: 'x must be an object {label, values}' }
    }
    const xo = o.x as Record<string, unknown>
    for (const key of Object.keys(xo)) {
      if (key !== 'label' && key !== 'values') return { ok: false, reason: `unknown field "x.${key}" (allowed: label, values)` }
    }
    if (xo.label !== undefined && typeof xo.label !== 'string') {
      return { ok: false, reason: 'x.label must be a string' }
    }
    if (!Array.isArray(xo.values) || xo.values.length < 1 || xo.values.length > CHART_MAX_LABELS || !xo.values.every((v) => typeof v === 'string')) {
      return { ok: false, reason: `x.values must be 1-${CHART_MAX_LABELS} strings` }
    }
    labels = (xo.values as string[]).map((v) => v.trim())
    if (typeof xo.label === 'string' && xo.label.trim()) xLabel = xo.label.trim()
  } else if (o.labels !== undefined) {
    if (!Array.isArray(o.labels) || o.labels.length < 1 || o.labels.length > CHART_MAX_LABELS || !o.labels.every((l) => typeof l === 'string')) {
      return { ok: false, reason: `labels must be 1-${CHART_MAX_LABELS} strings` }
    }
    labels = (o.labels as string[]).map((l) => l.trim())
  } else {
    return { ok: false, reason: 'the spec needs labels[] or x.values' }
  }
  if (!Array.isArray(o.series) || o.series.length < 1 || o.series.length > CHART_MAX_SERIES) {
    return { ok: false, reason: `series must be 1-${CHART_MAX_SERIES} entries` }
  }
  const series: { name?: string; values: number[] }[] = []
  for (const s of o.series) {
    if (typeof s !== 'object' || s === null || Array.isArray(s)) return { ok: false, reason: 'every series must be an object {name, values}' }
    const so = s as Record<string, unknown>
    for (const key of Object.keys(so)) {
      if (key !== 'name' && key !== 'values') return { ok: false, reason: `unknown field in a series (allowed: name, values)` }
    }
    if (!Array.isArray(so.values) || so.values.length !== labels.length) {
      return { ok: false, reason: `a series has ${(so.values as unknown[] | undefined)?.length ?? 0} values, but there are ${labels.length} labels` }
    }
    if (!so.values.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      return { ok: false, reason: 'series values must be finite numbers' }
    }
    if (so.name !== undefined && typeof so.name !== 'string') return { ok: false, reason: 'a series name must be a string' }
    const values = (so.values as unknown[]).map((v) => v as number)
    series.push(typeof so.name === 'string' ? { name: so.name, values } : { values })
  }
  let unit: string | undefined
  if (o.unit !== undefined) {
    if (typeof o.unit !== 'string' || !o.unit.trim()) return { ok: false, reason: 'unit must be a non-empty string' }
    unit = o.unit.trim()
  }
  let yMin: number | undefined
  let yMax: number | undefined
  if (o.yMin !== undefined) {
    if (typeof o.yMin !== 'number' || !Number.isFinite(o.yMin)) return { ok: false, reason: 'yMin must be a finite number' }
    yMin = o.yMin
  }
  if (o.yMax !== undefined) {
    if (typeof o.yMax !== 'number' || !Number.isFinite(o.yMax)) return { ok: false, reason: 'yMax must be a finite number' }
    yMax = o.yMax
  }
  if (yMin !== undefined && yMax !== undefined && yMax <= yMin) {
    return { ok: false, reason: 'yMax must be greater than yMin' }
  }
  const spec: ChartSpec = { type, labels, series }
  if (xLabel !== undefined) spec.xLabel = xLabel
  if (typeof o.title === 'string' && o.title.trim()) spec.title = o.title.trim()
  if (unit !== undefined) spec.unit = unit
  if (yMin !== undefined) spec.yMin = yMin
  if (yMax !== undefined) spec.yMax = yMax
  return { ok: true, spec }
}

/** The old contract: the validated spec or null (invalid degrades). */
export function validateChartSpec(raw: unknown): ChartSpec | null {
  const r = validateChartSpecEx(raw)
  return r.ok ? r.spec : null
}

/* ---------------- tick maths ---------------- */

/** The "nice" number just above (or nearest, with round) a range value:
    1, 2 or 5 times a power of ten. The classic Heckbert algorithm. */
export function niceNum(range: number, round: boolean): number {
  if (!(range > 0)) return 1
  const exp = Math.floor(Math.log10(range))
  const frac = range / Math.pow(10, exp)
  let nf: number
  if (round) nf = frac < 1.5 ? 1 : frac < 3 ? 2 : frac < 7 ? 5 : 10
  else nf = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10
  return nf * Math.pow(10, exp)
}

export interface TickScale {
  min: number
  max: number
  step: number
  ticks: number[]
}

/** Nice axis ticks covering [dataMin, dataMax]: a round step (1/2/5 x
    10^k), the scale expanded to whole steps, at most maxTicks+1 ticks.
    Pure; the unit tests pin the maths. */
export function niceTicks(dataMin: number, dataMax: number, maxTicks = 5): TickScale {
  let lo = Number.isFinite(dataMin) ? dataMin : 0
  let hi = Number.isFinite(dataMax) ? dataMax : 1
  if (hi <= lo) hi = lo + 1
  const range = niceNum(hi - lo, false)
  const step = niceNum(range / Math.max(1, maxTicks - 1), true)
  const min = Math.floor(lo / step) * step
  const max = Math.ceil(hi / step) * step
  const ticks: number[] = []
  for (let v = min; ticks.length < maxTicks + 2 && v <= max + step / 2; v += step) {
    ticks.push(Math.round(v * 1e6) / 1e6)
  }
  return { min, max, step, ticks }
}

/* ---------------- the SVG string builder ---------------- */

const PLOT_LEFT = 56
const PLOT_RIGHT = 16
const PLOT_BOTTOM = 44

function esc(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** A data value for a tip or a table: at most 4 decimals, no float noise. */
function fmtNum(v: number): string {
  return String(Math.round(v * 1e4) / 1e4)
}

/** A tick label: as many decimals as the step needs (a 0.05 step shows
    0.05 / 0.1 / 0.15, never three '0.1' labels), no float noise. */
function fmtTick(v: number, step: number, unit?: string): string {
  const dec = Math.min(6, Math.max(0, -Math.floor(Math.log10(step) + 1e-9)))
  const text = String(Number(v.toFixed(dec)))
  return unit ? `${text} ${unit}` : text
}

function truncateLabel(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, Math.max(1, max - 1))}\u2026` : s
}

function attr(name: string, value: string | number): string {
  return ` ${name}="${esc(String(value))}"`
}

/** A bar path with the TOP corners rounded (the row: "rounded bar tops");
    a negative bar gets its bottom corners rounded instead. */
function roundedBarPath(x: number, y: number, w: number, h: number, r: number, negative: boolean): string {
  const rr = Math.max(0, Math.min(r, w / 2, h))
  if (rr === 0 || h === 0) {
    return `M ${x.toFixed(2)} ${y.toFixed(2)} h ${w.toFixed(2)} v ${h.toFixed(2)} h ${(-w).toFixed(2)} Z`
  }
  if (!negative) {
    return [
      `M ${x.toFixed(2)} ${(y + h).toFixed(2)}`,
      `L ${x.toFixed(2)} ${(y + rr).toFixed(2)}`,
      `Q ${x.toFixed(2)} ${y.toFixed(2)} ${(x + rr).toFixed(2)} ${y.toFixed(2)}`,
      `L ${(x + w - rr).toFixed(2)} ${y.toFixed(2)}`,
      `Q ${(x + w).toFixed(2)} ${y.toFixed(2)} ${(x + w).toFixed(2)} ${(y + rr).toFixed(2)}`,
      `L ${(x + w).toFixed(2)} ${(y + h).toFixed(2)}`,
      'Z',
    ].join(' ')
  }
  const yb = y + h // the bottom edge of a negative bar
  return [
    `M ${x.toFixed(2)} ${y.toFixed(2)}`,
    `L ${(x + w).toFixed(2)} ${y.toFixed(2)}`,
    `L ${(x + w).toFixed(2)} ${(yb - rr).toFixed(2)}`,
    `Q ${(x + w).toFixed(2)} ${yb.toFixed(2)} ${(x + w - rr).toFixed(2)} ${yb.toFixed(2)}`,
    `L ${(x + rr).toFixed(2)} ${yb.toFixed(2)}`,
    `Q ${x.toFixed(2)} ${yb.toFixed(2)} ${x.toFixed(2)} ${(yb - rr).toFixed(2)}`,
    'Z',
  ].join(' ')
}

/** The tooltip text of one mark (the row: "value labels on hover (app
    tooltip)": the renderer puts this on data-tip and shell/tooltip.ts
    shows it). */
function tipText(label: string, value: number, unit: string | undefined, seriesName: string | undefined): string {
  const head = seriesName ? `${seriesName} - ` : ''
  return `${head}${label}: ${fmtNum(value)}${unit ? ` ${unit}` : ''}`
}

function pctText(frac: number): string {
  return `${Math.round(frac * 1000) / 10}%`
}

interface CartLayout {
  top: number
  plotW: number
  plotH: number
  scale: TickScale
  yOf: (v: number) => number
  /** a y inside the plot area (bars never draw past the axis) */
  yClamp: (v: number) => number
  xOf: (i: number) => number
}

/** The shared cartesian geometry: title space, the y scale (nice ticks,
    yMin/yMax overrides) and the x positions. */
function cartLayout(spec: ChartSpec, dataMin: number, dataMax: number): CartLayout {
  const top = spec.title ? 46 : 26
  const plotW = CHART_W - PLOT_LEFT - PLOT_RIGHT
  const plotH = CHART_H - top - PLOT_BOTTOM
  const scale = niceTicks(dataMin, dataMax, 5)
  const yOf = (v: number): number => top + plotH * (1 - (v - scale.min) / (scale.max - scale.min))
  const yClamp = (v: number): number => Math.min(top + plotH, Math.max(top, yOf(v)))
  const n = spec.labels.length
  // bars sit in bands (the label under the band centre); lines and points
  // run edge to edge
  const banded = spec.type === 'bar' || spec.type === 'stacked-bar'
  const xOf = (i: number): number =>
    banded ? PLOT_LEFT + ((i + 0.5) * plotW) / n : n === 1 ? PLOT_LEFT + plotW / 2 : PLOT_LEFT + (i * plotW) / (n - 1)
  return { top, plotW, plotH, scale, yOf, yClamp, xOf }
}

function gridAndAxes(spec: ChartSpec, L: CartLayout, pal: ChartPalette): string {
  let out = ''
  // dashed gridlines + y labels (the row: "dashed gridlines")
  for (const value of L.scale.ticks) {
    const y = L.yOf(value)
    out += `<line${attr('x1', PLOT_LEFT)}${attr('y1', y.toFixed(2))}${attr('x2', CHART_W - PLOT_RIGHT)}${attr('y2', y.toFixed(2))}${attr('stroke', pal.border2)}${attr('stroke-width', 1)}${attr('stroke-dasharray', '3 3')} />`
    out += `<text${attr('x', PLOT_LEFT - 6)}${attr('y', (y + 3.5).toFixed(2))}${attr('text-anchor', 'end')}${attr('font-size', 10)}${attr('fill', pal.text3)}>${esc(fmtTick(value, L.scale.step, spec.unit))}</text>`
  }
  // the x labels (and the x.caption when the fence used the x form)
  const yLab = CHART_H - PLOT_BOTTOM + 16
  spec.labels.forEach((lab, i) => {
    out += `<text${attr('x', L.xOf(i).toFixed(2))}${attr('y', yLab)}${attr('text-anchor', 'middle')}${attr('font-size', 10)}${attr('fill', pal.text3)}>${esc(truncateLabel(lab, 10))}</text>`
  })
  if (spec.xLabel) {
    out += `<text${attr('x', (PLOT_LEFT + L.plotW / 2).toFixed(2))}${attr('y', CHART_H - 6)}${attr('text-anchor', 'middle')}${attr('font-size', 10)}${attr('fill', pal.text3)}>${esc(truncateLabel(spec.xLabel, 40))}</text>`
  }
  return out
}

/** The legend of several series (the row: "legend for several series"):
    a right-aligned row under the title, one colour chip + name each. */
function seriesLegend(spec: ChartSpec, pal: ChartPalette, top: number): string {
  if (spec.series.length < 2) return ''
  const colors = chartSeriesColors(pal)
  const names = spec.series.map((s, i) => s.name ?? `Series ${i + 1}`)
  // approximate text width (6 px per character at font-size 10) so the row
  // stays inside the viewBox
  let total = 0
  const widths = names.map((n) => {
    const w = truncateLabel(n, 14).length * 6 + 20
    total += w + 12
    return w
  })
  let x = CHART_W - PLOT_RIGHT - total
  let out = ''
  names.forEach((n, i) => {
    const y = top - 14
    out += `<rect${attr('x', x.toFixed(2))}${attr('y', (y - 8).toFixed(2))}${attr('width', 9)}${attr('height', 9)}${attr('rx', 2)}${attr('fill', colors[i % colors.length])} />`
    out += `<text${attr('x', (x + 14).toFixed(2))}${attr('y', y.toFixed(2))}${attr('font-size', 10)}${attr('fill', pal.text3)}>${esc(truncateLabel(n, 14))}</text>`
    x += widths[i] + 12
  })
  return out
}

function dataRange(spec: ChartSpec): { min: number; max: number } {
  let min = 0
  let max = 0
  if (spec.type === 'stacked-bar') {
    // the stacked totals decide the range
    for (let i = 0; i < spec.labels.length; i++) {
      let pos = 0
      let neg = 0
      for (const s of spec.series) {
        const v = s.values[i]
        if (v >= 0) pos += v
        else neg += v
      }
      min = Math.min(min, neg)
      max = Math.max(max, pos)
    }
  } else {
    for (const s of spec.series) {
      for (const v of s.values) {
        min = Math.min(min, v)
        max = Math.max(max, v)
      }
    }
  }
  if (spec.yMin !== undefined) min = spec.yMin
  if (spec.yMax !== undefined) max = spec.yMax
  if (max <= min) max = min + 1
  return { min, max }
}

/**
 * The chart SVG as a string, for every type of the row: nice axis ticks,
 * dashed gridlines, data-tip value labels on hover (the app tooltip shows
 * them), a legend for several series, colours only from the palette (the
 * renderer resolves the CSS variables; the fallbacks keep a standalone
 * file painted), rounded bar tops and a responsive width (the viewBox
 * scales; the renderer sets width:100%). Pie and donut take the labels as
 * slices; scatter draws points only. Pure: string in, string out.
 */
export function buildChartSvgString(spec: ChartSpec, pal: ChartPalette = CHART_PALETTE_FALLBACK): string {
  const colors = chartSeriesColors(pal)
  const parts: string[] = []
  parts.push(
    `<svg${attr('xmlns', 'http://www.w3.org/2000/svg')}${attr('viewBox', `0 0 ${CHART_W} ${CHART_H}`)}${attr('role', 'img')}>`,
  )
  if (spec.title) {
    parts.push(`<title>${esc(spec.title)}</title>`)
    parts.push(
      `<text${attr('x', CHART_W / 2)}${attr('y', 26)}${attr('text-anchor', 'middle')}${attr('font-size', 15)}${attr('font-weight', 600)}${attr('fill', pal.text)}>${esc(spec.title)}</text>`,
    )
  }
  if (spec.type === 'pie' || spec.type === 'donut') {
    parts.push(pieSlices(spec, pal, colors, spec.type === 'donut'))
    return `${parts.join('')}</svg>`
  }
  const { min, max } = dataRange(spec)
  const L = cartLayout(spec, min, max)
  parts.push(gridAndAxes(spec, L, pal))
  parts.push(seriesLegend(spec, pal, L.top))
  if (spec.type === 'bar') parts.push(groupedBars(spec, L, colors))
  else if (spec.type === 'stacked-bar') parts.push(stackedBars(spec, L, colors))
  else if (spec.type === 'scatter') parts.push(scatterPoints(spec, L, colors))
  else parts.push(lineOrArea(spec, L, colors, spec.type === 'area'))
  return `${parts.join('')}</svg>`
}

function groupedBars(spec: ChartSpec, L: CartLayout, colors: string[]): string {
  const n = spec.labels.length
  const groupW = L.plotW / n
  const barW = Math.min(30, (groupW * 0.72) / spec.series.length)
  const totalW = barW * spec.series.length
  const y0 = L.yClamp(0)
  let out = ''
  spec.series.forEach((s, si) => {
    s.values.forEach((v, i) => {
      const x = PLOT_LEFT + i * groupW + (groupW - totalW) / 2 + si * barW
      const y = L.yClamp(v)
      const negative = v < 0
      out += `<path${attr('d', roundedBarPath(x, Math.min(y, y0), barW, Math.abs(y - y0), 4, negative))}${attr('fill', colors[si % colors.length])}${attr('data-tip', tipText(spec.labels[i], v, spec.unit, s.name))} />`
    })
  })
  return out
}

function stackedBars(spec: ChartSpec, L: CartLayout, colors: string[]): string {
  const n = spec.labels.length
  const groupW = L.plotW / n
  const barW = Math.min(46, groupW * 0.6)
  let out = ''
  for (let i = 0; i < n; i++) {
    let posBase = 0
    let negBase = 0
    spec.series.forEach((s, si) => {
      const v = s.values[i]
      const x = PLOT_LEFT + i * groupW + (groupW - barW) / 2
      if (v >= 0) {
        const yTop = L.yClamp(posBase + v)
        const yBase = L.yClamp(posBase)
        out += `<path${attr('d', roundedBarPath(x, yTop, barW, yBase - yTop, si === spec.series.length - 1 ? 4 : 0, false))}${attr('fill', colors[si % colors.length])}${attr('data-tip', tipText(spec.labels[i], v, spec.unit, s.name))} />`
        posBase += v
      } else {
        const yTop = L.yClamp(negBase)
        const yBase = L.yClamp(negBase + v)
        out += `<path${attr('d', roundedBarPath(x, yTop, barW, yBase - yTop, si === spec.series.length - 1 ? 4 : 0, true))}${attr('fill', colors[si % colors.length])}${attr('data-tip', tipText(spec.labels[i], v, spec.unit, s.name))} />`
        negBase += v
      }
    })
  }
  return out
}

function scatterPoints(spec: ChartSpec, L: CartLayout, colors: string[]): string {
  let out = ''
  spec.series.forEach((s, si) => {
    s.values.forEach((v, i) => {
      out += `<circle${attr('cx', L.xOf(i).toFixed(2))}${attr('cy', L.yOf(v).toFixed(2))}${attr('r', 4)}${attr('fill', colors[si % colors.length])}${attr('data-tip', tipText(spec.labels[i], v, spec.unit, s.name))} />`
    })
  })
  return out
}

function lineOrArea(spec: ChartSpec, L: CartLayout, colors: string[], area: boolean): string {
  let out = ''
  // the zero line clamped inside the scale: the area fills down to it
  const y0 = L.yOf(Math.max(L.scale.min, Math.min(0, L.scale.max)))
  spec.series.forEach((s, si) => {
    const color = colors[si % colors.length]
    const pts = s.values.map((v, i) => `${L.xOf(i).toFixed(2)},${L.yOf(v).toFixed(2)}`).join(' ')
    if (area && s.values.length > 0) {
      // the filled area down to the zero line, then the line on top
      out += `<path${attr('d', `M ${L.xOf(0).toFixed(2)} ${y0.toFixed(2)} L ${pts.split(' ').join(' L ')} L ${L.xOf(s.values.length - 1).toFixed(2)} ${y0.toFixed(2)} Z`)}${attr('fill', color)}${attr('fill-opacity', 0.18)}${attr('stroke', 'none')} />`
    }
    out += `<polyline${attr('points', pts)}${attr('fill', 'none')}${attr('stroke', color)}${attr('stroke-width', 2)}${attr('stroke-linecap', 'round')} />`
    s.values.forEach((v, i) => {
      out += `<circle${attr('cx', L.xOf(i).toFixed(2))}${attr('cy', L.yOf(v).toFixed(2))}${attr('r', 2.5)}${attr('fill', color)}${attr('data-tip', tipText(spec.labels[i], v, spec.unit, s.name))} />`
    })
  })
  return out
}

function pieSlices(spec: ChartSpec, pal: ChartPalette, colors: string[], donut: boolean): string {
  const values = spec.series[0].values.map((v) => Math.max(0, v))
  const total = values.reduce((a, b) => a + b, 0)
  const cx = donut ? CHART_W / 2 : 170
  const cy = spec.title ? 46 + (CHART_H - 46 - 20) / 2 : 26 + (CHART_H - 26 - 20) / 2
  const r = Math.min(140, (CHART_H - (spec.title ? 46 : 26) - 20) / 2)
  const ri = donut ? r * 0.55 : 0
  let angle = -Math.PI / 2
  let out = ''
  const slices = total > 0 ? values.map((v) => v / total) : values.map(() => 1 / Math.max(1, values.length))
  slices.forEach((frac, i) => {
    const color = colors[i % colors.length]
    const label = spec.labels[i] ?? `Slice ${i + 1}`
    const tip = `${label}: ${fmtNum(values[i])}${spec.unit ? ` ${spec.unit}` : ''}${total > 0 ? ` (${pctText(frac)})` : ''}`
    if (slices.length === 1 || frac >= 0.9999) {
      // a full circle: the arc would degenerate to one point
      out += donut
        ? `<path${attr('d', `M ${cx - r} ${cy} A ${r} ${r} 0 1 1 ${cx + r} ${cy} A ${r} ${r} 0 1 1 ${cx - r} ${cy} Z M ${cx - ri} ${cy} A ${ri} ${ri} 0 1 0 ${cx + ri} ${cy} A ${ri} ${ri} 0 1 0 ${cx - ri} ${cy} Z`)}${attr('fill', color)}${attr('data-tip', tip)} />`
        : `<circle${attr('cx', cx)}${attr('cy', cy)}${attr('r', r)}${attr('fill', color)}${attr('data-tip', tip)} />`
      return
    }
    const a0 = angle
    const a1 = angle + frac * Math.PI * 2
    angle = a1
    const x0 = cx + r * Math.cos(a0)
    const y0 = cy + r * Math.sin(a0)
    const x1 = cx + r * Math.cos(a1)
    const y1 = cy + r * Math.sin(a1)
    const large = frac > 0.5 ? 1 : 0
    if (donut) {
      const xi0 = cx + ri * Math.cos(a1)
      const yi0 = cy + ri * Math.sin(a1)
      const xi1 = cx + ri * Math.cos(a0)
      const yi1 = cy + ri * Math.sin(a0)
      out += `<path${attr('d', [
        `M ${x0.toFixed(2)} ${y0.toFixed(2)}`,
        `A ${r} ${r} 0 ${large} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`,
        `L ${xi0.toFixed(2)} ${yi0.toFixed(2)}`,
        `A ${ri} ${ri} 0 ${large} 0 ${xi1.toFixed(2)} ${yi1.toFixed(2)}`,
        'Z',
      ].join(' '))}${attr('fill', color)}${attr('data-tip', tip)} />`
    } else {
      out += `<path${attr('d', [
        `M ${cx.toFixed(2)} ${cy.toFixed(2)}`,
        `L ${x0.toFixed(2)} ${y0.toFixed(2)}`,
        `A ${r} ${r} 0 ${large} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`,
        'Z',
      ].join(' '))}${attr('fill', color)}${attr('data-tip', tip)} />`
    }
  })
  // legend on the right: at most 12 rows; past 12 labels the 12th row is
  // the "+N more" line instead of a label (never drawn over one)
  const maxLegend = 12
  const shown = spec.labels.length > maxLegend ? maxLegend - 1 : spec.labels.length
  const lx = donut ? CHART_W - 150 : 350
  for (let i = 0; i < shown; i++) {
    const rowY = (spec.title ? 46 : 26) + 16 + i * 18
    out += `<rect${attr('x', lx)}${attr('y', rowY - 8)}${attr('width', 9)}${attr('height', 9)}${attr('rx', 2)}${attr('fill', colors[i % colors.length])} />`
    out += `<text${attr('x', lx + 14)}${attr('y', rowY)}${attr('font-size', 10.5)}${attr('fill', pal.text3)}>${esc(truncateLabel(spec.labels[i], 20))}</text>`
  }
  if (spec.labels.length > maxLegend) {
    const rowY = (spec.title ? 46 : 26) + 16 + (maxLegend - 1) * 18
    out += `<text${attr('x', lx + 14)}${attr('y', rowY)}${attr('font-size', 10.5)}${attr('fill', pal.text3)}>${esc(`+${spec.labels.length - maxLegend + 1} more`)}</text>`
  }
  return out
}