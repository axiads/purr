/* Row 57 part 5a: the read gate's question with the app's real roots: the
   persisted work folders and attached files (writeRoots.ts) and purr's own
   userData areas (skills, the models folder, engines). The IPC handlers of
   every read channel call readAllowed / assertReadAllowed before touching
   the path. */
import { app } from 'electron'
import { join } from 'node:path'
import { getSettings, protectedFolders } from '../../memory/index'
import { isFolderApproved } from './approvalActions'
import { readGate, readRefusal } from './readGate'
import { persistedReadRoots } from './writeRoots'

function dataRoots(): string[] {
  try {
    const ud = app.getPath('userData')
    // row 59 part 2: settings.modelsDir comes through settings:set (the
    // renderer); a custom models folder is a read root only once main
    // approved it (the Setup page's Choose folder goes through the picker)
    const custom = getSettings().modelsDir
    const models = typeof custom === 'string' && custom !== '' && isFolderApproved(custom) ? custom : join(ud, 'models')
    return [join(ud, 'skills'), models, join(ud, 'engines')]
  } catch {
    return []
  }
}

export async function readAllowed(p: unknown): Promise<boolean> {
  const persisted = await persistedReadRoots()
  return readGate.allows(p, { workRoots: persisted.workRoots, files: persisted.files, dataRoots: dataRoots(), protectedPaths: protectedFolders() })
}

export async function assertReadAllowed(p: unknown): Promise<void> {
  if (!(await readAllowed(p))) throw readRefusal(p)
}
