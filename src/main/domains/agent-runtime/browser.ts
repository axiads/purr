/* Browser-safe public entry of the agent-runtime domain (no node:*, no electron):
   the context-budget helpers the renderer uses for its own meter. */
export * from './internal/context'
