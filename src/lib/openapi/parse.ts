import { CORE_SCHEMA, YAMLException, load } from 'js-yaml'

/**
 * Reads an OpenAPI document from local text, JSON or YAML, with fixed limits. Nothing here touches the network or the file
 * system: a `$ref` to a network address is refused, and a `$ref` to anything else is left unresolved for the reference
 * resolver (which enforces the approved input root).
 *
 * YAML is read with the core schema: no executable or custom tags (a `!!js/function` is an unknown tag and an error), no
 * date or binary objects and no merge keys. Duplicate keys are an error. Aliases are allowed but the document is measured
 * after expansion, so an alias bomb (a few lines that stand for millions of nodes) and a circular alias are refused.
 */
export const MAX_OPENAPI_BYTES = 2_000_000
export const MAX_NODES = 200_000
export const MAX_DEPTH = 64

export type OpenApiFormat = 'json' | 'yaml'
export type OpenApiResult =
  { ok: true; format: OpenApiFormat; version: string; document: Record<string, unknown> } | { ok: false; problem: string }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

type Measure = { ok: true } | { ok: false; problem: string }

/** Counts the nodes of the expanded document, memoizing shared subtrees, and refuses cycles, excess depth and excess size. */
function measure(root: unknown): Measure {
  const sizes = new Map<object, number>()
  const inProgress = new Set<object>()
  let problem = ''
  const walk = (node: unknown, depth: number): number => {
    if (problem) return 0
    if (typeof node !== 'object' || node === null) return 1
    if (depth > MAX_DEPTH) {
      problem = `The document is nested more than ${MAX_DEPTH} levels deep.`
      return 0
    }
    if (inProgress.has(node)) {
      problem = 'The document contains a circular alias.'
      return 0
    }
    const known = sizes.get(node)
    if (known !== undefined) return known
    inProgress.add(node)
    let total = 1
    for (const child of Array.isArray(node) ? node : Object.values(node)) {
      total += walk(child, depth + 1)
      if (total > MAX_NODES) {
        problem = `The document expands to more than ${MAX_NODES} nodes (an alias may be repeated to inflate it).`
        break
      }
    }
    inProgress.delete(node)
    sizes.set(node, total)
    return total
  }
  walk(root, 0)
  return problem ? { ok: false, problem } : { ok: true }
}

function refProblems(root: unknown): string | null {
  const seen = new Set<object>()
  const stack: unknown[] = [root]
  while (stack.length) {
    const node = stack.pop()
    if (typeof node !== 'object' || node === null || seen.has(node)) continue
    seen.add(node)
    if (!Array.isArray(node)) {
      const ref = (node as Record<string, unknown>).$ref
      if (typeof ref === 'string' && /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(ref.trim()))
        return `The reference "${ref.slice(0, 80)}" points to a network address. References are never fetched; bundle the document or use a relative path.`
    }
    for (const child of Array.isArray(node) ? node : Object.values(node)) stack.push(child)
  }
  return null
}

const SUPPORTED = /^3\.[01]\.\d+(?:-[\w.]+)?$/

function checkVersion(document: Record<string, unknown>): { version: string } | { problem: string } {
  if ('swagger' in document && !('openapi' in document))
    return { problem: `Swagger ${String(document.swagger)} (OpenAPI 2) is not supported. Convert the document to OpenAPI 3.0 or 3.1.` }
  const version = document.openapi
  if (version === undefined) return { problem: 'The document has no "openapi" version, so it is not an OpenAPI 3 document.' }
  if (typeof version !== 'string')
    return { problem: 'The "openapi" version must be text such as "3.0.3"; a number is read as 3.0 and loses its patch level. Quote it.' }
  if (!SUPPORTED.test(version))
    return { problem: `OpenAPI version ${version.slice(0, 20)} is not supported. This version reads 3.0.x and 3.1.x.` }
  return { version }
}

export type StructuredResult = { ok: true; format: OpenApiFormat; value: unknown } | { ok: false; problem: string }

/** Parses JSON or YAML text under the size, tag, alias and depth rules, without any OpenAPI specific check. */
export function parseStructuredText(text: string): StructuredResult {
  if (new TextEncoder().encode(text).length > MAX_OPENAPI_BYTES)
    return { ok: false, problem: `The document is larger than ${MAX_OPENAPI_BYTES} bytes.` }
  const trimmed = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).trim()
  if (!trimmed) return { ok: false, problem: 'The document is empty.' }
  const format: OpenApiFormat = trimmed.startsWith('{') || trimmed.startsWith('[') ? 'json' : 'yaml'
  let value: unknown
  try {
    value = format === 'json' ? JSON.parse(trimmed) : load(trimmed, { schema: CORE_SCHEMA })
  } catch (error) {
    if (error instanceof RangeError) return { ok: false, problem: 'The document is nested too deeply to read.' }
    if (error instanceof YAMLException)
      return { ok: false, problem: `The YAML is not valid: ${error.reason}${error.mark ? ` (line ${error.mark.line + 1})` : ''}.` }
    return { ok: false, problem: `The JSON is not valid: ${error instanceof Error ? error.message.slice(0, 120) : 'parse error'}.` }
  }
  const measured = measure(value)
  if (!measured.ok) return measured
  return { ok: true, format, value }
}

/** True for a reference that would leave the machine: any scheme, or a protocol relative address. */
export function isRemoteRef(ref: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(ref.trim()) && !/^[a-z]:[\\/]/i.test(ref.trim())
}

/** Parses OpenAPI text. `JSON.parse` is used for text that starts like JSON, the YAML core schema otherwise. */
export function parseOpenApiText(text: string): OpenApiResult {
  const structured = parseStructuredText(text)
  if (!structured.ok) return structured
  const { format, value } = structured
  if (!isRecord(value)) return { ok: false, problem: 'The document must be an object at the top level.' }
  const version = checkVersion(value)
  if ('problem' in version) return { ok: false, problem: version.problem }
  const network = refProblems(value)
  if (network) return { ok: false, problem: network }
  return { ok: true, format, version: version.version, document: value }
}
