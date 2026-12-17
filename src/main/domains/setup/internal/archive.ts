/**
 * Row 18 (setup design §4.3): extragerea arhivelor, fara nicio
 * dependinta externa.
 *
 * - .tar.gz / .tgz (zlib.createGunzip) si .tar.zst (zlib.createZstdDecompress)
 *   printru un mic cititor tar in flux (ustar, nume lungi GNU, antete pax;
 *   fisiere obisnuite, directoare, symlink-uri).
 * - .zip ( pachetele Windows, Basalt Windows): deschis cu tool-ul OS prin
 *   execFile, FARA shell: Windows tar.exe -xf (bsdtar), macOS ditto -x -k,
 *   Linux unzip. Listarea se verifica INAINTE de extragere (modul de listare
 *   al tool-ului); dupa extragere un audit prinde symlink-urile care escapa
 *   (target-ul lor e in datele intrarii, nu in numele listate).
 * - Intotdeauna intr-un folder temporar langa tintei, apoi un singur rename.
 *   Intrari refuzate: cai absolute, segmente '..', fisiere device, symlink-uri
 *   al caror target paroseste folderul. La refuz, in tinta nu ramane nimic
 *   (folderul temporar e sters, rename-ul are loc doar la succes).
 *
 * Regula de siguranta a intrarilor (assertSafeEntryPath /
 * assertSymlinkTargetInside) e pura si impartasita de caiile tar si zip.
 */
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, stat, symlink } from 'node:fs/promises'
import { RM_RETRY, renameRetry } from '../../../lib/fsRetry'
import { basename, dirname, join } from 'node:path'
import { createGunzip, createZstdDecompress } from 'node:zlib'
import { type ExtractOptions, TAR_BLOCK, assertNoSymlinkOnPath, assertSafeEntryPath, assertSymlinkTargetInside, auditSymlinks, detectArchiveKind, platformOf } from './archiveRules'
import { defaultExec, extractZipInto } from './zipExtract'
export { assertSafeEntryPath, assertSymlinkTargetInside, detectArchiveKind } from './archiveRules'
export type { ArchiveKind, ExecFileImpl, ExecResult, ExtractOptions, Platform } from './archiveRules'

/* ================= cititorul tar in flux ================= */

class BlockReader {
  private buf: Buffer = Buffer.alloc(0)
  private readonly iter: AsyncIterator<Buffer | string>

  constructor(source: AsyncIterable<Buffer | string>) {
    this.iter = source[Symbol.asyncIterator]()
  }

  private async fill(): Promise<boolean> {
    while (this.buf.length < TAR_BLOCK) {
      const { done, value } = await this.iter.next()
      if (done) return false
      this.buf = Buffer.concat([this.buf, Buffer.isBuffer(value) ? value : Buffer.from(String(value))])
    }
    return true
  }

  /** Urmatatorul bloc de 512 de octeti; null la sfarsitul arhivei. */
  async nextBlock(): Promise<Buffer | null> {
    if (await this.fill()) {
      const block = this.buf.subarray(0, TAR_BLOCK)
      this.buf = this.buf.subarray(TAR_BLOCK)
      return block
    }
    if (this.buf.length > 0) {
      throw new Error('archive ended mid-block (truncated?)')
    }
    return null
  }

  /**
   * Cel mult n octeti (cel putin unul) din ce e deja decomprimat: datele unui
   * fisier se scriu pe bucati mari, nu cate 512 octeti.
   */
  async nextChunk(n: number): Promise<Buffer> {
    while (this.buf.length === 0) {
      const { done, value } = await this.iter.next()
      if (done) throw new Error('archive ended in the middle of a file entry (truncated?)')
      this.buf = Buffer.isBuffer(value) ? value : Buffer.from(String(value))
    }
    const take = Math.min(n, this.buf.length)
    const out = this.buf.subarray(0, take)
    this.buf = this.buf.subarray(take)
    return out
  }

  /** Exact n octeti, prin one sau mai multe blocuri (datele unei intrari). */
  async nextBytes(n: number): Promise<Buffer> {
    while (this.buf.length < n) {
      const { done, value } = await this.iter.next()
      if (done) throw new Error('archive ended in the middle of a file entry (truncated?)')
      this.buf = Buffer.concat([this.buf, Buffer.isBuffer(value) ? value : Buffer.from(String(value))])
    }
    const out = this.buf.subarray(0, n)
    this.buf = this.buf.subarray(n)
    return out
  }
}

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i++) {
    if (block[i] !== 0) return false
  }
  return true
}

