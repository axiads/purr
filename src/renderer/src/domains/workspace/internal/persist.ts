/* workspace: the persisted snapshot the shell's writer saves */
import type { PersistedState } from '../../../../../shared/contracts/types'
import { engine } from '../../providers'
import { activeProjectId, state } from './state'
/* ---------------- persistence (userData JSON) ----------------
   The snapshot the shell's debounced writer saves (registered at boot
   through setPersistBody). */

export function persistBody(): PersistedState {
  return {
    version: 2,
    theme: document.documentElement.dataset.theme === 'light' ? 'light' : 'dark',
    selectedModel: engine.selected,
    selectedProvider: engine.selectedProvider,
    currentId: state.currentId,
    sessions: state.sessions,
    // row 42 part 8: the active project, persisted like the rest of the state
    activeProjectId,
  }
}
