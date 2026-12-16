/* App-wiring entry of the documents domain: IPC handlers and the artifact protocol
   (electron). Only src/main/index.ts imports this file; other domains use index.ts. */
export { lockRendererNetwork, lockWebRtc, regArtifacts, registerArtifactScheme, setupArtifactProtocol } from './internal/artifacts'
export { regExplorer } from './internal/explorerIpc'
export { regPdfTest, setupPdfProtocol } from './internal/pdfProtocol'
export { regScm } from './internal/scmIpc'
export { regProjects } from './internal/projectsIpc'
