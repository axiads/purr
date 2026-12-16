/* chat: the run and result exports (CSV, HTML/PDF report, save to the work
   folder) */
import type { RunMsg } from './types'
import { basename, esc, toast, api, schedulePersist } from '../../../shell'
import { renderRichInto } from '../../../richRender'
import { engine } from '../../providers'
import { saveTextFile, cur } from '../../workspace'
import { INVOICES } from './legacyBlocks'
import { portableFileName } from '../../../../../shared/fileNames'
/* ---------------- quick actions on real run data (M4) ---------------- */

/** CSV text of a run's tables: one block per table, quoted like the demo export. */
function runCsvText(m: RunMsg): string {
  const blocks: string[] = []
  ;(m.tables ?? []).forEach((t) => {
    blocks.push([t.columns, ...t.rows].map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(';')).join('\r\n'))
  })
  return '\uFEFF' + blocks.join('\r\n\r\n')
}

function runFileName(m: RunMsg, ext: string): string {
  const t = (m.tables ?? [])[0]
  const base = t ? basename(t.title).replace(/\.[^.]+$/, '') : 'run-result'
  // never collide with the source file the table was extracted from
  // row 78: a table title like 'Sales: Q3' must be a valid Windows file name
  return `${portableFileName(base || 'run-result', 'run-result')}-export.${ext}`
}

/** Row 42 part 24: the answer of the exported report, rendered like the card
    (lists, inline code, fenced blocks). renderRichInto parses the model text
    into DOM nodes with textContent only - model text never becomes innerHTML;
    serialising those nodes is what the export HTML string needs. */
function answerReportHtml(m: RunMsg): string {
  if (!m.answer) return ''
  const box = document.createElement('div')
  renderRichInto(box, m.answer)
  return `<div style="font-size:12px">${box.innerHTML}</div>`
}

