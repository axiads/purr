#!/usr/bin/env node
/**
 * Row 46 part 3 fake: a local HTTP server on an EPHEMERAL port (never a
 * fixed one, never the real network) serving everything the Add skill >
 * From URL flow needs, per the owner's standing rule that the tests use
 * only local fakes:
 *
 *   GET /skill/SKILL.md            a raw, valid SKILL.md (name skill-url-demo)
 *   GET /skill/mismatch/SKILL.md   frontmatter name != folder name (refused)
 *   GET /gh/repos/:owner/:repo/contents/:path
 *                                  a fake GitHub contents API listing (the
 *                                  entries carry type/size/download_url like
 *                                  docs.github.com/en/rest/repos/contents;
 *                                  download_url points back at this server)
 *        paths: folder   (SKILL.md + notes.md + a dir entry, which the
 *                         client must skip), toomany (51 file entries > the
 *                         50-file cap), symlink (a symlink entry),
 *                         empty ([])
 *   GET /zip/good.zip              one top folder zip-demo/ (SKILL.md + notes.md)
 *   GET /zip/zipslip.zip           an entry ../../evil.txt (zip-slip)
 *   GET /zip/symlink.zip           a symlink entry (unix mode 0o120000)
 *   GET /zip/noskill.zip           no SKILL.md inside
 *   GET /zip/mixed.zip             a root file before the top folder (refused)
 *   GET /redir/..., /redir-http/... redirects (loopback followed, plain-http
 *                                  non-loopback refused)
 *   GET /big/skill-url-demo/SKILL.md  3 MB chunked, over the 2 MB cap
 *   GET /requests                  the recorded requests (method + url), so
 *                                  the UI checks can prove the fetch is
 *                                  user-initiated and hits exactly these URLs
 *
 * Prints `PURR_FAKE_READY skill <port>` like every other fake in scripts/
 * (runtime-harness.mjs spawnFakeServer reads that marker).
 *
 * buildTestZip is exported for the unit tests too (one definition for one
 * piece of logic): stored (method 0) and deflated (method 8) entries,
 * directory entries and symlink entries (external attributes). The zip is
 * read back by src/main/domains/documents/internal/parsers/zip.ts readZipEntries (node:zlib only).
 *
 * Run standalone: node scripts/fake-skill-server.mjs
 */
import http from 'node:http'
import zlib from 'node:zlib'

/* ---------------- the zip builder (shared with test-extensions.mjs) ---------------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/**
 * Builds a minimal ZIP archive. entries: [{ name, content?: string|Buffer,
 * method?: 'store'|'deflate' (default 'store'), symlink?: boolean,
 * dir?: boolean }]. Symlink entries carry the target path as content and
 * unix mode 0o120777 in the external attributes (what zip.ts reads as
 * isSymlink). Returns a Buffer.
 */
export function buildTestZip(entries) {
  const locals = []
  const central = []
  let offset = 0
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8')
    const content = e.dir ? Buffer.alloc(0) : Buffer.isBuffer(e.content) ? e.content : Buffer.from(String(e.content ?? ''), 'utf8')
    const method = e.method === 'deflate' ? 8 : 0
    const data = method === 8 ? zlib.deflateRawSync(content) : content
    const crc = crc32(content)
    const unixMode = e.symlink ? 0o120777 : e.dir ? 0o040755 : 0o100644
    const externalAttrs = (unixMode << 16) >>> 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0, 6) // flags
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10) // time
    local.writeUInt16LE(0x21, 12) // date: 1980-01-01 (valid DOS date)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(content.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28) // extra len
    locals.push(local, nameBuf, data)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(0x031e, 4) // made by: unix
    cd.writeUInt16LE(20, 6) // version needed
    cd.writeUInt16LE(0, 8) // flags
    cd.writeUInt16LE(method, 10)
    cd.writeUInt16LE(0, 12) // time
    cd.writeUInt16LE(0x21, 14) // date
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(data.length, 20)
    cd.writeUInt32LE(content.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(0, 30) // extra
    cd.writeUInt16LE(0, 32) // comment
    cd.writeUInt16LE(0, 34) // disk
    cd.writeUInt16LE(0, 36) // internal attrs
    cd.writeUInt32LE(externalAttrs, 38)
    cd.writeUInt32LE(offset, 42) // local header offset
    central.push(cd, nameBuf)
    offset += local.length + nameBuf.length + data.length
  }
  const cdBuf = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cdBuf, eocd])
}

/* ---------------- the fixtures ---------------- */

const SKILL_MD = [
  '---',
  'name: skill-url-demo',
  'description: A demo skill served by the row 46 fake for tests.',
  '---',
  '',
  '# Skill URL demo',
  '',
  'ROW46-SKILL-BODY',
  '',
].join('\n')

const NOTES_MD = '# Notes\n\nAn auxiliary file of the same skill.\n'

/** frontmatter name != folder name: the agentskills.io rule refuses it */
const MISMATCH_MD = [
  '---',
  'name: other-name',
  'description: The folder says mismatch, the frontmatter says something else.',
  '---',
  '',
  '# Mismatch',
  '',
].join('\n')

/* ---------------- the server ---------------- */

const requests = []

function json(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body, null, 2), 'utf8')
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': buf.length })
  res.end(buf)
}

function text(res, status, body, type = 'text/markdown; charset=utf-8') {
  const buf = Buffer.from(body, 'utf8')
  res.writeHead(status, { 'content-type': type, 'content-length': buf.length })
  res.end(buf)
}

function zip(res, buf) {
  res.writeHead(200, { 'content-type': 'application/zip', 'content-length': buf.length })
  res.end(buf)
}

