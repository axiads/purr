/* ============================================================
    Row 40 (doc follow-ups): the parse cache of main. Pure
    module: no electron, no fs of its own, importable from
    scripts/test-code-tools.mjs. Keyed by absolute path + size +
    mtime; app session lifetime (a module singleton in
    files.ts); LRU eviction under a 64 MB total text cap. A
    file whose size or mtime changed is NEVER served from the
    cache (the key check in get()).
    ============================================================ */
import type { ParsedDocument } from '../../../../../shared/contracts/types'

/** Decis de Claude (row 40): the total text cap of the cache. */
export const PARSE_CACHE_MAX_BYTES = 64 * 1024 * 1024

export interface ParseCacheStats {
  entries: number
  bytes: number
  hits: number
  misses: number
}

interface CacheEntry {
  size: number
  mtimeMs: number
  doc: ParsedDocument
  /** doc.text length in chars, the accounting unit of the cap */
  bytes: number
}

export class ParseCache {
  private readonly map = new Map<string, CacheEntry>()
  private totalBytes = 0
  private hitCount = 0
  private missCount = 0
  /** the cap, a constructor parameter so the unit tests can exercise the
      LRU eviction with a small cap instead of 64 MB of real text */
  private readonly maxBytes: number

  constructor(maxBytes: number = PARSE_CACHE_MAX_BYTES) {
    this.maxBytes = maxBytes
  }

  /** The cached document for (path, size, mtimeMs), or null: absent, or the
      size/mtime changed since it was stored (the stale entry is dropped).
      A hit moves the entry to the most-recently-used end (LRU). */
  get(path: string, size: number, mtimeMs: number): ParsedDocument | null {
    const entry = this.map.get(path)
    if (!entry) {
      this.missCount++
      return null
    }
    if (entry.size !== size || entry.mtimeMs !== mtimeMs) {
      // row 40: never serve a file whose size or mtime changed
      this.map.delete(path)
      this.totalBytes -= entry.bytes
      this.missCount++
      return null
    }
    this.hitCount++
    // LRU touch: re-insert at the most-recently-used end
    this.map.delete(path)
    this.map.set(path, entry)
    return entry.doc
  }

  /** Stores the parsed document; a text bigger than the whole cap is never
      cached, and the oldest entries are evicted (LRU) until the total fits. */
  set(path: string, size: number, mtimeMs: number, doc: ParsedDocument): void {
    const bytes = typeof doc.text === 'string' ? doc.text.length : 0
    const existing = this.map.get(path)
    if (existing) {
      this.map.delete(path)
      this.totalBytes -= existing.bytes
    }
    if (bytes > this.maxBytes) return // never cached: bigger than the whole cap
    this.map.set(path, { size, mtimeMs, doc, bytes })
    this.totalBytes += bytes
    // LRU eviction: the Map keeps insertion order, the first key is oldest
    while (this.totalBytes > this.maxBytes && this.map.size > 1) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      const old = this.map.get(oldest)
      this.map.delete(oldest)
      if (old) this.totalBytes -= old.bytes
    }
  }

  stats(): ParseCacheStats {
    return {
      entries: this.map.size,
      bytes: this.totalBytes,
      hits: this.hitCount,
      misses: this.missCount,
    }
  }

  /** Drops every entry (session end, tests). */
  clear(): void {
    this.map.clear()
    this.totalBytes = 0
  }
}