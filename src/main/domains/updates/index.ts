/* Public API of the updates domain (row 67): the update check, download,
   verification and self-install. The app wiring imports only from here or
   from ipc.ts, never from ./internal/. */
export { applyUpdateSetting, stopUpdates } from './internal/wire'
