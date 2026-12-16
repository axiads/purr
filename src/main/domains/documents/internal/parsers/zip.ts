/**
 * Cititor ZIP minimal, partajat de docx.ts, xlsx.ts si (row 46 part 3) de
 * modulele de skills (import din .zip).
 * Doar built-in-uri Node (node:zlib): zero dependinte externe.
 *
 * Citeste central directory-ul (sfarsitul fisierului), nu local headers-urile:
 * asa functioneaza si cu data descriptors (bit 3 al flag-urilor), unde
 * dimensiunile din local header sunt 0. ZIP64 nu e suportat (aruncă clar).
 * CRC-ul nu e verificat: scope-ul M2 e extragerea de text, nu integritatea.
 *
 * Row 46 part 3: readZipEntries expune si atributele externe ale fiecarei
 * intrari (unix mode din jumatatea sus a campului de external attributes), ca
 * cititorul de skills sa poata REFUZA intrarile symlink, si primeste caps
 * optionale (maxFiles / maxTotalBytes) din dimensiunile din central directory,
 * verificate inainte de a dezarhiva orice intrare; inflateRawSync primeste si
 * maxOutputLength ca a doua bariera (un central directory care minte nu poate
 * produce un buffer mai mare decat cel declarat). readZip ramane exact
 * contractul vechi (docx/xlsx): Map<cale, bytes> fara filtrare; audit 55 zone 3
 * (F2): docx/xlsx ii dau acum OFFICE_ZIP_CAPS.
 */
import { inflateRawSync } from 'node:zlib'

const SIG_EOCD = 0x06054b50 // PK\x05\x06
const SIG_CD = 0x02014b50 // PK\x01\x02
const SIG_LOCAL = 0x04034b50 // PK\x03\x04

export interface ZipEntry {
  /** numele intrarii din central directory (ca poate, cu / sau cu prefix de folder) */
  name: string
  /** bytes dezarhisiai (gol pentru directoare) */
  data: Buffer
  /** true cand external attributes marcheaza un symlink (unix mode 0o120000) */
  isSymlink: boolean
  /** true cand numele se termina in / (director) */
  isDirectory: boolean
  /** dimensiunea declarata dezarhidata in central directory (bytes) */
  size: number
}

export interface ZipCaps {
  /** numar maxim de intrari care nu sunt directoare */
  maxFiles: number
  /** suma maxima a dimensiunilor dezarhidata (bytes), din central directory */
  maxTotalBytes: number
}

/**
 * Audit 55 zone 3 (F2): the caps of the docx/xlsx path. The 10 MB on-disk gate
 * of files.ts does not bound what a deflate bomb expands to; these caps are
 * checked on the central directory sizes before anything is inflated, and
 * inflateRawSync's maxOutputLength holds a directory that lies about them.
 * 200 MB of XML is far above any real office document that fits in 10 MB.
 */
export const OFFICE_ZIP_CAPS: ZipCaps = { maxFiles: 5000, maxTotalBytes: 200 * 1024 * 1024 }

/** Intoarce Map<cale din zip, bytes decomprimate>, in ordinea central directory-ului. */
export function readZip(buf: Buffer, caps?: ZipCaps): Map<string, Buffer> {
  const out = new Map<string, Buffer>()
  for (const e of readZipEntries(buf, caps)) {
    if (!e.isDirectory) out.set(e.name, e.data)
  }
  return out
}

/**
 * Row 46 part 3: cititorul cu detalii. Parcurge central directory-ul o data
 * si colecteaza meta + dimensiuni; cand caps sunt cerute, numarul de fisiere
 * si suma dimensiunilor sunt verificate AICI, inainte ca orice intrare sa
 * fie dezarhisata. La dezarhisare, method 8 foloseste maxOutputLength =
 * dimensiunea declarata (o intrare care creste peste ce a declarat arunca),
 * iar method 0 (stored) trebuie sa se potriveasca exact.
 */
