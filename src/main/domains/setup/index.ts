/* Public API of the setup domain. Other domains and the app wiring import only from here (or from a
   root-level public entry of this domain), never from ./internal/. It lists what they actually use. */
export { getSetupManager } from './internal/manager'
