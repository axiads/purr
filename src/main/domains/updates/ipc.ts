/* App-wiring entry of the updates domain: builds the service and registers
   the update:* IPC channels (electron). Only src/main/index.ts imports it. */
export { initUpdates } from './internal/wire'
