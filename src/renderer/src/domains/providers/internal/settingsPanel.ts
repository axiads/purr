/* providers: the settings popover (connections, presets, Test connection,
   models; also the memory and skills sections it carries). The popover is
   the standalone settingsView.ts module; this wires it to the engine state
   and keeps its handle for the picker's empty state and the failed send. */
import type { Settings } from '../../../../../shared/settings'
import { initSettingsView } from '../../../settingsView'
import { toast } from '../../../shell'
import { engine, setSettingsViewHandle } from './state'
import { selectConnectionModel } from './engine'

export function initSettingsPanel(hooks: {
  onChange: (s: Settings) => void
  currentProject: () => { id: string; name: string } | null
  getProjectRoot: () => string | null
  projectName?: (id: string) => string | null
}): void {
  setSettingsViewHandle(initSettingsView({
    onChange: hooks.onChange,
    toast,
    // row 03: the memory section's Project chip needs the current session's
    // project (id + name); read lazily, projects load after this call.
    currentProject: hooks.currentProject,
    // row 15: the settings popover's models block lists the last probe's
    // models; read lazily at render time (the popover renders on open, long
    // after this call), no new IPC channel
    getEngine: () => ({ providers: engine.providers, models: engine.models }),
    // row 25: the skills block discovers the session's project skills from
    // the project's rootFolder (addendum 2); null without a project
    getProjectRoot: hooks.getProjectRoot,
    // row 83: the memory facts' scope pills name their project
    ...(hooks.projectName ? { projectName: hooks.projectName } : {}),
    // row 75: the wizard's model choice (and the Recommended auto-select of
    // a new cloud connection) lands on the engine selection
    selectConnectionModel,
  }))
}
