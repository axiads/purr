/**
 * Row 64 part 2: a minimal ZIP WRITER on node:zlib (deflateRawSync) plus a
 * table-driven CRC-32. Zero dependencies, the sibling of the reader in
 * parsers/zip.ts (that one reads the central directory; this one writes a
 * archive the reader - and Word/Excel - accept).
 *
 * Only what the office writers need: UTF-8 file names, method 8 (deflate)
 * when it helps and method 0 (stored) otherwise, no data descriptors, no
 * ZIP64 (the sizes of an export never approach the 32-bit limits), no
 * comments. Local headers carry the real sizes and CRC (Word checks them);
 * the central directory and the EOCD are written to match, so
 * readZipEntries of parsers/zip.ts reads the archive back.
 */
import { deflateRawSync } from 'node:zlib'

export interface ZipFileInput {
  /** the entry name inside the archive ('word/document.xml', 'xl/workbook.xml', ...) */
  name: string
  data: Uint8Array
}

/* ---------------- CRC-32 (IEEE, the ZIP polynomial) ---------------- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/* ---------------- the archive ---------------- */

const SIG_LOCAL = 0x04034b50 // PK\x03\x04
const SIG_CD = 0x02014b50 // PK\x01\x02
const SIG_EOCD = 0x06054b50 // PK\x05\x06

/** A fixed DOS timestamp: the archives of two runs may differ in content
    only, never in a clock (reproducible exports make the tests stable). */
const DOS_TIME = 0 // 00:00:00
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1 // 2026-01-01

export function writeZip(files: ZipFileInput[]): Uint8Array {
  const chunks: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const f of files) {
    const nameBytes = new TextEncoder().encode(f.name)
    if (nameBytes.length > 0xffff) throw new Error('ZIP: file name too long')
    const crc = crc32(f.data)
    const deflated = deflateRawSync(f.data)
    const useStore = deflated.length >= f.data.length
    const body = useStore ? f.data : deflated
    const method = useStore ? 0 : 8
    // local file header (30 bytes + name) + the body
    const local = new Uint8Array(30 + nameBytes.length + body.length)
    const lv = new DataView(local.buffer, local.byteOffset, local.byteLength)
    lv.setUint32(0, SIG_LOCAL, true)
    lv.setUint16(4, 20, true) // version needed: 2.0
    lv.setUint16(6, 0x0800, true) // flags: UTF-8 names
    lv.setUint16(8, method, true)
    lv.setUint16(10, DOS_TIME, true)
    lv.setUint16(12, DOS_DATE, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, body.length, true)
    lv.setUint32(22, f.data.length, true)
    lv.setUint16(26, nameBytes.length, true)
    lv.setUint16(28, 0, true) // extra len
    local.set(nameBytes, 30)
    local.set(body, 30 + nameBytes.length)
    chunks.push(local)
    // central directory entry (46 bytes + name)
    const cd = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cd.buffer, cd.byteOffset, cd.byteLength)
    cv.setUint32(0, SIG_CD, true)
    cv.setUint16(4, 20, true) // version made by: 2.0
    cv.setUint16(6, 20, true) // version needed: 2.0
    cv.setUint16(8, 0x0800, true) // flags: UTF-8 names
    cv.setUint16(10, method, true)
    cv.setUint16(12, DOS_TIME, true)
    cv.setUint16(14, DOS_DATE, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, body.length, true)
    cv.setUint32(24, f.data.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint16(30, 0, true) // extra
    cv.setUint16(32, 0, true) // comment
    cv.setUint16(34, 0, true) // disk number
    cv.setUint16(36, 0, true) // internal attributes
    cv.setUint32(38, 0o100644 << 16, true) // external attributes: regular file
    cv.setUint32(42, offset, true) // local header offset
    cd.set(nameBytes, 46)
    central.push(cd)
    offset += local.length
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, SIG_EOCD, true)
  ev.setUint16(4, 0, true) // disk number
  ev.setUint16(6, 0, true) // disk with the central directory
  ev.setUint16(8, files.length, true)
  ev.setUint16(10, files.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, offset, true)
  ev.setUint16(20, 0, true) // comment length
  const total = offset + cdSize + 22
  const out = new Uint8Array(total)
  let p = 0
  for (const c of chunks) {
    out.set(c, p)
    p += c.length
  }
  for (const c of central) {
    out.set(c, p)
    p += c.length
  }
  out.set(eocd, p)
  return out
}