/**
 * Review 1 of row 51 (R2): the media type of an attached image, read from its
 * first bytes. The ChatRequest carries images as bare base64 (no data: URL
 * prefix), and the attachments may be PNG, JPEG, GIF or WebP files; the
 * Anthropic API checks the declared media_type against the bytes, so a fixed
 * 'image/png' rejected every JPEG. Unknown bytes keep 'image/png' (the
 * pre-row-51 default of openaiProvider).
 */
export function imageMediaType(b64: string): string {
  const head = typeof b64 === 'string' ? b64.slice(0, 24) : ''
  let bytes: Buffer
  try {
    bytes = Buffer.from(head, 'base64')
  } catch {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif'
  if (
    bytes.length >= 12 &&
    bytes.toString('latin1', 0, 4) === 'RIFF' &&
    bytes.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return 'image/webp'
  }
  return 'image/png'
}