/** a GitHub contents API listing for a folder at `port` */
function ghListing(port, pathSeg) {
  const base = `http://127.0.0.1:${port}`
  const enc = (s) => encodeURIComponent(s)
  if (pathSeg === 'toomany') {
    const files = []
    for (let i = 0; i < 51; i++) {
      files.push({
        name: `f${String(i).padStart(2, '0')}.md`,
        path: `toomany/f${String(i).padStart(2, '0')}.md`,
        size: NOTES_MD.length,
        type: 'file',
        download_url: `${base}/skill/SKILL.md`,
      })
    }
    return files
  }
  if (pathSeg === 'symlink') {
    return [
      { name: 'SKILL.md', path: 'symlink/SKILL.md', size: SKILL_MD.length, type: 'file', download_url: `${base}/skill/SKILL.md` },
      { name: 'linked', path: 'symlink/linked', size: 12, type: 'symlink', download_url: null },
    ]
  }
  if (pathSeg === 'empty') return []
  // 'folder' (and any other path): the files of that folder + a dir entry
  // the client must skip (no recursion)
  return [
    { name: 'SKILL.md', path: `${pathSeg}/SKILL.md`, size: SKILL_MD.length, type: 'file', download_url: `${base}/skill/SKILL.md` },
    { name: 'notes.md', path: `${pathSeg}/notes.md`, size: NOTES_MD.length, type: 'file', download_url: `${base}/skill/notes.md` },
    { name: 'sub', path: `${pathSeg}/sub`, size: 0, type: 'dir', download_url: null },
  ]
}

export function createFakeSkillServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    requests.push({ method: req.method ?? 'GET', url: url.pathname + url.search })
    if (req.method !== 'GET') {
      text(res, 405, 'method not allowed', 'text/plain; charset=utf-8')
      return
    }
    const p = url.pathname
    if (p === '/requests') {
      json(res, 200, requests)
      return
    }
    if (p === '/skill/SKILL.md' || p === '/skill-url-demo/SKILL.md') {
      // /skill-url-demo/SKILL.md is the RAW flow fixture: the parent segment
      // is the folder name the frontmatter name must equal
      text(res, 200, SKILL_MD)
      return
    }
    if (p === '/skill/notes.md') {
      text(res, 200, NOTES_MD)
      return
    }
    if (p === '/skill/mismatch/SKILL.md') {
      text(res, 200, MISMATCH_MD)
      return
    }
    const gh = /^\/gh\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/.exec(p)
    if (gh) {
      json(res, 200, ghListing(Number(server.address()?.port ?? 0), gh[1]))
      return
    }
    if (p === '/zip/good.zip') {
      zip(res, buildTestZip([
        { name: 'zip-demo/', dir: true },
        { name: 'zip-demo/SKILL.md', content: SKILL_MD.replace('skill-url-demo', 'zip-demo') },
        { name: 'zip-demo/notes.md', content: NOTES_MD },
      ]))
      return
    }
    if (p === '/zip/zipslip.zip') {
      zip(res, buildTestZip([
        { name: 'zip-slip/', dir: true },
        { name: 'zip-slip/SKILL.md', content: SKILL_MD.replace('skill-url-demo', 'zip-slip') },
        { name: '../../evil.txt', content: 'escaped the folder\n' },
      ]))
      return
    }
    if (p === '/zip/symlink.zip') {
      zip(res, buildTestZip([
        { name: 'zip-link/', dir: true },
        { name: 'zip-link/SKILL.md', content: SKILL_MD.replace('skill-url-demo', 'zip-link') },
        { name: 'zip-link/linked', content: '../elsewhere', symlink: true },
      ]))
      return
    }
    // review-1 F4: a root file BEFORE the top folder (mixed layout, refused
    // in either order)
    if (p === '/zip/mixed.zip') {
      zip(res, buildTestZip([
        { name: 'README.md', content: NOTES_MD },
        { name: 'zip-mixed/SKILL.md', content: SKILL_MD.replace('skill-url-demo', 'zip-mixed') },
      ]))
      return
    }
    // review-1 F5: every redirect hop passes the https-only rule; a loopback
    // hop is followed in test mode, a plain-http non-loopback hop is refused
    // before any request reaches it
    if (p === '/redir/skill-url-demo/SKILL.md') {
      res.writeHead(302, { location: '/skill-url-demo/SKILL.md', 'content-length': 0 })
      res.end()
      return
    }
    if (p === '/redir-http/skill-url-demo/SKILL.md') {
      res.writeHead(302, { location: 'http://192.0.2.1/skill-url-demo/SKILL.md', 'content-length': 0 })
      res.end()
      return
    }
    // review-1 F5: a body over the 2 MB cap sent chunked (no content-length):
    // the cap must hold while reading
    if (p === '/big/skill-url-demo/SKILL.md') {
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' })
      const chunk = Buffer.alloc(256 * 1024, 0x61)
      let sent = 0
      const pump = () => {
        while (sent < 12) {
          sent++
          if (!res.write(chunk)) { res.once('drain', pump); return }
        }
        res.end()
      }
      res.on('error', () => undefined)
      pump()
      return
    }
    if (p === '/zip/noskill.zip') {
      zip(res, buildTestZip([
        { name: 'no-skill/', dir: true },
        { name: 'no-skill/notes.md', content: NOTES_MD },
      ]))
      return
    }
    text(res, 404, 'not found', 'text/plain; charset=utf-8')
  })
  return server
}

// standalone: listen on an ephemeral port and print the ready marker
const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`
if (isMain) {
  const server = createFakeSkillServer()
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port
    console.log(`PURR_FAKE_READY skill ${port}`)
  })
}