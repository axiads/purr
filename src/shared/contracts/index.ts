/* src/shared/contracts: the types that cross the process boundary (IPC payloads and
   results, the agent's domain events, DTOs persisted or sent between main, preload
   and renderer). Types only: no runtime code lives here. The old src/shared/<name>.ts
   paths re-export these files (compatibility shims for the renderer). */
export * from './types'
export * from './agent'
export * from './providers'
export * from './setup'
export * from './skills'
