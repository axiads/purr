/* owner 2026-12-18: the editor's find-in-file matching, pure so the tests
   read it straight: case-insensitive (the owner searched 'germania' for the
   'Germania' in a file), every match with its range. */

export interface FindMatch {
  start: number
  end: number
}

/** Every case-insensitive occurrence of the query in the value, in order.
    The query is a literal: its regex characters are escaped. An empty query
    matches nothing (the find bar shows no count then). */
export function findMatches(value: string, query: string): FindMatch[] {
  if (query === '') return []
  const re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
  const out: FindMatch[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(value)) !== null) {
    out.push({ start: m.index, end: m.index + m[0].length })
    if (m[0] === '') re.lastIndex++ // a zero-length match would loop forever
  }
  return out
}