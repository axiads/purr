/* Public API of the extensions domain. Other domains and the app wiring import only from here (or from a
   root-level public entry of this domain), never from ./internal/. It lists what they actually use. */
export { auditMcpRejected, executeMcpCall, getRunTools, hasLiveServers, shutdownAll } from './internal/mcp/manager'
export * from './pure'
