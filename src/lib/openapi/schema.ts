/**
 * A bounded evaluator for the commonly used subset of JSON Schema as OpenAPI 3.0 and 3.1 use it. It exists to find examples
 * and bodies that are certainly invalid, so it prefers silence to a false positive: a keyword it does not evaluate is
 * disclosed in `unsupported` and never counted as a pass or a failure, and the work is capped so a hostile schema cannot
 * run away.
 *
 * Evaluated: type (including `nullable` and 3.1 type arrays), enum, const, required, properties, additionalProperties,
 * items, minItems, maxItems, uniqueItems, minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf, minLength,
 * maxLength, pattern (when it is a plain regular expression), allOf, anyOf and oneOf, and `format` for a few exact formats.
 */
export const SCHEMA_BUDGET = { nodes: 5_000, depth: 32, errors: 20 } as const

export interface SchemaError {
  /** JSON pointer inside the value (`/items/0/name`), `` for the value itself. */
  path: string
  message: string
}

export interface SchemaResult {
  errors: SchemaError[]
  /** Keywords present in the schema that were not evaluated. */
  unsupported: string[]
  /** True when the node or depth budget was reached; the result is then incomplete, never a pass. */
  truncated: boolean
}

const EVALUATED = new Set([
  'type',
  'nullable',
  'enum',
  'const',
  'required',
  'properties',
  'additionalProperties',
  'items',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'pattern',
  'allOf',
  'anyOf',
  'oneOf',
  'format',
])
// Annotations and keywords that cannot make a value invalid.
const ANNOTATIONS = new Set([
  'title',
  'description',
  'example',
  'examples',
  'default',
  'deprecated',
  'readOnly',
  'writeOnly',
  'xml',
  'externalDocs',
  '$schema',
  '$id',
  '$comment',
  'contentMediaType',
  'contentEncoding',
])
const FORMATS: Record<string, RegExp> = {
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  'date-time': /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/,
  date: /^\d{4}-\d{2}-\d{2}$/,
  email: /^[^\s@]+@[^\s@]+$/,
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
/** `{{variable}}` stands for a value supplied at run time, so it is accepted wherever it appears as a whole value. */
const isPlaceholder = (value: unknown) => typeof value === 'string' && /^\s*\{\{[^}]+\}\}\s*$/.test(value)

function typeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return typeof value
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

