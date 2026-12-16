/* workspace: the file metadata cache and the save-to-work-folder helper */
import type { FileInfo } from '../../../../../shared/contracts/types'
import { api, toast } from '../../../shell'
import { cur } from './state'
/* ---------------- real file metadata (cache) ---------------- */

export const metaCache = new Map<string, FileInfo>()

export async function ensureMeta(path: string): Promise<FileInfo> {
  const hit = metaCache.get(path)
  if (hit) return hit
  const meta = await api.fs.stat(path)
  metaCache.set(path, meta)
  return meta
}

export async function saveTextFile(fileName: string, content: string): Promise<void> {
  const s = cur()
  if (s.workFolder) {
    const target = `${s.workFolder.replace(/[/\\]$/, '')}/${fileName}`
    try {
      await api.fs.writeFile(target, content)
      toast(`Saved to ${target}`)
      return
    } catch (err) {
      toast(`Could not write to the folder: ${err instanceof Error ? err.message : String(err)}`, '!')
      return
    }
  }
  const chosen = await api.fs.saveDialog(fileName, null)
  if (!chosen) { toast('Save cancelled'); return }
  try {
    await api.fs.writeFile(chosen, content)
    toast(`Saved: ${chosen}`)
  } catch (err) {
    toast(`Write error: ${err instanceof Error ? err.message : String(err)}`, '!')
  }
}
