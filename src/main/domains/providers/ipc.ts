/* App-wiring entry of the providers domain: IPC handlers (electron). Only
   src/main/index.ts imports this file; other domains use index.ts or pure.ts. */
export { regEngine } from './internal/engineIpc'
