/* shell: the renderer's copy of the user settings (main is the source of
   truth) */
import type { Settings } from '../../../shared/settings'
import { defaultsCopy } from '../../../shared/settings'
/* Setarile utilizatorului (M5): incarcate la boot, tinute la zi de
   popover-ul de setari prin initSettingsView; main-ul e sursa de adevar. */
export let settings: Settings = defaultsCopy()
export function setSettings(v: Settings): void { settings = v }
