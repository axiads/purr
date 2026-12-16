/**
 * Audit 55 zone 3 (F10): the XML entity decoder shared by docx.ts and
 * xlsx.ts. A numeric entity outside the Unicode range (above 0x10FFFF, or a
 * huge decimal) or a lone surrogate (0xD800-0xDFFF) becomes U+FFFD instead of
 * throwing a RangeError that failed the whole document parse.
 */

const REPLACEMENT = '�'

function fromCodePointSafe(cp: number): string {
  if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return REPLACEMENT
  if (cp >= 0xd800 && cp <= 0xdfff) return REPLACEMENT
  return String.fromCodePoint(cp)
}

export function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => fromCodePointSafe(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => fromCodePointSafe(parseInt(dec, 10)))
    .replace(/&amp;/g, '&') // last: never re-decode the entities produced above
}
