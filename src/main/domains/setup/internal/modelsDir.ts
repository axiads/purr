/* Row 60 (row 59 REPORT-B decision 8, owner follow-up of 2026-12-16): the
   setup manager's models folder is gated on the write side.

   settings.modelsDir comes through settings:set, which the renderer writes;
   a compromised renderer could point it anywhere and make purr download,
   write sidecars into, list or delete files in that folder. From row 60 a
   custom models folder is used only once main approved it through the
   folder picker (the row 59 approval record, memory/internal/approvals.ts;
   the Setup page's Choose folder goes through fs:pick-folder, which
   approves it). Otherwise every use (download, sidecar, delete, listing,
   the hardware probe's mkdir/statfs, an engine reading its model) goes to
   the default <userData>/models and the Setup page says why.

   Pure: no electron, no fs. */

export interface ModelsDirState {
  /** the folder purr actually uses */
  dir: string
  /** the custom folder that was refused (not approved), or null */
  unapproved: string | null
}

/** The models folder to use: the custom one only when approved. */
export function resolveModelsDir(
  custom: unknown,
  approved: (folder: string) => boolean,
  defaultDir: string,
): ModelsDirState {
  if (typeof custom !== 'string' || custom === '') return { dir: defaultDir, unapproved: null }
  if (approved(custom)) return { dir: custom, unapproved: null }
  return { dir: defaultDir, unapproved: custom }
}

/** The clear notice for a custom models folder main never approved. */
export function unapprovedModelsDirMessage(custom: string, dir: string): string {
  return `The models folder ${custom.slice(0, 160)} was not chosen in purr's folder picker, so purr does not write to it; using ${dir.slice(0, 160)} instead. Use Choose folder to pick it.`
}
