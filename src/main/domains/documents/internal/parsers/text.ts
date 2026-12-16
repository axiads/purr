/**
 * Citire hardened pentru fisiere text (txt, md, csv, json):
 * plafon de dimensiune, UTF-8 si eliminare BOM. Doar built-in-uri Node.
 */
import { promises as fs } from 'node:fs'

export const MAX_TEXT_BYTES = 2 * 1024 * 1024

/** Decodifica un buffer UTF-8, eliminand BOM-ul (EF BB BF) de la inceput. */
export function decodeText(buf: Buffer): string {
  let s = buf.toString('utf8')
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1)
  return s
}

/** Citește un fisier text cu plafon de dimensiune; aruncă clar peste plafon. */
export async function readTextFile(path: string): Promise<string> {
  const st = await fs.stat(path)
  if (st.size > MAX_TEXT_BYTES) throw new Error(`File too large for preview (max ${MAX_TEXT_BYTES / (1024 * 1024)} MB)`)
  const buf = await fs.readFile(path)
  return decodeText(buf)
}
