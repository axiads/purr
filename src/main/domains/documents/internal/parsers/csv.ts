/**
 * CSV: detectie de separator (; , tab) cu campuri quoted si parser complet.
 * Inlocuieste split-ul naiv folosit de demo. Doar logica pura, fara node.
 */

const CANDIDATES = [',', ';', '\t'] as const

/**
 * Alege separatorul: cel mai frecvent, numarat in afara citatelor,
 * pe primele 20 de linii. Egalitate -> ordinea din CANDIDATES.
 */
export function detectCsvSeparator(text: string): string {
  const lines = text.split(/\r\n|\r|\n/).slice(0, 20)
  let best: string = CANDIDATES[0]
  let bestCount = -1
  for (const cand of CANDIDATES) {
    let count = 0
    for (const line of lines) count += countOutsideQuotes(line, cand)
    if (count > bestCount) {
      best = cand
      bestCount = count
    }
  }
  return best
}

function countOutsideQuotes(line: string, sep: string): number {
  let count = 0
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') inQuotes = !inQuotes
    else if (!inQuotes && ch === sep) count++
  }
  return count
}

/** Parser CSV complet: quoted fields, "" ca ghilimele escapat, newline in citate. */
export function parseCsv(text: string, sep?: string): string[][] {
  const s = sep ?? detectCsvSeparator(text)
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let i = 0
  // row 85 (F28): whether the row being built had a quoted field; a final
  // row of one empty QUOTED field ("") is data, not a blank trailing line
  let rowQuoted = false
  const quotedRows: boolean[] = []
  const pushField = (): void => {
    row.push(field)
    field = ''
  }
  const pushRow = (): void => {
    pushField()
    rows.push(row)
    quotedRows.push(rowQuoted)
    row = []
    rowQuoted = false
  }
  while (i < text.length) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 2
          continue
        }
        inQuotes = false
        i++
        continue
      }
      field += ch
      i++
      continue
    }
    if (ch === '"') {
      inQuotes = true
      rowQuoted = true
      i++
      continue
    }
    if (ch === s) {
      pushField()
      i++
      continue
    }
    if (ch === '\r') {
      if (text[i + 1] === '\n') i++
      pushRow()
      i++
      continue
    }
    if (ch === '\n') {
      pushRow()
      i++
      continue
    }
    field += ch
    i++
  }
  // ultima linie, daca nu s-a terminat cu newline
  if (field.length > 0 || row.length > 0 || rowQuoted) pushRow()
  // linii complet goale (doar un rand terminat de newline) sunt eliminate de la coada
  while (rows.length > 0 && !quotedRows[rows.length - 1] && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') rows.pop()
  return rows
}
