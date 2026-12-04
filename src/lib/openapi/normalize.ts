/**
 * The operations of an OpenAPI document in one normalized shape, so a JSON and a YAML document that describe the same API give
 * the same list. References are not resolved here: a `$ref` is kept as `{ $ref }` and counted, and the reference resolver
 * (next release) replaces them under an approved input root.
 */
export const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const
export type HttpMethod = (typeof HTTP_METHODS)[number]

export interface NormalizedParameter {
  name: string
  in: string
  required: boolean
}

export interface NormalizedOperation {
  /** Upper case method. */
  method: string
  path: string
  operationId?: string
  summary?: string
  parameters: NormalizedParameter[]
  /** Names of the security schemes the operation requires, sorted. `[]` means explicitly none, `null` means not declared. */
  security: string[] | null
  /** Parameters or security that are references and were not resolved. */
  unresolvedRefs: number
}

export interface NormalizedApi {
  version: string
  title?: string
  servers: string[]
  securitySchemes: Array<{ name: string; type: string }>
  operations: NormalizedOperation[]
  /** Counts the reader could not resolve or read, so the result is never presented as complete when it is not. */
  diagnostics: string[]
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function parameters(list: unknown, counter: { refs: number }): NormalizedParameter[] {
  if (!Array.isArray(list)) return []
  const out: NormalizedParameter[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    if (typeof item.$ref === 'string') {
      counter.refs += 1
      continue
    }
    if (typeof item.name === 'string' && typeof item.in === 'string')
      out.push({ name: item.name, in: item.in, required: item.in === 'path' ? true : item.required === true })
  }
  return out
}

function securityNames(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const names = new Set<string>()
  for (const requirement of value) if (isRecord(requirement)) for (const name of Object.keys(requirement)) names.add(name)
  return [...names].sort()
}

export function normalizeOpenApi(version: string, document: Record<string, unknown>): NormalizedApi {
  const diagnostics: string[] = []
  const info = isRecord(document.info) ? document.info : {}
  const servers = Array.isArray(document.servers)
    ? document.servers.flatMap((server) => (isRecord(server) && typeof server.url === 'string' ? [server.url] : []))
    : []
  const components = isRecord(document.components) ? document.components : {}
  const schemes = isRecord(components.securitySchemes) ? components.securitySchemes : {}
  const securitySchemes = Object.keys(schemes)
    .sort()
    .map((name) => ({
      name,
      type: isRecord(schemes[name]) && typeof schemes[name].type === 'string' ? (schemes[name].type as string) : 'unknown',
    }))
  const topSecurity = securityNames(document.security)
  const paths = isRecord(document.paths) ? document.paths : {}
  const operations: NormalizedOperation[] = []
  for (const path of Object.keys(paths).sort()) {
    const item = paths[path]
    if (!isRecord(item)) continue
    if (typeof item.$ref === 'string') {
      diagnostics.push(`The path item ${path} is a reference and was not resolved.`)
      continue
    }
    const shared = { refs: 0 }
    const inherited = parameters(item.parameters, shared)
    for (const method of HTTP_METHODS) {
      const operation = item[method]
      if (!isRecord(operation)) continue
      const counter = { refs: shared.refs }
      const own = parameters(operation.parameters, counter)
      // An operation parameter replaces a path level parameter with the same name and location.
      const merged = [...inherited.filter((p) => !own.some((o) => o.name === p.name && o.in === p.in)), ...own].sort(
        (a, b) => a.in.localeCompare(b.in) || a.name.localeCompare(b.name)
      )
      const own_security = securityNames(operation.security)
      operations.push({
        method: method.toUpperCase(),
        path,
        ...(typeof operation.operationId === 'string' ? { operationId: operation.operationId } : {}),
        ...(typeof operation.summary === 'string' ? { summary: operation.summary } : {}),
        parameters: merged,
        security: own_security ?? topSecurity,
        unresolvedRefs: counter.refs,
      })
    }
  }
  const unresolved = operations.reduce((total, operation) => total + operation.unresolvedRefs, 0)
  if (unresolved) diagnostics.push(`${unresolved} parameter reference(s) were not resolved.`)
  if (operations.length === 0) diagnostics.push('The document declares no operations.')
  return { version, ...(typeof info.title === 'string' ? { title: info.title } : {}), servers, securitySchemes, operations, diagnostics }
}
