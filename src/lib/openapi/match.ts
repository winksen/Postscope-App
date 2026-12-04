import type { NormalizedApi, NormalizedOperation } from './normalize'

/**
 * Matches collection requests to OpenAPI operations by method and normalized path, with explicit base URL bindings. It never
 * guesses: when two operations are plausible the request is `ambiguous` and listed for a person to decide, a request whose
 * host or variable cannot be bound is `unmatched` with the reason, and an operation no request reaches is reported as uncovered.
 */
export interface MatchRequest {
  id: string
  method: string
  url: string
}

export interface MatchOptions {
  /**
   * Base URL for each collection variable used at the start of a URL: `{ baseUrl: 'https://api.example.com/v1' }`. A binding
   * is the only way a `{{variable}}` host is understood; nothing is inferred from the variable's name or its collection value.
   */
  bindings?: Record<string, string>
}

export type MatchStatus = 'exact' | 'probable' | 'ambiguous' | 'unmatched'
export type UnmatchedReason = 'no-operation' | 'method-mismatch' | 'server-mismatch' | 'unbound-variable' | 'invalid-url'

export interface RequestMatch {
  requestId: string
  method: string
  url: string
  status: MatchStatus
  /** `METHOD /path` of the matched operation (`exact` and `probable`). */
  operation?: string
  /** Every plausible operation (`ambiguous`). */
  candidates?: string[]
  reason?: UnmatchedReason
  /** Methods the path does support (`method-mismatch`). */
  allowed?: string[]
  /** The variable that has no binding (`unbound-variable`). */
  variable?: string
  /** Why a `probable` match is not exact: a dynamic segment was read as a literal one. */
  assumption?: string
  /** The path that was matched, after the base URL was removed. */
  path?: string
}

export interface MatchResult {
  matches: RequestMatch[]
  /** Operations no request matched exactly or probably. */
  uncovered: string[]
  unboundVariables: string[]
  /** One line per decision that needs a person. */
  clarifications: string[]
  counts: Record<MatchStatus, number>
}

