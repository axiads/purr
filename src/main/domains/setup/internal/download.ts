/**
 * Row 18 (setup design §4.1): downloader-ul. Doar Node built-ins:
 * fetch manual cu redirect-uri (sourceOrigin.ts), .part + Range pentru reluare,
 * SHA-256 pe intreg fisierul (partul existent e re-hasat intai), verificare de
 * disc inainte de start, anulare prin AbortSignal (partul ramane pentru reluare).
 *
 * Regula "fara hash publicat, nu se download-e" (decizia 4): spec.sha256 e
 * obligatoriu; un hash care nu e 64 de hex/zecimale e o eroare.
 *
 * Espatiul liber vine din fs.statfs pe directorul dest; testele il pot
 * injecta pe opts.freeSpaceMiB (clarification-ul randului 18).
 */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rm, stat, statfs } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fetchSource } from './sourceOrigin'
import { renameRetry } from '../../../lib/fsRetry'

export interface DownloadSpec {
  url: string
  /** calea finala; cat timp se download-e exista '.part' langa ea */
  dest: string
  /** obligatoriu: SHA-256 publicat de sursa ('sha256:' prefix optionat) */
  sha256: string
  sizeBytes?: number
  /** Authorization pentru repo-urile HF gate-uite (decizia 4 / §2.3) */
  headers?: Record<string, string>
}

export interface DownloadOptions {
  /** espatiul liber in MiB pe filesystem-ul dest; default: fs.statfs */
  freeSpaceMiB?: () => Promise<number>
  /** default: currentTestOrigin() (PURR_SETUP_TEST_ORIGIN) */
  testOrigin?: string | null
}

export const CHECKSUM_MISMATCH_MESSAGE =
  'Checksum mismatch: the download was corrupted or changed at the source.'

const MIB = 1048576

function normalizeSha(raw: unknown): string {
  return String(raw ?? '').trim().replace(/^sha256:/i, '').toLowerCase()
}

/**
 * Download-ul unui fisier verificat. Semnatura din planul §4.1; al patrulea
 * argument optional doar pentru sursele injectabile (spatiu liber, origin de
 * test). La succes: fisierul e redenumit din .part in dest. La esec de hash:
 * .part e sters si eroarea e CHECKSUM_MISMATCH_MESSAGE. La anulare: .part
 * ramane pe disc pentru reluarea urmatoarei incercari.
 */
export async function download(
  spec: DownloadSpec,
  signal: AbortSignal,
  onProgress: (done: number, total: number) => void,
  options: DownloadOptions = {},
): Promise<void> {
  if (!spec || typeof spec.url !== 'string' || !spec.url) {
    throw new Error('Download needs a URL')
  }
  if (!spec || typeof spec.dest !== 'string' || !spec.dest) {
    throw new Error('Download needs a destination path')
  }
  const sha256 = normalizeSha(spec.sha256)
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error(
      `Download needs the SHA-256 published by the source; got ${JSON.stringify(spec.sha256 ?? '')}`,
    )
  }
  signal.throwIfAborted()

  const part = `${spec.dest}.part`
  await mkdir(dirname(spec.dest), { recursive: true })

  // un .part existent continua de unde s-a oprit (§4.1)
  let partSize = 0
  try {
    const st = await stat(part)
    partSize = st.size
  } catch {
    /* nu exista inca .part */
  }

  const freeSpaceMiB =
    options.freeSpaceMiB ??
    (async () => {
      const st = await statfs(dirname(spec.dest))
      return (Number(st.bsize) * Number(st.bavail)) / MIB
    })

  // verificare de disc inainte de start (§4.1): liber > rest + 10%
  const checkDisk = async (remaining: number | null): Promise<void> => {
    if (remaining === null || remaining <= 0) return
    const free = await freeSpaceMiB()
    // rest + 10% cu aritmetica intreaga: 100 MiB da exact 110, nu 110.00000000000001
    const neededMiB = (remaining + Math.ceil(remaining / 10)) / MIB
    if (free < neededMiB) {
      throw new Error(
        `Not enough disk space: ${spec.dest} needs about ${Math.ceil(neededMiB)} MiB and ${Math.floor(free)} MiB are free`,
      )
    }
  }

  let total: number | null =
    typeof spec.sizeBytes === 'number' && Number.isFinite(spec.sizeBytes) && spec.sizeBytes > 0
      ? spec.sizeBytes
      : null
  if (total !== null) await checkDisk(Math.max(0, total - partSize))

  const headers: Record<string, string> = { ...(spec.headers ?? {}) }
  if (partSize > 0) headers['Range'] = `bytes=${partSize}-`

  let res = await fetchSource(spec.url, { headers, signal, testOrigin: options.testOrigin })

  // 416: partul e la/sfarsitul fisierului - se reia de la zero o data
  if (res.status === 416 && partSize > 0) {
    await rm(part, { force: true })
    partSize = 0
    delete headers['Range']
    res = await fetchSource(spec.url, { headers, signal, testOrigin: options.testOrigin })
  }

  if (res.status !== 200 && res.status !== 206) {
    await res.body?.cancel().catch(() => undefined)
    throw new Error(`Download failed: the server answered HTTP ${res.status} for ${spec.url}`)
  }

  // un 200 in loc de 206: serverul a ignorat Range, se reia de la zero (§4.1)
  if (res.status === 200) partSize = 0
  const appending = res.status === 206 && partSize > 0

  const contentLength = Number(res.headers.get('content-length'))
  if (res.status === 206) {
    const m = /bytes \d+-\d+\/(\d+)/.exec(res.headers.get('content-range') ?? '')
    if (m) total = Number(m[1])
    else if (Number.isFinite(contentLength) && contentLength >= 0) total = partSize + contentLength
  } else if (Number.isFinite(contentLength) && contentLength >= 0) {
    total = contentLength
  }
  await checkDisk(total !== null ? Math.max(0, total - partSize) : null)

  // hash-ul acopera intreg fisierul: partul existent intai (§4.1)
  const hash = createHash('sha256')
  if (appending) {
    for await (const chunk of createReadStream(part)) {
      signal.throwIfAborted()
      hash.update(chunk as Buffer)
    }
  }

  const writeStream = createWriteStream(part, { flags: appending ? 'a' : 'w' })
  let received = 0
  try {
    if (!res.body) {
      throw new Error(`Download failed: the server sent no body for ${spec.url}`)
    }
    await pipeline(
      Readable.fromWeb(res.body as import('node:stream/web').ReadableStream),
      new Transform({
        transform(chunk: Buffer, _enc, cb) {
          hash.update(chunk)
          received += chunk.length
          onProgress(partSize + received, total ?? 0)
          cb(null, chunk)
        },
      }),
      writeStream,
    )
  } catch (err) {
    writeStream.destroy()
    if (signal.aborted || (err as Error)?.name === 'AbortError') {
      // §4.1: .part ramane pentru o reluare ulterioara
      throw Object.assign(new Error('Download cancelled'), { name: 'AbortError' })
    }
    throw err
  }

  const digest = hash.digest('hex')
  if (digest !== sha256) {
    await rm(part, { force: true })
    throw new Error(CHECKSUM_MISMATCH_MESSAGE)
  }
  // row 79 (O4): an antivirus scanning the fresh download holds it for a moment
  await renameRetry(part, spec.dest)
  onProgress(total ?? 0, total ?? 0)
}