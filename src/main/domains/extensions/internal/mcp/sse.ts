/* ============================================================
   Row 27 (§4.6): purr's own SSE reader for the Streamable HTTP
   transport - zero dependencies, built exactly from §4.6
   (verified 2026-12-15):
   - lines end in CRLF, LF or CR;
   - `data:` lines are joined with `\n`;
   - `id:`, `retry:` (digits only) and `event:` fields;
   - lines starting with `:` are ignored (keep-alives);
   - an event is dispatched on a blank line;
   - an event with empty data (the priming event) only updates
     the last id - it is never dispatched;
   - the caller parses the data and drops+logs non-JSON.
   Pure module: no electron imports. UTF-8 decoding across chunk
   boundaries is the caller's job (StringDecoder over the body
   stream); this module sees decoded text.
   ============================================================ */

export interface SseEvent {
  /** the `data:` lines joined with `\n` */
  data: string
  /** the `event:` field, when the event carried one */
  event?: string
  /** the `retry:` field in ms, when the event carried one (digits only) */
  retryMs?: number
}

export interface SseReaderOptions {
  /** accumulated `data:` chars above this fire onOverflow once (the 4 MB
      event cap is enforced by the caller in bytes; this is the guard that
      stops an unterminated stream from growing the buffer without bound) */
  maxEventChars?: number
  onOverflow?: () => void
}

export class SseReader {
  private buf = ''
  private dataLines: string[] = []
  private dataChars = 0
  private curEvent: string | undefined
  private curRetry: number | undefined
  private lastIdSeen = false
  private lastId = ''
  private lastRetry: number | null = null
  private overflowFired = false
  private readonly maxEventChars: number
  private readonly onOverflow: (() => void) | undefined

  constructor(opts: SseReaderOptions = {}) {
    this.maxEventChars = opts.maxEventChars ?? 4 * 1024 * 1024
    this.onOverflow = opts.onOverflow
  }

  /** The last `id:` value seen (anywhere, not only on dispatched events:
      the priming event updates it too, §4.6). undefined until one arrived. */
  lastEventId(): string | undefined {
    return this.lastIdSeen ? this.lastId : undefined
  }

  /** The last `retry:` value seen in ms, null until one arrived. */
  retryMs(): number | null {
    return this.lastRetry
  }

  /** Accumulated chars of the event being built (the overflow guard). */
  pendingDataChars(): number {
    return this.dataChars
  }

  /** review 27 (F3): everything held - the event being built plus the
      unterminated partial line - so one line that never ends is bounded too. */
  bufferedChars(): number {
    return this.dataChars + this.buf.length
  }

  /** Decoded text from the body stream; returns the events dispatched by
      the blank lines inside it. A trailing `\r` is held until the next
      chunk decides CRLF vs CR (finish() resolves it). */
  feed(chunk: string): SseEvent[] {
    this.buf += chunk
    const events: SseEvent[] = []
    let pos = 0
    while (pos < this.buf.length) {
      const nl = this.buf.indexOf('\n', pos)
      const cr = this.buf.indexOf('\r', pos)
      if (nl === -1 && cr === -1) {
        break // no terminator yet: the remainder is a partial line, kept in the buffer
      }
      let lineEnd: number
      let termLen: number
      if (cr !== -1 && (nl === -1 || cr < nl)) {
        lineEnd = cr
        if (cr + 1 >= this.buf.length) {
          // the `\r` is the last char we have: it may be the first half of a
          // CRLF split across chunks - wait for the next feed or finish()
          break
        }
        termLen = this.buf[cr + 1] === '\n' ? 2 : 1
      } else {
        lineEnd = nl
        termLen = 1
      }
      this.processLine(this.buf.slice(pos, lineEnd), events)
      pos = lineEnd + termLen
    }
    this.buf = this.buf.slice(pos)
    return events
  }

  /** End of the stream: a `\r` held across the end is a bare-CR terminator
      (the content before it is its line, nothing follows), a partial
      unterminated line is processed as one, and an event with data left is
      dispatched leniently (a well-formed server ends with a blank line; the
      fakes do, and leniency only ever helps a truncated one). */
  finish(): SseEvent[] {
    const events: SseEvent[] = []
    if (this.buf.length > 0) {
      const line = this.buf.endsWith('\r') ? this.buf.slice(0, -1) : this.buf
      this.processLine(line, events)
      this.buf = ''
    }
    if (this.dataLines.length > 0) this.dispatch(events)
    return events
  }

  private processLine(line: string, events: SseEvent[]): void {
    if (line === '') {
      this.dispatch(events)
      return
    }
    if (line.startsWith(':')) return // comment / keep-alive (§4.6)
    const colon = line.indexOf(':')
    let field: string
    let value: string
    if (colon === -1) {
      field = line
      value = ''
    } else {
      field = line.slice(0, colon)
      value = line.slice(colon + 1)
      // one leading space after the colon belongs to the field syntax
      if (value.startsWith(' ')) value = value.slice(1)
    }
    switch (field) {
      case 'data':
        this.dataLines.push(value)
        this.dataChars += value.length + 1
        if (!this.overflowFired && this.dataChars > this.maxEventChars) {
          this.overflowFired = true
          this.onOverflow?.()
        }
        break
      case 'id':
        // §4.6: an event with empty data (the priming event) only updates
        // the last id - the id is recorded here, not on dispatch
        this.lastIdSeen = true
        this.lastId = value
        break
      case 'retry':
        // §4.6: digits only; anything else is ignored
        if (/^\d+$/.test(value)) {
          const n = Number(value)
          this.lastRetry = n
          this.curRetry = n
        }
        break
      case 'event':
        this.curEvent = value
        break
      default:
        break // unknown fields are ignored
    }
  }

  private dispatch(events: SseEvent[]): void {
    const dataLines = this.dataLines
    this.dataLines = []
    this.dataChars = 0
    this.overflowFired = false
    const event = this.curEvent
    const retryMs = this.curRetry
    this.curEvent = undefined
    this.curRetry = undefined
    // an event with empty data (the priming event) is not dispatched (§4.6);
    // its id was already recorded in processLine
    const data = dataLines.join('\n')
    // review 27: `data:` with an empty value is empty data too (the spec's
    // priming event is an id and an empty data field)
    if (data === '') return
    const ev: SseEvent = { data }
    if (event !== undefined) ev.event = event
    if (retryMs !== undefined) ev.retryMs = retryMs
    events.push(ev)
  }
}