export function readZipEntries(buf: Buffer, caps?: ZipCaps): ZipEntry[] {
  const eocd = findEocd(buf)
  if (eocd < 0) throw new Error('ZIP: end-of-central-directory not found (not a ZIP file?)')
  const total = buf.readUInt16LE(eocd + 10)
  const cdSize = buf.readUInt32LE(eocd + 12)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (cdOffset === 0xffffffff || total === 0xffff || cdSize === 0xffffffff) {
    throw new Error('ZIP: ZIP64 archives are not supported')
  }
  if (cdOffset + cdSize > buf.length) throw new Error('ZIP: central directory beyond end of file')

  interface CdMeta {
    name: string
    method: number
    compSize: number
    size: number
    localOffset: number
    externalAttrs: number
    isDirectory: boolean
  }
  const metas: CdMeta[] = []
  let p = cdOffset
  for (let i = 0; i < total; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== SIG_CD) {
      throw new Error(`ZIP: bad central directory entry #${i}`)
    }
    const method = buf.readUInt16LE(p + 10)
    const compSize = buf.readUInt32LE(p + 20)
    const size = buf.readUInt32LE(p + 24)
    const externalAttrs = buf.readUInt32LE(p + 38)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOffset = buf.readUInt32LE(p + 42)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    p += 46 + nameLen + extraLen + commentLen
    metas.push({ name, method, compSize, size, localOffset, externalAttrs, isDirectory: name.endsWith('/') })
  }

  // caps din central directory, inainte de orice dezarhivare (row 46 part 3)
  if (caps) {
    const files = metas.filter((m) => !m.isDirectory)
    if (files.length > caps.maxFiles) {
      throw new Error(`ZIP: ${files.length} files exceed the ${caps.maxFiles}-file limit`)
    }
    let sum = 0
    for (const m of files) sum += m.size
    if (sum > caps.maxTotalBytes) {
      throw new Error(`ZIP: ${sum} uncompressed bytes exceed the ${caps.maxTotalBytes}-byte limit`)
    }
  }

  const out: ZipEntry[] = []
  for (const m of metas) {
    // unix mode = jumatatea sus a external attributes; symlink = 0o120000
    const unixMode = (m.externalAttrs >>> 16) & 0xffff
    const isSymlink = (unixMode & 0o170000) === 0o120000
    if (m.isDirectory) {
      out.push({ name: m.name, data: Buffer.alloc(0), isSymlink, isDirectory: true, size: m.size })
      continue
    }
    if (m.localOffset + 30 > buf.length || buf.readUInt32LE(m.localOffset) !== SIG_LOCAL) {
      throw new Error(`ZIP: bad local header for ${m.name}`)
    }
    const localNameLen = buf.readUInt16LE(m.localOffset + 26)
    const localExtraLen = buf.readUInt16LE(m.localOffset + 28)
    const dataStart = m.localOffset + 30 + localNameLen + localExtraLen
    const comp = buf.subarray(dataStart, dataStart + m.compSize)
    if (comp.length !== m.compSize) throw new Error(`ZIP: truncated data for ${m.name}`)

    let data: Buffer
    if (m.method === 0) data = Buffer.from(comp) // stored
    else if (m.method === 8) {
      // maxOutputLength: un central directory care declara 0 sau o dimensiune
      // mai mica decat datele reale nu poate produce un buffer mai mare
      data = inflateRawSync(comp, { maxOutputLength: m.size > 0 ? m.size : 1 })
    } else throw new Error(`ZIP: unsupported compression method ${m.method} for ${m.name}`)
    if (m.method === 0 && data.length !== m.size) {
      throw new Error(`ZIP: stored entry ${m.name} does not match its central directory size`)
    }
    out.push({ name: m.name, data, isSymlink, isDirectory: false, size: m.size })
  }
  return out
}

function findEocd(buf: Buffer): number {
  // EOCD e la sfarsiu, optional urmat de comment (max 65557 bytes)
  const min = Math.max(0, buf.length - 22 - 65535)
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) return i
  }
  return -1
}