/** HTML report of the run: tables rendered as real tables, plus the answer. */
function runReportHtml(m: RunMsg): string {
  const tables = (m.tables ?? []).map((t) =>
    `<h3>${esc(t.title)}</h3>
    <table border="1" cellspacing="0" cellpadding="6" style="border-collapse:collapse;font-size:12px">
      <tr>${t.columns.map((c) => `<th>${esc(c)}</th>`).join('')}</tr>
      ${t.rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}
    </table>`).join('\n')
  const kpis = (m.kpis ?? []).map((k) => `<li>${esc(k.label)}: <b>${esc(k.value)}</b>${k.sub ? ` (${esc(k.sub)})` : ''}</li>`).join('')
  const answer = answerReportHtml(m)
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${esc(m.title)} - Purr</title></head>
    <body style="font-family:Inter,system-ui,sans-serif;padding:32px;color:#14161A">
      <h2>${esc(m.title)}</h2>
      <p style="font-size:12px;color:#5F6673">Generated ${new Date().toLocaleString('en-GB')} · model ${engine.selected ?? 'local'}</p>
      ${kpis ? `<ul>${kpis}</ul>` : ''}
      ${tables}
      ${answer}
    </body></html>`
}

export async function exportRunCsv(m: RunMsg): Promise<void> {
  const text = runCsvText(m)
  if (!text.replace('\uFEFF', '').trim()) { toast('The run produced no table to export', '!'); return }
  await saveTextFile(runFileName(m, 'csv'), text)
}

export async function exportRunPdf(m: RunMsg): Promise<void> {
  const s = cur()
  const saved = await api.export.pdf({ html: runReportHtml(m), defaultName: runFileName(m, 'pdf'), baseDir: s.workFolder })
  if (saved) toast(`PDF exported: ${saved}`)
  else toast('PDF export cancelled')
}

export async function saveRunToFolder(m: RunMsg): Promise<void> {
  // real artifact content first (files the run wrote), then the tables as CSV
  const art = (m.artifacts ?? [])[0]
  if (art) {
    try {
      const r = await api.fs.readFile(art.path)
      if (r.kind === 'text') { await saveTextFile(basename(art.path), r.text); return }
    } catch { /* unreadable artifact: fall back to the table CSV */ }
  }
  await exportRunCsv(m)
}

/* row 49 part 2: organizePlanText / summaryText / runNextStep are gone with
   the demo path (the result cards' demo actions above). */

/* ---------------- real exports to disk ---------------- */

function csvRows(block: string): string[][] {
  if (block === 'invoices') {
    return [['Invoice no.', 'Vendor', 'Date', 'Amount (RON)', 'Status'],
      ...INVOICES.map((r) => [r.nr, r.furnizor, r.data, r.suma, r.statusText])]
  }
  return [['Month', 'Planned', 'Actual', 'Deviation'],
    ['January', '1200', '1340', '+11.7%'], ['February', '1200', '1105', '-7.9%'],
    ['March', '1200', '1489', '+24.1%'], ['July', '1200', '1362', '+13.5%']]
}

function csvString(block: string): string {
  const rows = csvRows(block)
  return '\uFEFF' + rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(';')).join('\r\n')
}

async function writeCsv(block: string, fileName: string): Promise<void> {
  const s = cur()
  const csv = csvString(block)
  if (s.workFolder) {
    const target = `${s.workFolder.replace(/[/\\]$/, '')}/${fileName}`
    try {
      await api.fs.writeFile(target, csv)
      toast(`Saved to ${target}`)
      schedulePersist()
      return
    } catch (err) {
      toast(`Could not write to the folder: ${err instanceof Error ? err.message : String(err)}`, '!')
      return
    }
  }
  const chosen = await api.fs.saveDialog(fileName, null)
  if (!chosen) { toast('Export cancelled'); return }
  try {
    await api.fs.writeFile(chosen, csv)
    toast(`CSV exported: ${chosen}`)
  } catch (err) {
    toast(`Write error: ${err instanceof Error ? err.message : String(err)}`, '!')
  }
}

export async function exportCSV(block: string): Promise<void> {
  await writeCsv(block, block === 'invoices' ? 'invoices-q3.csv' : 'budget-deviations.csv')
}

export async function saveResultToFolder(block: string): Promise<void> {
  await writeCsv(block, block === 'invoices' ? 'invoices-q3-extract.csv' : 'budget-deviations.csv')
}

function reportHtml(block: string): string {
  const title = block === 'invoices' ? 'Q3 Invoices' : 'Budget Deviations'
  const tableHtml = block === 'invoices'
    ? `<table border="1" cellspacing="0" cellpadding="6" style="border-collapse:collapse;font-size:12px">
        <tr>${['No.', 'Vendor', 'Date', 'Amount', 'Status'].map((h) => `<th>${h}</th>`).join('')}</tr>
        ${INVOICES.map((r) => `<tr><td>${r.nr}</td><td>${r.furnizor}</td><td>${r.data}</td><td align="right">${r.suma}</td><td>${r.statusText}</td></tr>`).join('')}
      </table>`
    : `<table border="1" cellspacing="0" cellpadding="6" style="border-collapse:collapse;font-size:12px">
        <tr>${['Month', 'Planned', 'Actual', 'Deviation'].map((h) => `<th>${h}</th>`).join('')}</tr>
        <tr><td>January</td><td align="right">1200</td><td align="right">1340</td><td>+11.7%</td></tr>
        <tr><td>February</td><td align="right">1200</td><td align="right">1105</td><td>-7.9%</td></tr>
        <tr><td>March</td><td align="right">1200</td><td align="right">1489</td><td>+24.1%</td></tr>
        <tr><td>July</td><td align="right">1200</td><td align="right">1362</td><td>+13.5%</td></tr>
      </table>`
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${title} - Purr</title></head>
    <body style="font-family:Inter,system-ui,sans-serif;padding:32px;color:#14161A">
      <h2>${title} - extracted by Purr (local)</h2>
      <p style="font-size:12px;color:#5F6673">Generated ${new Date().toLocaleString('en-GB')} · model ${engine.selected ?? 'demo'}</p>
      ${tableHtml}
    </body></html>`
}

export async function exportPDF(block: string): Promise<void> {
  const s = cur()
  const name = block === 'invoices' ? 'invoices-q3.pdf' : 'budget-deviations.pdf'
  const saved = await api.export.pdf({ html: reportHtml(block), defaultName: name, baseDir: s.workFolder })
  if (saved) toast(`PDF exported: ${saved}`)
  else toast('PDF export cancelled')
}
