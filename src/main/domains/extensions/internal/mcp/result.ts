/* ============================================================
   Row 26 (§4.3): tools/call result -> observation. text blocks
   joined; structuredContent as compact JSON when there is no
   text; image/audio -> [image omitted: <mimeType>];
   resource_link -> uri + name; isError: true -> TOOL ERROR:
   <text>; cut at 8 KB with the marker. Pure module.
   ============================================================ */
import { truncate } from '../../../../../shared/truncate'
import { MCP_RESULT_MAX_CHARS } from './types'

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

export function mapToolResult(result: unknown): string {
  const r = isPlainObject(result) ? result : {}
  const content = Array.isArray(r['content']) ? r['content'] as unknown[] : []
  const texts: string[] = []
  const extras: string[] = []
  for (const item of content) {
    if (!isPlainObject(item)) continue
    const type = item['type']
    if (type === 'text') {
      if (typeof item['text'] === 'string') texts.push(item['text'])
      continue
    }
    // §4.3 maps image AND audio to [image omitted: <mimeType>]; built exactly
    // like that, the wording is the plan's
    if (type === 'image' || type === 'audio') {
      const mime = typeof item['mimeType'] === 'string' ? item['mimeType'] : 'unknown'
      extras.push(`[image omitted: ${mime}]`)
      continue
    }
    if (type === 'resource_link') {
      const uri = typeof item['uri'] === 'string' ? item['uri'] : ''
      const name = typeof item['name'] === 'string' ? item['name'] : ''
      extras.push(name ? `${uri} (${name})` : uri)
      continue
    }
    if (type === 'resource') {
      // embedded resource: its text reads like a text block; anything else
      // is omitted with its uri (the plan pins text/image/audio/
      // resource_link; resource is the one §0 lists that §4.3 leaves open)
      const res = isPlainObject(item['resource']) ? item['resource'] as Record<string, unknown> : {}
      if (typeof res['text'] === 'string') {
        texts.push(res['text'])
      } else {
        const uri = typeof res['uri'] === 'string' ? res['uri'] : ''
        extras.push(uri ? `[resource omitted: ${uri}]` : '[resource omitted]')
      }
      continue
    }
    // any other content type is skipped: purr never renders unknown blocks
  }
  let body = texts.join('\n')
  if (body === '' && r['structuredContent'] !== undefined && r['structuredContent'] !== null) {
    try {
      body = JSON.stringify(r['structuredContent'])
    } catch {
      body = '[structuredContent could not be serialized]'
    }
  }
  if (extras.length > 0) body = body === '' ? extras.join('\n') : `${body}\n${extras.join('\n')}`
  const out = r['isError'] === true ? `TOOL ERROR: ${body === '' ? 'the tool reported an error' : body}` : body
  // §4.3 / §6: cut at 8 KB with the marker
  return truncate(out, MCP_RESULT_MAX_CHARS)
}

/** Review 26 (F5): the observation of a tools/call that threw (a JSON-RPC
    error, a timeout): the server's message is cut at 8 KB like any result. */
export function mapCallError(toolName: string, err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  return truncate(`TOOL ERROR: ${toolName}: ${msg}`, MCP_RESULT_MAX_CHARS)
}
