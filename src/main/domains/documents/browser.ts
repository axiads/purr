/* Browser-safe public entry of the documents domain (no node:*, no electron):
   the renderer bundle may import only this file. */
export * from './internal/parsers/chunker'
