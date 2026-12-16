/* chat: the result blocks (demo tables and charts) */
import type { ResultMsg } from './types'
import { CHECK_SVG, esc, fmtSize } from '../../../shell'
import { cur, metaCache } from '../../workspace'
import { exportCSV, exportPDF, saveResultToFolder } from './exports'
import { INVOICES } from './legacyBlocks'
/* ---------------- result blocks ---------------- */

export function renderResult(m: ResultMsg): HTMLElement {
  const holder = document.createElement('div')
  holder.className = 'result-card'

  const head = document.createElement('div')
  head.className = 'result-head'
  const titles: Record<string, string> = { invoices: 'Q3 invoices table - extracted from PDF', budget: 'Budget deviations planned vs actual', organize: 'Media organization plan', inventory: 'Folder inventory', summary: 'Structured summary', artifact: 'Generated artifact', discrepancy: 'Invoice vs budget discrepancies' }
  head.innerHTML = `${CHECK_SVG}<span class="r-title">${esc(titles[m.block] || 'Result')}</span>`
  if (m.note) {
    const n = document.createElement('span')
    n.className = 'run-note'
    n.style.margin = '0 0 0 auto'
    n.textContent = m.note
    head.appendChild(n)
  }
  holder.appendChild(head)

  const body = document.createElement('div')
  body.className = 'result-body'

  const stPill = (r: { tone: string; statusText: string }) => `<span class="st ${r.tone}">${esc(r.statusText)}</span>`

  if (m.block === 'invoices') {
    body.innerHTML = `
      <div class="kpis">
        <div class="kpi"><div class="k-lab">Total Q3 invoices</div><div class="k-val">18,996.40</div><div class="k-sub">RON · 6 rows of 14 invoices</div></div>
        <div class="kpi"><div class="k-lab">Overdue</div><div class="k-val">6,300.00</div><div class="k-sub">RON · 1 invoice, 18 days late</div></div>
        <div class="kpi"><div class="k-lab">Discrepancies found</div><div class="k-val">2</div><div class="k-sub">due date + undeclared amount</div></div>
      </div>
      <h4>Extracted data (6 rows of 14 invoices)</h4>
      <table class="data">
        <thead><tr><th>Invoice no.</th><th>Vendor</th><th>Date</th><th style="text-align:right">Amount (RON)</th><th>Status</th></tr></thead>
        <tbody>
          ${INVOICES.map((r) => `
            <tr>
              <td class="mono">${r.nr}</td>
              <td>${r.furnizor}</td>
              <td>${r.data}</td>
              <td class="num">${r.suma}</td>
              <td>${stPill(r)}</td>
            </tr>`).join('')}
          <tr class="total"><td colspan="3">Total</td><td class="num">18,996.40</td><td></td></tr>
        </tbody>
      </table>
      <div class="summary-box">
        <ul>
          <li>Q3 total: <b>18,996.40 RON</b>, of which 6,300.00 overdue (IT Partners SRL).</li>
          <li>An amount of 980.00 RON (Logistics Plus) does not appear in the annual budget.</li>
          <li>Largest expense category: IT services (33%).</li>
        </ul>
      </div>`
  }
  else if (m.block === 'budget') {
    body.innerHTML = `
      <h4>Deviations over 10% (office category)</h4>
      <table class="data">
        <thead><tr><th>Month</th><th style="text-align:right">Planned</th><th style="text-align:right">Actual</th><th style="text-align:right">Deviation</th></tr></thead>
        <tbody>
          <tr><td>January</td><td class="num">1,200</td><td class="num">1,340</td><td class="num"><span class="st warn">+11.7%</span></td></tr>
          <tr><td>February</td><td class="num">1,200</td><td class="num">1,105</td><td class="num"><span class="st ok">-7.9%</span></td></tr>
          <tr><td>March</td><td class="num">1,200</td><td class="num">1,489</td><td class="num"><span class="st bad">+24.1%</span></td></tr>
          <tr><td>July</td><td class="num">1,200</td><td class="num">1,362</td><td class="num"><span class="st warn">+13.5%</span></td></tr>
        </tbody>
      </table>
      <div class="summary-box"><ul>
        <li>3 of 9 months went over plan by more than 10%.</li>
        <li>Annual average for the office category: 1,279 RON/month (plan: 1,200).</li>
      </ul></div>`
  }
  else if (m.block === 'organize') {
    body.innerHTML = `
      <h4>Proposed structure for ~/Documents/Media</h4>
      <div class="codebox">Media/
├── 2025-03/team-building/   (12 files, 2 duplicates)
├── 2025-06/product-launch/  (9 files)
├── 2025-09/seminar/         (14 files, 1 duplicate)
├── 2026-01/dog-daycare/     (7 files)
├── 2026-08/offsite/         (3 files)
└── to-verify/               (3 possible duplicates)</div>
      <div class="summary-box"><ul>
        <li>48 files, 6 events, 3 confirmed duplicates (~41 MB recoverable).</li>
        <li>Nothing was moved yet: the plan runs only on your command.</li>
      </ul></div>`
  }
  else if (m.block === 'inventory') {
    const s = cur()
    body.innerHTML = `
      <h4>Inventory ${esc(s.workFolder ?? 'folder')}</h4>
      <table class="data">
        <thead><tr><th>Type</th><th style="text-align:right">Files</th><th style="text-align:right">Total</th></tr></thead>
        <tbody>
          <tr><td>PDF</td><td class="num">${s.files.filter((p) => p.endsWith('.pdf')).length}</td><td class="num">${fmtSize(s.files.filter((p) => p.endsWith('.pdf')).reduce((a, p) => a + (metaCache.get(p)?.size ?? 0), 0))}</td></tr>
          <tr><td>CSV/JSON</td><td class="num">${s.files.filter((p) => /\.(csv|json)$/i.test(p)).length}</td><td class="num">${fmtSize(s.files.filter((p) => /\.(csv|json)$/i.test(p)).reduce((a, p) => a + (metaCache.get(p)?.size ?? 0), 0))}</td></tr>
          <tr><td>TXT/MD</td><td class="num">${s.files.filter((p) => /\.(txt|md)$/i.test(p)).length}</td><td class="num">${fmtSize(s.files.filter((p) => /\.(txt|md)$/i.test(p)).reduce((a, p) => a + (metaCache.get(p)?.size ?? 0), 0))}</td></tr>
          <tr><td>IMG</td><td class="num">${s.files.filter((p) => /\.(png|jpe?g)$/i.test(p)).length}</td><td class="num">${fmtSize(s.files.filter((p) => /\.(png|jpe?g)$/i.test(p)).reduce((a, p) => a + (metaCache.get(p)?.size ?? 0), 0))}</td></tr>
        </tbody>
      </table>`
  }
  else if (m.block === 'summary') {
    body.innerHTML = `
      <h4>Key points</h4>
      <div class="summary-box"><ul>
        <li>Q3 reports are finalized on Friday (owner: Maria).</li>
        <li>The local model is tested on invoices this week.</li>
        <li>Next meeting: Dec 16, 2026.</li>
        <li>Automation idea: monthly reports generated directly from invoices.</li>
      </ul></div>`
  }
  else if (m.block === 'discrepancy') {
    body.innerHTML = `
      <h4>Discrepancies found (2)</h4>
      <table class="data">
        <thead><tr><th>Invoice</th><th>Problem</th><th style="text-align:right">Amount (RON)</th><th>Suggested action</th></tr></thead>
        <tbody>
          <tr><td class="mono">FAC-2026-0903</td><td>Not declared in the annual budget</td><td class="num">980.00</td><td>Add the "logistics" category to the budget</td></tr>
          <tr><td class="mono">FAC-2026-0802</td><td>Overdue by 18 days (contract: 15 days)</td><td class="num">6,300.00</td><td>Check clause 4.2 and plan the payment</td></tr>
        </tbody>
      </table>
      <div class="summary-box"><ul>
        <li>Estimated late penalties: 0.2%/day x 18 days x 6,300 RON = <b>226.80 RON</b>.</li>
      </ul></div>`
  }
  else if (m.block === 'artifact') {
    body.innerHTML = `
      <h4>Q3 banner - generated locally</h4>
      <div class="artifact">
        <svg width="200" height="100" viewBox="0 0 220 110" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Generated banner">
          <defs><linearGradient id="bg1" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stop-color="#123B34"/><stop offset="1" stop-color="#0B0C0E"/>
          </linearGradient></defs>
          <rect width="220" height="110" rx="6" fill="url(#bg1)"/>
          <circle cx="180" cy="30" r="18" fill="#2DD4BF" opacity=".5"/>
          <path d="M0 85 L60 55 L110 78 L160 45 L220 70 L220 110 L0 110 Z" fill="#0E9384" opacity=".6"/>
          <text x="14" y="34" font-family="Inter, sans-serif" font-size="15" fill="#F3F4F6" font-weight="600">Q3 Report</text>
          <text x="14" y="50" font-family="monospace" font-size="9" fill="#8A93A2">generated by purr · 1024x576</text>
        </svg>
        <div class="a-meta">
          <b>banner-q3.svg</b>
          1024 x 576 px · 48 KB<br>
          local diffusion, 20 steps, nothing sent to the cloud
        </div>
      </div>`
  }

  holder.appendChild(body)

  /* quick actions (real: write to disk) */
  const actions = document.createElement('div')
  actions.className = 'result-actions'

  const mkAct = (label: string, primary: boolean, fn: () => void) => {
    const b = document.createElement('button')
    b.className = 'act' + (primary ? ' primary' : '')
    b.textContent = label
    b.addEventListener('click', fn)
    return b
  }

  if (m.block === 'invoices' || m.block === 'budget') {
    actions.appendChild(mkAct('Export CSV', true, () => { void exportCSV(m.block) }))
    actions.appendChild(mkAct('Export PDF', false, () => { void exportPDF(m.block) }))
    actions.appendChild(mkAct('Save to folder', false, () => { void saveResultToFolder(m.block) }))
  }
  // row 49 part 2: the demo actions ('Run next step', 'Save plan to folder',
  // 'Run the move', 'Export PNG', 'Generate a variant') are gone with the
  // demo path; the result cards of an organize/artifact/summary block keep
  // their data, the real exports stay on the invoices/budget cards

  holder.appendChild(actions)
  return holder
}
