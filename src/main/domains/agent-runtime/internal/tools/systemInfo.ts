/* ============================================================
   Row 62 part 1a: the read-only system_info tool.

   Every session has it, folderless included: the computer
   state (CPU, memory, swap, disk usage of / and home, uptime,
   top processes, GPU) needs no approval and reads no session
   file, so it is never in DESTRUCTIVE_TOOLS.

   Sources, per the row: Linux reads /proc (two samples 250 ms
   apart for the per-process CPU percent); macOS and Windows
   run one bounded built-in command each (ps / powershell,
   shell:false, killed after the timeout). The GPU line comes
   from nvidia-smi when it is present. No session file is read
   and no session command runs: the spawns are the tool's own
   bounded lookups, not the run_shell gate.

   Pure parsers and the formatter are exported so
   scripts/test-agent-everywhere.mjs tests them without the
   I/O; collectSystemInfo does the real reading.
   ============================================================ */
import { spawn, type ChildProcess } from 'node:child_process'
import { promises as fsp, statfsSync } from 'node:fs'
import { cpus, freemem, homedir, loadavg, totalmem, uptime } from 'node:os'
import { win32 as winPath } from 'node:path'
import { truncate } from '../../../../../shared/truncate'
import { type ContainmentContext } from '../../../safety/index'
import { type ToolResult, fail } from './common'

/** The observation cap of the tool (the loop's generic cap is 6000). */
export const SYSTEM_INFO_MAX_CHARS = 4000
/** The two /proc samples for the per-process CPU percent. */
export const PROCESS_SAMPLE_MS = 250
/** How many processes each top list shows. */
export const TOP_N = 8
/** The /proc USER_HZ every Linux kernel ticks CPU time in. */
const USER_HZ = 100
/** Never scan more pids than this per sample (bounded read). */
const MAX_PIDS = 1000
/** The bounded-command caps: the row wants timeouts, not hangs. */
const GPU_TIMEOUT_MS = 5000
const PS_TIMEOUT_MS = 5000
const POWERSHELL_TIMEOUT_MS = 10_000
const SYSCTL_TIMEOUT_MS = 5000
const COMMAND_MAX_BYTES = 65_536

export interface SystemFacts {
  cpuModel: string
  coreCount: number
  /** os.loadavg(); null when the platform has none (Windows) */
  load: number[] | null
  memTotalBytes: number
  memFreeBytes: number
  /** the ready Swap line ('Swap: 2.0 GiB total, ...' / 'Swap: none configured' / 'Swap: unavailable') */
  swapText: string
  /** the ready Disk lines ('Disk /: ...') */
  diskLines: string[]
  uptimeSec: number
  /** ready numbered lines, e.g. '1. chrome (12.3% CPU)' */
  topCpuLines: string[]
  topMemLines: string[]
  /** null when nvidia-smi is absent or fails */
  gpuText: string | null
}

/** Bytes as 'x.x GiB' (or MiB below 1 GiB); 'unknown' on garbage. */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return 'unknown'
  const gib = bytes / 1024 ** 3
  if (gib >= 1) return `${gib.toFixed(1)} GiB`
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
}

/** Seconds as '3d 4h 12m' (hours shown once days are). */
export function formatUptime(totalSec: number): string {
  if (!Number.isFinite(totalSec) || totalSec < 0) return 'unknown'
  const s = Math.floor(totalSec)
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  const parts: string[] = []
  if (d > 0) parts.push(`${d}d`)
  if (d > 0 || h > 0) parts.push(`${h}h`)
  parts.push(`${m}m`)
  return parts.join(' ')
}

/** One /proc/<pid>/stat line: pid, comm (between the parens) and the
    utime+stime ticks. The comm may hold spaces and parens, so the split
    anchors on the LAST ')'. Fields after it start at state (field 3):
    utime is field 14 (index 11), stime field 15 (index 12). */
export function parseProcStat(text: string): { pid: number; comm: string; cpuTicks: number } | null {
  const open = text.indexOf('(')
  const close = text.lastIndexOf(')')
  if (open < 0 || close <= open) return null
  const pid = Number.parseInt(text.slice(0, open).trim(), 10)
  if (!Number.isFinite(pid)) return null
  const comm = text.slice(open + 1, close)
  const rest = text.slice(close + 1).trim().split(/\s+/)
  const utime = Number.parseInt(rest[11] ?? '', 10)
  const stime = Number.parseInt(rest[12] ?? '', 10)
  if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null
  return { pid, comm, cpuTicks: utime + stime }
}

