/* App-wiring entry of the extensions domain: IPC handlers (electron). Only
   src/main/index.ts imports this file; other domains use index.ts or pure.ts. */
export { regMcp, regSkills } from './internal/extensionsIpc'
