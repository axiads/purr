/* ============================================================
   Row 52: the native tool calls of an OpenAI-compatible stream.
   purr sends no `tools` field and asks for its own JSON call in
   the content, but some servers (Basalt, vLLM or llama.cpp with
   a tool parser) lift a model's native call out of the content
   and stream it in choices[].delta.tool_calls instead:
     {index, id?, type?, function: {name?, arguments?}}
   with `arguments` (and on some servers `name`) split over many
   chunks. This accumulator joins the fragments per index, in
   index order. Pure (a type import only), so the tests run the
   very code the adapters use.
   ============================================================ */
import type { NativeToolCall } from '../../../../shared/contracts/providers'

interface Slot {
  id?: string
  name: string
  arguments: string
}

export class ToolCallAccumulator {
  private readonly slots = new Map<number, Slot>()

  /** Folds one delta.tool_calls array (anything else is ignored). A fragment
      without an index belongs to the call at index 0 (servers that stream a
      single call omit it). */
  push(raw: unknown): void {
    if (!Array.isArray(raw)) return
    for (const frag of raw) {
      if (!frag || typeof frag !== 'object') continue
      const f = frag as { index?: unknown; id?: unknown; function?: { name?: unknown; arguments?: unknown } }
      const index = typeof f.index === 'number' && Number.isInteger(f.index) && f.index >= 0 ? f.index : 0
      let slot = this.slots.get(index)
      if (!slot) {
        slot = { name: '', arguments: '' }
        this.slots.set(index, slot)
      }
      if (typeof f.id === 'string' && f.id.length > 0 && slot.id === undefined) slot.id = f.id
      const fn = f.function
      if (fn && typeof fn === 'object') {
        if (typeof fn.name === 'string') slot.name += fn.name
        if (typeof fn.arguments === 'string') slot.arguments += fn.arguments
        // a server that sends the arguments as an object already parsed
        else if (fn.arguments && typeof fn.arguments === 'object') slot.arguments += JSON.stringify(fn.arguments)
      }
    }
  }

  /** The calls with a name, in index order; empty when none came. */
  calls(): NativeToolCall[] {
    return [...this.slots.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, s]) => s)
      .filter((s) => s.name.trim().length > 0)
      .map((s) => ({ ...(s.id !== undefined ? { id: s.id } : {}), name: s.name.trim(), arguments: s.arguments }))
  }
}