/** One /proc/<pid>/statm line: the resident pages (field 2). */
export function parseProcStatm(text: string): { residentPages: number } | null {
  const parts = text.trim().split(/\s+/)
  const resident = Number.parseInt(parts[1] ?? '', 10)
  if (!Number.isFinite(resident)) return null
  return { residentPages: resident }
}

/** /proc/meminfo SwapTotal / SwapFree (kB). */
export function parseMeminfoSwap(text: string): { totalKb: number; freeKb: number } | null {
  let totalKb = Number.NaN
  let freeKb = Number.NaN
  for (const line of text.split('\n')) {
    const m = /^Swap(Total|Free):\s+(\d+)/.exec(line.trim())
    if (!m) continue
    const kb = Number.parseInt(m[2], 10)
    if (!Number.isFinite(kb)) continue
    if (m[1] === 'Total') totalKb = kb
    else freeKb = kb
  }
  if (!Number.isFinite(totalKb) || !Number.isFinite(freeKb)) return null
  return { totalKb, freeKb }
}

/** One 'ps -A -o pid=,pcpu=,pmem=,comm=' row (macOS): the first token is
    the pid, then the two percents, then the command name (spaces kept). */
export function parsePsRows(text: string): { name: string; cpuPct: number; memPct: number }[] {
  const out: { name: string; cpuPct: number; memPct: number }[] = []
  for (const line of text.split('\n')) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 4 || !/^\d+$/.test(parts[0])) continue
    const cpuPct = Number.parseFloat(parts[1])
    const memPct = Number.parseFloat(parts[2])
    if (!Number.isFinite(cpuPct) || !Number.isFinite(memPct)) continue
    const name = parts.slice(3).join(' ')
    if (!name) continue
    out.push({ name, cpuPct, memPct })
  }
  return out
}

/** One 'Name,CpuSecs,MemMB' row (Windows, from Get-Process). */
export function parseCsvProcessRows(text: string): { name: string; cpuSecs: number; memMb: number }[] {
  const out: { name: string; cpuSecs: number; memMb: number }[] = []
  for (const line of text.split('\n')) {
    const parts = line.split(',')
    if (parts.length < 3) continue
    const name = parts[0].trim()
    if (!name) continue
    const cpuSecs = Number.parseFloat(parts[1])
    const memMb = Number.parseFloat(parts[2])
    if (!Number.isFinite(cpuSecs) || !Number.isFinite(memMb)) continue
    out.push({ name, cpuSecs, memMb })
  }
  return out
}

/** The whole tool observation from collected facts; capped. */
export function formatSystemInfo(f: SystemFacts): string {
  const lines: string[] = []
  lines.push(`CPU: ${f.cpuModel}, ${f.coreCount} cores`)
  lines.push(
    f.load !== null
      ? `Load averages (1/5/15 min): ${f.load.map((n) => n.toFixed(2)).join(' ')}`
      : 'Load averages: unavailable on this platform'
  )
  const used = Math.max(0, f.memTotalBytes - f.memFreeBytes)
  lines.push(`Memory: ${formatSize(f.memTotalBytes)} total, ${formatSize(used)} used, ${formatSize(f.memFreeBytes)} free`)
  lines.push(f.swapText)
  for (const d of f.diskLines) lines.push(d)
  lines.push(`Uptime: ${formatUptime(f.uptimeSec)}`)
  lines.push('Top processes by CPU:')
  for (const t of f.topCpuLines) lines.push(`  ${t}`)
  lines.push('Top processes by memory:')
  for (const t of f.topMemLines) lines.push(`  ${t}`)
  lines.push(f.gpuText ?? 'GPU: no NVIDIA GPU tool (nvidia-smi) found')
  return truncate(lines.join('\n'), SYSTEM_INFO_MAX_CHARS)
}

/** Runs one bounded command (shell:false, killed after the timeout, output
    capped). ok:false on a spawn error, a non-zero exit or the timeout. */