const label = (operation: NormalizedOperation) => `${operation.method} ${operation.path}`
const VARIABLE = /\{\{[^}]*\}\}/
const isDynamic = (segment: string) => VARIABLE.test(segment) || /^:[A-Za-z_]/.test(segment)
const isTemplate = (segment: string) => /^\{[^{}]+\}$/.test(segment)

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function segments(path: string): string[] {
  return path
    .split(/[?#]/)[0]
    .split('/')
    .filter((part) => part !== '')
}

/** The part of `url` that follows the base, or a reason it cannot be determined. */
function splitBase(
  url: string,
  api: NormalizedApi,
  bindings: Record<string, string>
): { path: string } | { reason: UnmatchedReason; variable?: string } {
  let text = url.trim()
  if (!text) return { reason: 'invalid-url' }
  const lead = /^\{\{([^}]+)\}\}/.exec(text)
  if (lead) {
    const name = lead[1].trim()
    const bound = bindings[name]
    if (bound === undefined) return { reason: 'unbound-variable', variable: name }
    text = bound.replace(/\/+$/, '') + text.slice(lead[0].length)
  }
  if (text.startsWith('/')) return { path: text }
  const absolute = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/i.exec(text)
  if (!absolute) return { reason: 'invalid-url' }
  if (VARIABLE.test(absolute[2]))
    return { reason: 'unbound-variable', variable: (VARIABLE.exec(absolute[2]) as RegExpExecArray)[0].slice(2, -2).trim() }
  const origin = `${absolute[1].toLowerCase()}://${absolute[2].toLowerCase()}`
  const rest = absolute[3]
  if (api.servers.length === 0) {
    const base = lead ? (/^[a-z]+:\/\/[^/]*(\/.*)?$/i.exec(bindings[(lead[1] as string).trim()])?.[1] ?? '').replace(/\/+$/, '') : ''
    return { path: base && rest.startsWith(base) ? rest.slice(base.length) || '/' : rest || '/' }
  }
  for (const server of api.servers) {
    const parsed = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/i.exec(server)
    if (!parsed) {
      // A relative server URL (`/v1`): the host is not constrained.
      if (server.startsWith('/') && rest.startsWith(server.replace(/\/+$/, '')))
        return { path: rest.slice(server.replace(/\/+$/, '').length) || '/' }
      continue
    }
    const hostPattern = new RegExp(
      `^${`${parsed[1]}://${parsed[2]}`
        .toLowerCase()
        .replace(/[.*+?^$()|[\]\\]/g, '\\$&')
        .replace(/\{[^}]*\}/g, '[^/]+')}$`
    )
    if (!hostPattern.test(origin)) continue
    const prefix = parsed[3].replace(/\/+$/, '')
    if (!prefix) return { path: rest || '/' }
    const prefixPattern = new RegExp(`^${prefix.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\\{[^}]*\\\}|\{[^}]*\}/g, '[^/]+')}(?=/|$)`)
    const hit = prefixPattern.exec(rest)
    if (hit) return { path: rest.slice(hit[0].length) || '/' }
  }
  return { reason: 'server-mismatch' }
}

interface Candidate {
  operation: NormalizedOperation
  /** Positions where a dynamic request segment met a literal operation segment. */
  assumed: number[]
  literals: number[]
}

function fit(operationPath: string, request: string[]): { assumed: number[]; literals: number[] } | null {
  const parts = segments(operationPath)
  if (parts.length !== request.length) return null
  const assumed: number[] = []
  const literals: number[] = []
  for (let i = 0; i < parts.length; i += 1) {
    if (isTemplate(parts[i]) || /\{[^}]+\}/.test(parts[i])) {
      // A segment that mixes text and a parameter (`{id}.json`) matches by its literal text around the parameter.
      if (!isTemplate(parts[i])) {
        const pattern = new RegExp(`^${parts[i].replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\\{[^}]*\\\}|\{[^}]*\}/g, '.+')}$`)
        if (!pattern.test(decode(request[i])) && !isDynamic(request[i])) return null
      }
      continue
    }
    if (isDynamic(request[i])) assumed.push(i)
    else if (decode(request[i]) !== parts[i]) return null
    literals.push(i)
  }
  return { assumed, literals }
}

export function matchOperations(api: NormalizedApi, requests: readonly MatchRequest[], options: MatchOptions = {}): MatchResult {
  const bindings = options.bindings ?? {}
  const matches: RequestMatch[] = []
  const reached = new Set<string>()
  const unbound = new Set<string>()
  const clarifications: string[] = []
  for (const request of requests) {
    const method = request.method.toUpperCase()
    const base: Pick<RequestMatch, 'requestId' | 'method' | 'url'> = { requestId: request.id, method, url: request.url }
    const split = splitBase(request.url, api, bindings)
    if ('reason' in split) {
      if (split.variable) unbound.add(split.variable)
      matches.push({ ...base, status: 'unmatched', reason: split.reason, ...(split.variable ? { variable: split.variable } : {}) })
      continue
    }
    const requestSegments = segments(split.path)
    const fitting: Candidate[] = []
    const otherMethods = new Set<string>()
    for (const operation of api.operations) {
      const found = fit(operation.path, requestSegments)
      if (!found) continue
      if (operation.method === method) fitting.push({ operation, ...found })
      else otherMethods.add(operation.method)
    }
    const path = `/${requestSegments.join('/')}`
    if (fitting.length === 0) {
      matches.push({
        ...base,
        path,
        status: 'unmatched',
        reason: otherMethods.size ? 'method-mismatch' : 'no-operation',
        ...(otherMethods.size ? { allowed: [...otherMethods].sort() } : {}),
      })
      continue
    }
    // OpenAPI prefers the operation with the literal segment when both fit a static path. That choice is only safe when no
    // dynamic request segment was read as a literal one; otherwise the request is ambiguous.
    const concrete = fitting.filter((candidate) => candidate.assumed.length === 0)
    let chosen: Candidate | undefined
    if (concrete.length === 1 && fitting.length === 1) chosen = concrete[0]
    else if (concrete.length >= 1 && concrete.length === fitting.length) {
      const best = [...concrete].sort((a, b) => b.literals.length - a.literals.length)
      const first = best[0]
      const dominates = best
        .slice(1)
        .every(
          (other) => other.literals.every((position) => first.literals.includes(position)) && first.literals.length > other.literals.length
        )
      if (dominates) chosen = first
    }
    if (chosen) {
      reached.add(label(chosen.operation))
      matches.push({ ...base, path, status: 'exact', operation: label(chosen.operation) })
      continue
    }
    if (fitting.length === 1) {
      const only = fitting[0]
      reached.add(label(only.operation))
      matches.push({
        ...base,
        path,
        status: 'probable',
        operation: label(only.operation),
        assumption: `the dynamic segment(s) ${only.assumed.map((position) => requestSegments[position]).join(', ')} were read as the literal text of ${only.operation.path}`,
      })
      clarifications.push(
        `${request.id}: confirm that ${request.url} is ${label(only.operation)} (a variable stands where the specification has fixed text).`
      )
      continue
    }
    const candidates = fitting.map((candidate) => label(candidate.operation)).sort()
    matches.push({ ...base, path, status: 'ambiguous', candidates })
    clarifications.push(`${request.id}: ${request.url} fits ${candidates.join(' and ')}; choose one.`)
  }
  const counts: Record<MatchStatus, number> = { exact: 0, probable: 0, ambiguous: 0, unmatched: 0 }
  for (const match of matches) counts[match.status] += 1
  for (const match of matches)
    if (match.status === 'unmatched' && match.reason === 'unbound-variable')
      clarifications.push(`${match.requestId}: bind {{${match.variable}}} to a base URL to match this request.`)
  return {
    matches,
    uncovered: api.operations
      .map(label)
      .filter((name) => !reached.has(name))
      .sort(),
    unboundVariables: [...unbound].sort(),
    clarifications,
    counts,
  }
}
