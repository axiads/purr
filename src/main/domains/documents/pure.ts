/* Electron-free public entry of the documents domain: safe to load from plain Node
   (unit tests, other pure modules). index.ts also loads the IPC/dialog side
   (electron); import from here when only these pieces are needed. */
export * from './browser'
export { readZipEntries } from './internal/parsers/zip'