function runBounded(argv: readonly string[], timeoutMs: number): Promise<{ ok: boolean; text: string }> {
  return new Promise((resolveP) => {
    if (argv.length === 0) {
      resolveP({ ok: false, text: '' })
      return
    }
    let child: ChildProcess
    try {
      child = spawn(argv[0], argv.slice(1), {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
      })
    } catch {
      resolveP({ ok: false, text: '' })
      return
    }
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      resolveP({ ok, text: Buffer.concat(chunks).subarray(0, COMMAND_MAX_BYTES).toString('utf8') })
    }
    child.stdout?.on('data', (c: Buffer) => {
      if (total < COMMAND_MAX_BYTES) {
        chunks.push(c)
        total += c.length
      }
    })
    child.stderr?.on('data', () => undefined)
    child.on('error', () => finish(false))
    child.on('close', (code) => finish(code === 0))
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function readProcFile(p: string): Promise<string | null> {
  try {
    return await fsp.readFile(p, 'utf8')
  } catch {
    return null
  }
}

interface ProcSample {
  comm: string
  cpuTicks: number
  rssKb: number
}

/** One bounded pass over /proc: pid -> comm, cpu ticks, resident kB. */
async function sampleProcTable(): Promise<Map<number, ProcSample>> {
  const out = new Map<number, ProcSample>()
  let entries: string[]
  try {
    entries = await fsp.readdir('/proc')
  } catch {
    return out
  }
  const pids = entries.filter((d) => /^\d+$/.test(d)).slice(0, MAX_PIDS)
  for (const pid of pids) {
    const [stat, statm] = await Promise.all([readProcFile(`/proc/${pid}/stat`), readProcFile(`/proc/${pid}/statm`)])
    if (stat === null || statm === null) continue
    const s = parseProcStat(stat)
    const m = parseProcStatm(statm)
    if (s === null || m === null) continue
    out.set(s.pid, { comm: s.comm, cpuTicks: s.cpuTicks, rssKb: m.residentPages * 4 })
  }
  return out
}

function numberTop<T>(entries: T[], score: (e: T) => number, format: (e: T, index: number) => string): string[] {
  return [...entries]
    .sort((a, b) => score(b) - score(a))
    .slice(0, TOP_N)
    .map((e, i) => format(e, i))
}

/** Linux: two /proc samples 250 ms apart give the per-process CPU percent
    (ticks / USER_HZ over the sample window, percent of one core). */
async function linuxTopProcesses(): Promise<{ cpu: string[]; mem: string[] }> {
  const first = await sampleProcTable()
  await sleep(PROCESS_SAMPLE_MS)
  const second = await sampleProcTable()
  const cpu: { name: string; pct: number }[] = []
  const mem: { name: string; bytes: number }[] = []
  for (const [pid, s2] of second) {
    const s1 = first.get(pid)
    const deltaTicks = s1 !== undefined ? Math.max(0, s2.cpuTicks - s1.cpuTicks) : 0
    const pct = (deltaTicks / USER_HZ) / (PROCESS_SAMPLE_MS / 1000) * 100
    cpu.push({ name: s2.comm, pct })
    mem.push({ name: s2.comm, bytes: s2.rssKb * 1024 })
  }
  return {
    cpu: numberTop(cpu, (e) => e.pct, (e, i) => `${i + 1}. ${e.name} (${e.pct.toFixed(1)}% CPU)`),
    mem: numberTop(mem, (e) => e.bytes, (e, i) => `${i + 1}. ${e.name} (${formatSize(e.bytes)})`),
  }
}

/** macOS: one bounded ps lookup; memory percent becomes GiB of totalmem. */
async function macTopProcesses(): Promise<{ cpu: string[]; mem: string[] }> {
  const r = await runBounded(['ps', '-A', '-o', 'pid=,pcpu=,pmem=,comm='], PS_TIMEOUT_MS)
  if (!r.ok) return { cpu: ['process list unavailable'], mem: ['process list unavailable'] }
  const rows = parsePsRows(r.text)
  if (rows.length === 0) return { cpu: ['process list unavailable'], mem: ['process list unavailable'] }
  const total = totalmem()
  return {
    cpu: numberTop(rows, (e) => e.cpuPct, (e, i) => `${i + 1}. ${e.name} (${e.cpuPct.toFixed(1)}% CPU)`),
    mem: numberTop(rows, (e) => e.memPct, (e, i) => `${i + 1}. ${e.name} (${formatSize((e.memPct / 100) * total)})`),
  }
}

/** Windows: one bounded PowerShell lookup (CPU seconds, working set MB). */
async function windowsTopProcesses(): Promise<{ cpu: string[]; mem: string[] }> {
  const r = await runBounded(
    [
      'powershell.exe',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      // row 78: -f formats with the current culture (12,5 in ro-RO / de-DE),
      // which broke the comma split; the invariant culture keeps 12.5
      "Get-Process | ForEach-Object { [string]::Format([cultureinfo]::InvariantCulture, '{0},{1},{2}', $_.Name, [math]::Round($_.CPU,1), [math]::Round($_.WorkingSet64/1MB)) }",
    ],
    POWERSHELL_TIMEOUT_MS
  )
  if (!r.ok) return { cpu: ['process list unavailable'], mem: ['process list unavailable'] }
  const rows = parseCsvProcessRows(r.text)
  if (rows.length === 0) return { cpu: ['process list unavailable'], mem: ['process list unavailable'] }
  return {
    cpu: numberTop(rows, (e) => e.cpuSecs, (e, i) => `${i + 1}. ${e.name} (${e.cpuSecs.toFixed(1)}s CPU)`),
    mem: numberTop(rows, (e) => e.memMb, (e, i) => `${i + 1}. ${e.name} (${formatSize(e.memMb * 1024 * 1024)})`),
  }
}

/** The GPU line from nvidia-smi when it is present; null otherwise. */
async function gpuText(): Promise<string | null> {
  const r = await runBounded(
    ['nvidia-smi', '--query-gpu=name,memory.total,memory.used,utilization.gpu', '--format=csv,noheader'],
    GPU_TIMEOUT_MS
  )
  if (!r.ok) return null
  const out: string[] = []
  for (const line of r.text.split('\n')) {
    const parts = line.split(',').map((p) => p.trim())
    if (parts.length < 4) continue
    const [name, total, used, util] = parts
    if (!name) continue
    out.push(`${name}: ${parseMiB(total)} total, ${parseMiB(used)} used, ${util} utilization`)
  }
  return out.length > 0 ? `GPU: ${out.join('; ')}` : null
}

function parseMiB(s: string): string {
  const m = /^([\d.]+)\s*MiB$/i.exec(s.trim())
  if (m === null) return s
  const n = Number.parseFloat(m[1])
  return Number.isFinite(n) ? formatSize(n * 1024 * 1024) : s
}

/** 'Disk <label>: total, used (pct%), free' from byte counts; null on garbage. */
export function formatDiskLine(label: string, total: number, free: number): string | null {
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(free) || free < 0) return null
  const used = Math.max(0, total - free)
  const pct = Math.round((used / total) * 100)
  return `Disk ${label}: ${formatSize(total)} total, ${formatSize(used)} used (${pct}%), ${formatSize(free)} free`
}

/** 'Disk <label>: total, used (pct%), free'; null when the mount is gone. */
function diskLine(label: string): string | null {
  try {
    const st = statfsSync(label)
    return formatDiskLine(label, Number(st.blocks) * Number(st.bsize), Number(st.bavail) * Number(st.bsize))
  } catch {
    return null
  }
}

/** Row 79 (O8): the 'DeviceID,Size,FreeSpace' rows of the Windows fixed
    drives (Win32_LogicalDisk, DriveType 3 = "Local Disk"), as Disk lines,
    each drive once (DeviceID compared case-insensitively), in drive order.
    Rows without a size (an empty card reader) are skipped. */
export function parseWindowsDiskRows(text: string): string[] {
  const seen = new Set<string>()
  const rows: { id: string; line: string }[] = []
  for (const raw of text.split(/\r?\n/)) {
    const parts = raw.trim().split(',')
    if (parts.length < 3) continue
    const id = parts[0].trim().toUpperCase()
    if (!/^[A-Z]:$/.test(id) || seen.has(id)) continue
    const line = formatDiskLine(`${id}\\`, Number(parts[1]), Number(parts[2]))
    if (line === null) continue
    seen.add(id)
    rows.push({ id, line })
  }
  rows.sort((a, b) => a.id.localeCompare(b.id))
  return rows.map((r) => r.line)
}

/** Row 79 (O8): Windows lists each fixed drive once. Before, '/' and the
    home folder were both read, which on Windows are the same C: drive (two
    lines for one disk) and never showed D:. One bounded PowerShell lookup
    of Win32_LogicalDisk DriveType=3 (Microsoft: "Local Disk"; removable,
    network and CD drives are left out, so no empty drive is woken up);
    when it fails, the drive of the home folder alone. */
async function windowsDiskLines(): Promise<string[]> {
  const r = await runBounded(
    [
      'powershell.exe',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "Get-CimInstance -ClassName Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { [string]::Format([cultureinfo]::InvariantCulture, '{0},{1},{2}', $_.DeviceID, $_.Size, $_.FreeSpace) }",
    ],
    POWERSHELL_TIMEOUT_MS
  )
  const lines = r.ok ? parseWindowsDiskRows(r.text) : []
  if (lines.length > 0) return lines
  const root = winPath.parse(homedir()).root || 'C:\\'
  const one = diskLine(root)
  return one !== null ? [one] : []
}

/** macOS swap from sysctl vm.swapusage; 'Swap: unavailable' on any failure. */
async function macSwapText(): Promise<string> {
  const r = await runBounded(['sysctl', '-n', 'vm.swapusage'], SYSCTL_TIMEOUT_MS)
  if (!r.ok) return 'Swap: unavailable'
  const m = /total = ([\d.]+)M,\s*used = ([\d.]+)M,\s*free = ([\d.]+)M/.exec(r.text)
  if (m === null) return 'Swap: unavailable'
  const gib = (v: string): string => {
    const n = Number.parseFloat(v)
    return Number.isFinite(n) ? formatSize(n * 1024 * 1024) : 'unknown'
  }
  return `Swap: ${gib(m[1])} total, ${gib(m[2])} used, ${gib(m[3])} free`
}

/** Collects the real computer state and formats the observation. */
export async function collectSystemInfo(): Promise<string> {
  const platform = process.platform
  const facts: SystemFacts = {
    cpuModel: cpus()[0]?.model?.trim() || 'unknown',
    coreCount: cpus().length,
    load: platform === 'win32' ? null : loadavg(),
    memTotalBytes: totalmem(),
    memFreeBytes: freemem(),
    swapText: 'Swap: unavailable',
    diskLines: [],
    uptimeSec: uptime(),
    topCpuLines: [],
    topMemLines: [],
    gpuText: await gpuText(),
  }
  if (platform === 'linux') {
    const meminfo = await readProcFile('/proc/meminfo')
    const sw = meminfo !== null ? parseMeminfoSwap(meminfo) : null
    if (sw !== null) {
      facts.swapText =
        sw.totalKb > 0
          ? `Swap: ${formatSize(sw.totalKb * 1024)} total, ${formatSize((sw.totalKb - sw.freeKb) * 1024)} used, ${formatSize(sw.freeKb * 1024)} free`
          : 'Swap: none configured'
    }
    const top = await linuxTopProcesses()
    facts.topCpuLines = top.cpu
    facts.topMemLines = top.mem
  } else if (platform === 'darwin') {
    facts.swapText = await macSwapText()
    const top = await macTopProcesses()
    facts.topCpuLines = top.cpu
    facts.topMemLines = top.mem
  } else {
    const top = await windowsTopProcesses()
    facts.topCpuLines = top.cpu
    facts.topMemLines = top.mem
  }
  if (platform === 'win32') {
    facts.diskLines.push(...(await windowsDiskLines()))
  } else {
    const rootDisk = diskLine('/')
    if (rootDisk !== null) facts.diskLines.push(rootDisk)
    const homeDisk = diskLine(homedir())
    if (homeDisk !== null && homeDisk !== rootDisk) facts.diskLines.push(homeDisk)
  }
  // owner 2026-12-17: the clock too, so a session without a shell can tell
  // the time from a tool instead of inventing it
  return `${localTimeLine(new Date())}\n${formatSystemInfo(facts)}`
}

/** 'Local time: Thursday, 17 December 2026, 18:02:11 (Europe/Bucharest)' */
export function localTimeLine(now: Date): string {
  let tz = ''
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone } catch { /* no zone */ }
  const when = now.toLocaleString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
  return `Local time: ${when}${tz ? ` (${tz})` : ''}`
}

/** The tool entry: read-only, no approval, never touches a session file. */
export async function systemInfoTool(_ctx: ContainmentContext, _args: Record<string, unknown>): Promise<ToolResult> {
  try {
    return { ok: true, observation: await collectSystemInfo() }
  } catch (err) {
    return fail(err)
  }
}