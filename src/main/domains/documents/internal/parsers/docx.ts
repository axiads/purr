/**
 * DOCX: text din word/document.xml. Rulurile <w:t> se extrag in ordinea
 * din document, iar sfarsitul de paragraf (</w:p>) devine rand nou.
 * ZIP-ul e citit cu docs/zip.ts (node:zlib, zero dependinte externe).
 */
import { OFFICE_ZIP_CAPS, readZip } from './zip'
import { decodeXml } from './xmlText'

export function parseDocx(buf: Buffer): { text: string } {
  // audit 55 zone 3 (F2): the decompression caps of office documents
  const zip = readZip(buf, OFFICE_ZIP_CAPS)
  const doc = zip.get('word/document.xml')
  if (!doc) throw new Error('DOCX: word/document.xml is missing (not a Word document?)')
  const xml = doc.toString('utf8')

  const paragraphs: string[] = []
  for (const part of xml.split(/<\/w:p>/)) {
    let text = ''
    // doar ruluri <w:t> (textul propriu-zis); tag-urile goalis <w:t/> adauga nimic
    const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g
    let m: RegExpExecArray | null
    while ((m = re.exec(part)) !== null) text += decodeXml(m[1])
    paragraphs.push(text)
  }
  // paragrafele goale de la final (obisnuite in Word) sunt eliminate
  while (paragraphs.length > 0 && paragraphs[paragraphs.length - 1].trim() === '') paragraphs.pop()
  return { text: paragraphs.join('\n') }
}
