/* App-wiring entry of the memory domain: IPC handlers (electron). Only
   src/main/index.ts imports this file; other domains use index.ts. */
export { regSettings, regStore } from './internal/storeIpc'