export function validateAgainstSchema(schema: unknown, value: unknown): SchemaResult {
  const errors: SchemaError[] = []
  const unsupported = new Set<string>()
  let nodes = 0
  let truncated = false

  const check = (node: unknown, data: unknown, path: string, depth: number): boolean => {
    if (!isRecord(node)) return true
    if (++nodes > SCHEMA_BUDGET.nodes || depth > SCHEMA_BUDGET.depth) {
      truncated = true
      return true
    }
    for (const key of Object.keys(node)) {
      if (key.startsWith('x-') || EVALUATED.has(key) || ANNOTATIONS.has(key)) continue
      unsupported.add(key)
    }
    if (isPlaceholder(data)) return true
    const before = errors.length
    const fail = (message: string) => {
      if (errors.length < SCHEMA_BUDGET.errors) errors.push({ path, message })
    }

    const declared = node.type
    const types = Array.isArray(declared)
      ? declared.filter((t): t is string => typeof t === 'string')
      : typeof declared === 'string'
        ? [declared]
        : []
    const nullable = node.nullable === true || types.includes('null')
    const actual = typeOf(data)
    if (data === null && nullable) return true
    if (types.length && !types.some((t) => t === actual || (t === 'number' && actual === 'integer'))) {
      fail(
        `expected ${types.join(' or ')}${node.nullable === true ? ' or null' : ''}, found ${actual === 'integer' && !types.includes('integer') ? 'number' : actual}`
      )
      return false
    }
    if (data === null && !types.length && node.nullable === false) fail('null is not allowed')
    if (Array.isArray(node.enum) && !node.enum.some((item) => deepEqual(item, data)))
      fail(`not one of the allowed values (${node.enum.length} listed)`)
    if ('const' in node && !deepEqual(node.const, data)) fail('does not equal the required constant value')
    if (typeof data === 'string') {
      if (typeof node.minLength === 'number' && data.length < node.minLength) fail(`shorter than ${node.minLength} characters`)
      if (typeof node.maxLength === 'number' && data.length > node.maxLength) fail(`longer than ${node.maxLength} characters`)
      if (typeof node.pattern === 'string' && node.pattern.length <= 200 && !/(\+|\*|\})\)?(\+|\*|\{)/.test(node.pattern)) {
        try {
          if (!new RegExp(node.pattern, 'u').test(data)) fail('does not match the required pattern')
        } catch {
          unsupported.add('pattern')
        }
      } else if (typeof node.pattern === 'string') unsupported.add('pattern')
      if (typeof node.format === 'string') {
        const format = FORMATS[node.format]
        if (format && !format.test(data)) fail(`not a valid ${node.format}`)
        else if (!format) unsupported.add(`format:${node.format}`)
      }
    }
    if (typeof data === 'number') {
      if (typeof node.minimum === 'number' && (node.exclusiveMinimum === true ? data <= node.minimum : data < node.minimum))
        fail(`below the minimum of ${node.minimum}`)
      if (typeof node.maximum === 'number' && (node.exclusiveMaximum === true ? data >= node.maximum : data > node.maximum))
        fail(`above the maximum of ${node.maximum}`)
      if (typeof node.exclusiveMinimum === 'number' && data <= node.exclusiveMinimum) fail(`not above ${node.exclusiveMinimum}`)
      if (typeof node.exclusiveMaximum === 'number' && data >= node.exclusiveMaximum) fail(`not below ${node.exclusiveMaximum}`)
      if (
        typeof node.multipleOf === 'number' &&
        node.multipleOf > 0 &&
        Math.abs(data / node.multipleOf - Math.round(data / node.multipleOf)) > 1e-9
      )
        fail(`not a multiple of ${node.multipleOf}`)
    }
    if (Array.isArray(data)) {
      if (typeof node.minItems === 'number' && data.length < node.minItems) fail(`fewer than ${node.minItems} items`)
      if (typeof node.maxItems === 'number' && data.length > node.maxItems) fail(`more than ${node.maxItems} items`)
      if (node.uniqueItems === true && new Set(data.map((item) => JSON.stringify(item))).size !== data.length) fail('items are not unique')
      if (isRecord(node.items)) data.forEach((item, index) => check(node.items, item, `${path}/${index}`, depth + 1))
    }
    if (isRecord(data)) {
      if (Array.isArray(node.required))
        for (const name of node.required)
          if (typeof name === 'string' && !(name in data))
            if (errors.length < SCHEMA_BUDGET.errors) errors.push({ path: `${path}/${name}`, message: 'required property is missing' })
      const properties = isRecord(node.properties) ? node.properties : {}
      for (const [name, child] of Object.entries(data)) {
        if (name in properties) check(properties[name], child, `${path}/${name}`, depth + 1)
        else if (node.additionalProperties === false && errors.length < SCHEMA_BUDGET.errors)
          errors.push({ path: `${path}/${name}`, message: 'property is not allowed' })
        else if (isRecord(node.additionalProperties)) check(node.additionalProperties, child, `${path}/${name}`, depth + 1)
      }
    }
    if (Array.isArray(node.allOf)) for (const part of node.allOf) check(part, data, path, depth + 1)
    for (const keyword of ['anyOf', 'oneOf'] as const) {
      const parts = node[keyword]
      if (!Array.isArray(parts) || !parts.length) continue
      const saved = errors.length
      const passing = parts.filter((part) => {
        const start = errors.length
        const ok = check(part, data, path, depth + 1) && errors.length === start
        errors.length = start
        return ok
      })
      errors.length = saved
      if (passing.length === 0 && !truncated) fail(`matches none of the ${parts.length} ${keyword} schemas`)
      if (keyword === 'oneOf' && passing.length > 1) fail(`matches ${passing.length} oneOf schemas instead of one`)
    }
    return errors.length === before
  }

  check(schema, value, '', 0)
  return { errors, unsupported: [...unsupported].sort(), truncated }
}