function cString(block: Buffer, offset: number, len: number): string {
  const field = block.subarray(offset, offset + len)
  const end = field.indexOf(0)
  return (end >= 0 ? field.subarray(0, end) : field).toString('utf8')
}

/**
 * Camp numeric tar: octal (text, terminat in NUL/spatiu) sau base-256 cand
 * primul bit e setat (GNU, valori > 8 GiB). Convenția base-256 (big-endian
 * fara semn minus 2^(8*len-1)) e verificata impotriva iesirii reale de GNU tar
 * 1.35 pe aceasta masina (camp de 12 octeti, 9 GiB).
 */
function parseNumericField(block: Buffer, offset: number, len: number, label: string, what: string): number {
  const field = block.subarray(offset, offset + len)
  if (field.length > 0 && (field[0] & 0x80) !== 0) {
    let u = 0n
    for (const b of field) u = (u << 8n) | BigInt(b)
    const value = u - (1n << BigInt(8 * len - 1))
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`${label}: corrupt tar ${what} field (base-256)`)
    }
    return Number(value)
  }
  const text = field.toString('latin1').replace(/\0[\s\S]*$/, '').trim()
  if (!text) return 0
  if (!/^[0-7]+$/.test(text)) {
    throw new Error(`${label}: corrupt tar ${what} field ${JSON.stringify(text)}`)
  }
  const n = parseInt(text, 8)
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${label}: corrupt tar ${what} field ${JSON.stringify(text)}`)
  }
  return n
}

interface TarHeader {
  name: string
  mode: number
  size: number
  typeFlag: string
  linkName: string
}

function parseTarHeader(block: Buffer, label: string): TarHeader {
  let sum = 0
  for (let i = 0; i < TAR_BLOCK; i++) {
    sum += i >= 148 && i < 156 ? 0x20 : block[i]
  }
  const stored = parseNumericField(block, 148, 8, label, 'checksum')
  if (sum !== stored) {
    throw new Error(`${label}: corrupt tar header (checksum ${stored} != computed ${sum})`)
  }
  let name = cString(block, 0, 100)
  const magic = block.subarray(257, 263).toString('latin1')
  if (magic.startsWith('ustar')) {
    const prefix = cString(block, 345, 155)
    if (prefix) name = `${prefix}/${name}`
  }
  return {
    name,
    mode: parseNumericField(block, 100, 8, label, 'mode'),
    size: parseNumericField(block, 124, 12, label, 'size'),
    typeFlag: String.fromCharCode(block[156]),
    linkName: cString(block, 157, 100),
  }
}

/** Antete pax: inregistrari "<len> <cheie>=<valoare>\n". */
function parsePaxRecords(text: string, label: string): Record<string, string> {
  const out: Record<string, string> = {}
  let i = 0
  while (i < text.length) {
    const spaceIdx = text.indexOf(' ', i)
    if (spaceIdx < 0) throw new Error(`${label}: corrupt pax header record`)
    const len = Number(text.slice(i, spaceIdx))
    if (!Number.isInteger(len) || len <= 0 || i + len > text.length || len <= spaceIdx - i + 1) {
      throw new Error(`${label}: corrupt pax header record length`)
    }
    const record = text.slice(i, i + len)
    const eq = record.indexOf('=')
    if (eq < 0) throw new Error(`${label}: corrupt pax header record`)
    out[record.slice(spaceIdx - i + 1, eq)] = record.slice(eq + 1, len - 1)
    i += len
  }
  return out
}

async function writeEntryFile(reader: BlockReader, dest: string, size: number, mode: number, label: string): Promise<void> {
  if (!Number.isFinite(size) || size < 0) {
    throw new Error(`${label}: negative or invalid file size`)
  }
  const ws = createWriteStream(dest)
  let streamError: Error | null = null
  let onStreamError: (e: Error) => void = () => undefined
  ws.on('error', (e) => {
    streamError = e as Error
    onStreamError(e as Error)
  })
  try {
    let written = 0
    while (written < size) {
      const data = await reader.nextChunk(Math.min(1 << 20, size - written))
      if (streamError) throw streamError
      const ok = ws.write(data)
      // row 85 (F13): an error while backpressured never emits 'drain'
      if (!ok) {
        await new Promise<void>((resolve, reject) => {
          if (streamError) { reject(streamError); return }
          onStreamError = reject
          ws.once('drain', () => { onStreamError = () => undefined; resolve() })
        })
      }
      written += data.length
    }
  } catch (e) {
    ws.destroy()
    throw e
  }
  if (streamError) {
    ws.destroy()
    throw streamError
  }
  await new Promise<void>((res, rej) => {
    ws.once('close', () => res())
    ws.once('error', (e) => rej(e))
    ws.end()
  })
  // Review row 18 F3: bitii de executie din arhiva se pastreaza (binarele
  // motoarelor trebuie sa ruleze); setuid/setgid/sticky si scrierea pentru
  // grup/altii nu se preiau niciodata.
  await chmod(dest, (mode & 0o755) | 0o600)
}

/** Datele unui antet meta (GNU 'L'/'K', pax): `size` octeti, plus umplutura pana la 512. */
async function readMetaData(reader: BlockReader, size: number, label: string): Promise<Buffer> {
  if (!Number.isFinite(size) || size <= 0 || size > 1 << 20) {
    throw new Error(`${label}: corrupt tar metadata header (size ${size})`)
  }
  const data = Buffer.from(await reader.nextBytes(size))
  const pad = (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK
  if (pad > 0) await reader.nextBytes(pad)
  return data
}

/**
 * Citirea tar in flux: un antet per bloc, datele pe blocuri urmatoare.
 * Metadatele (GNU 'L'/'K', pax 'x'/'X'/'g') se aplica urmatoarei intrari.
 * Tipurile neacoperite (hardlink, device, altele) sunt refuzate explicit.
 */
async function extractTarStream(source: AsyncIterable<Buffer | string>, folder: string, label: string): Promise<void> {
  const reader = new BlockReader(source)
  let pendingName: string | null = null
  let pendingLink: string | null = null
  let pendingSize: number | null = null
  let sawTerminator = false
  for (;;) {
    const block = await reader.nextBlock()
    if (block === null) break
    if (isZeroBlock(block)) {
      sawTerminator = true
      break // markerele de final ale arhivei
    }
    const header = parseTarHeader(block, label)
    const typeFlag = header.typeFlag

    if (typeFlag === 'L' || typeFlag === 'K') {
      const data = await readMetaData(reader, header.size, label)
      const text = data.toString('utf8').replace(/\0[\s\S]*$/, '')
      if (typeFlag === 'L') pendingName = text
      else pendingLink = text
      continue
    }
    if (typeFlag === 'x' || typeFlag === 'X' || typeFlag === 'g') {
      const data = await readMetaData(reader, header.size, label)
      // header.size acopera exact inregistrarile (pot fi mai multe blocuri)
      const records = parsePaxRecords(data.toString('utf8').replace(/\0[\s\S]*$/, ''), label)
      if (typeof records['path'] === 'string') pendingName = records['path']
      if (typeof records['linkpath'] === 'string') pendingLink = records['linkpath']
      if (typeof records['size'] === 'string' && records['size'] !== '') {
        const n = Number(records['size'])
        if (!Number.isFinite(n) || n < 0) throw new Error(`${label}: corrupt pax size record`)
        pendingSize = n
      }
      continue
    }

    const name = pendingName ?? header.name
    const size = pendingSize ?? header.size
    const linkName = pendingLink ?? header.linkName
    pendingName = null
    pendingLink = null
    pendingSize = null

    if (!name) throw new Error(`${label}: entry with an empty name refused`)

    if (typeFlag === '5') {
      assertSafeEntryPath(name, folder)
      await assertNoSymlinkOnPath(folder, name)
      await mkdir(join(folder, name), { recursive: true })
      continue
    }
    if (typeFlag === '\0' || typeFlag === '0' || typeFlag === '7') {
      assertSafeEntryPath(name, folder)
      await assertNoSymlinkOnPath(folder, name)
      const dest = join(folder, name)
      await mkdir(dirname(dest), { recursive: true })
      await writeEntryFile(reader, dest, size, header.mode, label)
      // tar umple datele fisierului la un multiplu de 512; padding-ul se sare,
      // altfel urmatoarea citire de antet ar fi dezalinata
      const pad = (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK
      if (pad > 0) await reader.nextBytes(pad)
      continue
    }
    if (typeFlag === '2') {
      assertSafeEntryPath(name, folder)
      assertSymlinkTargetInside(linkName, name, folder)
      await assertNoSymlinkOnPath(folder, name)
      const dest = join(folder, name)
      await mkdir(dirname(dest), { recursive: true })
      await symlink(linkName, dest)
      continue
    }
    if (typeFlag === '1') {
      throw new Error(`${label}: entry ${JSON.stringify(name)} refused: hardlinks are not allowed`)
    }
    if (typeFlag === '3' || typeFlag === '4' || typeFlag === '6') {
      throw new Error(`${label}: entry ${JSON.stringify(name)} refused: device files are not allowed`)
    }
    throw new Error(
      `${label}: entry ${JSON.stringify(name)} refused: unsupported entry type ${JSON.stringify(typeFlag)}`,
    )
  }
  // o arhiva tar se termina cu blocuri zero; lipsa lor inseamna ca arhiva e trunchiata
  if (!sawTerminator) {
    throw new Error(`${label}: archive ended without a terminator (truncated?)`)
  }
}

function openTarSource(
  archivePath: string,
  kind: 'tar.gz' | 'tar.zst',
): { decompressed: AsyncIterable<Buffer>; cleanup: () => void } {
  const input = createReadStream(archivePath)
  const decompressor = kind === 'tar.zst' ? createZstdDecompress() : createGunzip()
  // pipe nu propaga erorile sursei: le leaga manual
  input.on('error', (e) => decompressor.destroy(e))
  input.pipe(decompressor)
  return {
    decompressed: decompressor as unknown as AsyncIterable<Buffer>,
    cleanup: () => {
      input.destroy()
      decompressor.destroy()
    },
  }
}

/* ================= intrarea principala ================= */

/**
 * Extragere intr-un folder tinta care nu trebuie sa existe: intai un folder
 * temporar langa tinta (§4.3), extragerea are loc acolo, apoi un singur rename. La
 * orice eroare folderul temporar e sters si tinta ramane neatinsa.
 */
export async function extractArchive(
  archivePath: string,
  targetDir: string,
  options: ExtractOptions = {},
): Promise<void> {
  const platform = options.platform ?? platformOf()
  const exec = options.execFileImpl ?? defaultExec
  const label = basename(archivePath)

  let archiveStat
  try {
    archiveStat = await stat(archivePath)
  } catch {
    throw new Error(`Archive not found: ${archivePath}`)
  }
  if (!archiveStat.isFile()) throw new Error(`Archive is not a file: ${archivePath}`)

  const kind = detectArchiveKind(archivePath)
  if (!kind) {
    throw new Error(
      `Unsupported archive format: ${label} (purr extracts .tar.gz/.tgz, .tar.zst and .zip)`,
    )
  }
  if (!targetDir || typeof targetDir !== 'string') {
    throw new Error('extractArchive needs a target folder')
  }
  const targetExists = await stat(targetDir).then(
    () => true,
    (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return false
      throw e
    },
  )
  if (targetExists) throw new Error(`Target folder already exists: ${targetDir}`)

  await mkdir(dirname(targetDir), { recursive: true })
  const tmp = await mkdtemp(join(dirname(targetDir), `.${basename(targetDir)}.tmp-`))
  try {
    if (kind === 'zip') {
      await extractZipInto(tmp, archivePath, platform, exec, label)
    } else {
      const { decompressed, cleanup } = openTarSource(archivePath, kind)
      try {
        await extractTarStream(decompressed, tmp, label)
      } finally {
        cleanup()
      }
      // un symlink validat la scriere poate iesi din folder printr-unul scris dupa el
      await auditSymlinks(tmp)
    }
    await renameRetry(tmp, targetDir)
  } catch (e) {
    await rm(tmp, { recursive: true, force: true, ...RM_RETRY })
    throw e
  }
}
