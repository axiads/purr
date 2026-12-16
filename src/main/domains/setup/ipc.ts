/* App-wiring entry of the setup domain: IPC handlers (electron). Only
   src/main/index.ts imports this file; other domains use index.ts. */
export { regSetup } from './internal/ipc'
