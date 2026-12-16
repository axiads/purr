/* ============================================================
   Row 26 (§4.2, X8): the newline line buffer of one stdio pipe.
   A JSON-RPC line may arrive split over several stdout chunks
   or joined with the next message in one chunk; the framer
   re-splits both. A line longer than the cap is dropped (and
   the overflow reported), so a server that never sends a
   newline cannot grow purr's memory. Pure module.
   ============================================================ */
import { MAX_LINE_CHARS } from './types'

export class LineFramer {
  private buf = ''
  private readonly maxLineChars: number

  constructor(maxLineChars: number = MAX_LINE_CHARS) {
    this.maxLineChars = maxLineChars
  }

  /** Feeds one stdout/stderr chunk, returns the complete lines (without
      their '\n'; a trailing '\r' of a CRLF line is stripped). */
  feed(chunk: string): string[] {
    this.buf += chunk
    const lines: string[] = []
    let idx = this.buf.indexOf('\n')
    while (idx !== -1) {
      let line = this.buf.slice(0, idx)
      this.buf = this.buf.slice(idx + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      // review 26 (F7): the next newline is looked up BEFORE the over-cap
      // check, so dropping a line never leaves a stale index behind
      idx = this.buf.indexOf('\n')
      if (line.length > this.maxLineChars) {
        this.onOverflow?.() // a line over the cap is dropped, never buffered
        continue
      }
      lines.push(line)
    }
    // no newline within the cap: the partial line is dropped (logged by the
    // caller through onOverflow), the buffer stays empty
    if (this.buf.length > this.maxLineChars) {
      this.buf = ''
      this.onOverflow?.()
    }
    return lines
  }

  private onOverflow: (() => void) | null = null

  setOnOverflow(cb: (() => void) | null): void {
    this.onOverflow = cb
  }
}