/* App-wiring entry of the agent-runtime domain: IPC handlers and the Preview pane
   (electron). Only src/main/index.ts imports this file. */
export { regProcesses, regSession } from './internal/runtimeIpc'
