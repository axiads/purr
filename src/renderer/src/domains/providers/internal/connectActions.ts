/* providers: the two 'get a model' actions, one wording everywhere.
   Row 57 part 3 (owner decision 2026-12-16): the model picker's empty state
   (also the menu of the offline footer pill, which opens the picker), the
   chat's offline empty state and the failed send's message all offer the
   same two actions with the same labels, in the same order: 'Connect a
   cloud API' (Settings > Connections with the add wizard open) and 'Set up
   a local model' (the setup wizard, which also starts an engine it finds
   installed). Frozen classes only: .picker-actions, .act. */
import { settingsViewHandle, setupViewRef } from './state'

export const CONNECT_CLOUD_LABEL = 'Connect a cloud API'
export const SETUP_LOCAL_LABEL = 'Set up a local model'

/** The two buttons inside a .picker-actions row. `rolePrefix` keeps each
    place's data-role names ('<prefix>-connect-api' / '<prefix>-setup-local');
    `before` runs first (the picker closes its popover); `primary` marks the
    button that keeps the .primary look in that place. */
export function connectActionsRow(opts: {
  roles: { cloud: string; local: string }
  before?: () => void
  primary?: 'cloud' | 'local'
}): HTMLElement {
  const actions = document.createElement('div')
  actions.className = 'picker-actions'
  const cloud = document.createElement('button')
  cloud.className = 'act' + (opts.primary === 'cloud' ? ' primary' : '')
  cloud.setAttribute('data-role', opts.roles.cloud)
  cloud.textContent = CONNECT_CLOUD_LABEL
  cloud.title = 'Add a connection to an AI service with its API key, or to a server on your network'
  cloud.addEventListener('click', () => {
    opts.before?.()
    settingsViewHandle?.openConnectionsAdd()
  })
  const local = document.createElement('button')
  local.className = 'act' + (opts.primary === 'local' ? ' primary' : '')
  local.setAttribute('data-role', opts.roles.local)
  local.textContent = SETUP_LOCAL_LABEL
  local.title = 'Start an engine purr finds on this computer, or install one with a model'
  local.addEventListener('click', () => {
    opts.before?.()
    setupViewRef?.openWizard()
  })
  actions.append(cloud, local)
  return actions
}
