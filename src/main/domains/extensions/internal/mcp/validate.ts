/* ============================================================
   Row 26 (§4.3): the small structural argument checker. Types
   of the TOP-LEVEL properties and the required keys; a mismatch
   returns an error observation WITHOUT calling the server.
   Nested objects are not walked (the prompt shows them as
   `object`, the checker checks the top level only). Pure module.
   ============================================================ */

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** True when `value` matches one of the JSON Schema type names. */
function matchesType(value: unknown, type: unknown): boolean {
  switch (type) {
    case 'string': return typeof value === 'string'
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'boolean': return typeof value === 'boolean'
    case 'object': return isPlainObject(value)
    case 'array': return Array.isArray(value)
    case 'null': return value === null
    default: return false
  }
}

function typeName(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function describeType(type: unknown): string {
  if (typeof type === 'string') return type
  if (Array.isArray(type) && type.every((t) => typeof t === 'string')) return type.join(' or ')
  return 'a valid value'
}

/**
 * Checks `args` against the tool's inputSchema. Returns null when the args
 * pass, otherwise a short English reason. Only the two checks of §4.3:
 * the types of the top-level properties and the required keys. Unknown keys
 * pass (servers vary in how strict they are); a schema without `properties`
 * checks nothing but `required`.
 */
export function validateMcpArgs(args: Record<string, unknown>, inputSchema: Record<string, unknown>): string | null {
  const schema = isPlainObject(inputSchema) ? inputSchema : {}
  const props = isPlainObject(schema['properties']) ? schema['properties'] as Record<string, unknown> : {}
  const required = Array.isArray(schema['required'])
    ? schema['required'].filter((r): r is string => typeof r === 'string')
    : []
  for (const key of required) {
    if (!(key in args) || args[key] === undefined) {
      return `missing required argument "${key}"`
    }
  }
  for (const [key, value] of Object.entries(args)) {
    const prop = props[key]
    if (!isPlainObject(prop)) continue
    const type = prop['type']
    if (type === undefined) continue
    const types = Array.isArray(type) ? type : [type]
    if (!types.some((t) => matchesType(value, t))) {
      return `argument "${key}" must be ${describeType(type)}, got ${typeName(value)}`
    }
  }
  return null
}