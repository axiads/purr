/**
 * Imagini png/jpg: citire cu plafon de dimensiune si conversie la base64
 * pentru cererile catre VLM (Ollama messages[].images; OpenAI image_url).
 * Gat-ul pe ModelMeta.vision se aplica in renderer (stie modelul selectat);
 * aici sta doar mechanica: mime, plafon, base64.
 */
import { promises as fs } from 'node:fs'

export const MAX_IMAGE_BYTES = 15 * 1024 * 1024

export function imageMime(ext: string): 'image/png' | 'image/jpeg' | null {
  if (ext === 'png') return 'image/png'
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  return null
}

export async function readImageFile(path: string): Promise<{ dataUrl: string; base64: string }> {
  const st = await fs.stat(path)
  if (!st.isFile()) throw new Error(`Not a file: ${path}`)
  if (st.size > MAX_IMAGE_BYTES) throw new Error(`Image too large (max ${MAX_IMAGE_BYTES / (1024 * 1024)} MB)`)
  const buf = await fs.readFile(path)
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  const mime = imageMime(ext)
  if (!mime) throw new Error(`Unsupported image type: .${ext}`)
  const base64 = buf.toString('base64')
  return { dataUrl: `data:${mime};base64,${base64}`, base64 }
}
