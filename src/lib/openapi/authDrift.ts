import type { NormalizedApi, NormalizedOperation, NormalizedScheme } from './normalize'
import type { MatchResult } from './match'

/**
 * Compares the authentication an OpenAPI operation declares with the authentication the matched collection request is
 * configured to send. It reads two documents. It does not call the API, so it cannot say whether the server enforces anything:
 * a drift is a mismatch between a declared contract and a configuration to review, never evidence of an exploitable
 * vulnerability.
 */
export const AUTH_DRIFT_NOTICE =
  'This compares the declared contract with the collection configuration. Runtime authorization was not tested, and a difference here is not evidence of a vulnerability.'

export interface AuthRequest {
  id: string
  /** Normalized Postman auth type (`bearer`, `apikey`, `basic`, `oauth2`, `noauth`, ...). */
  auth: string
  /** Entries of the effective auth helper (`key`, `value`, `in`). Values are never copied into a result. */
  authFields?: ReadonlyArray<{ key: string; value: string }>
  headers?: ReadonlyArray<{ key: string; value?: string }>
  url?: string
}

export type DriftKind = 'missing-auth' | 'scheme-mismatch' | 'partial-scheme' | 'undeclared-auth' | 'api-key-location' | 'unknown-scheme'
export type DriftSeverity = 'warning' | 'info'

export interface AuthDrift {
  requestId: string
  operation: string
  kind: DriftKind
  severity: DriftSeverity
  /** Always the declared contract against the collection configuration. */
  basis: 'declared-contract-mismatch'
  declared: string
  observed: string
  message: string
}

export interface AuthDriftResult {
  notice: string
  drifts: AuthDrift[]
  /** Requests whose observed authentication satisfies a declared alternative, or where none is required. */
  consistent: number
  /** Requests that could not be compared: not matched exactly or probably. */
  skipped: number
}

type Observed = { kind: string; location?: string; name?: string; summary: string }

function observe(request: AuthRequest): Observed {
  const type = request.auth.toLowerCase()
  const field = (key: string) => request.authFields?.find((entry) => entry.key === key)?.value
  if (type === 'apikey') {
    const location = field('in') === 'query' ? 'query' : 'header'
    const name = field('key')
    return { kind: 'apiKey', location, ...(name ? { name } : {}), summary: `API key in the ${location}${name ? ` (${name})` : ''}` }
  }
  if (type === 'bearer') return { kind: 'bearer', summary: 'bearer token' }
  if (type === 'basic') return { kind: 'basic', summary: 'basic authentication' }
  if (type === 'digest') return { kind: 'digest', summary: 'digest authentication' }
  if (type === 'oauth2') return { kind: 'oauth2', summary: 'OAuth 2' }
  if (type !== 'noauth' && type !== 'inherit') return { kind: 'other', summary: `${type} authentication` }
  // No auth helper: look for credentials set by hand.
  const header = request.headers?.find((entry) => entry.key.toLowerCase() === 'authorization')
  if (header) {
    const value = (header.value ?? '').trim().toLowerCase()
    if (value.startsWith('bearer')) return { kind: 'bearer', summary: 'bearer token in an Authorization header' }
    if (value.startsWith('basic')) return { kind: 'basic', summary: 'basic authentication in an Authorization header' }
    return { kind: 'other', summary: 'an Authorization header' }
  }
  return { kind: 'none', summary: 'no authentication' }
}

/** True when the observed configuration can satisfy this scheme. A bearer token is accepted for OAuth 2 and OpenID Connect. */
function satisfies(observed: Observed, scheme: NormalizedScheme | undefined, request: AuthRequest): 'yes' | 'no' | 'location' {
  if (!scheme) return 'no'
  if (scheme.type === 'http') {
    if (scheme.scheme === 'bearer') return observed.kind === 'bearer' || observed.kind === 'oauth2' ? 'yes' : 'no'
    if (scheme.scheme === 'basic') return observed.kind === 'basic' ? 'yes' : 'no'
    if (scheme.scheme === 'digest') return observed.kind === 'digest' ? 'yes' : 'no'
    return 'no'
  }
  if (scheme.type === 'oauth2' || scheme.type === 'openIdConnect')
    return observed.kind === 'bearer' || observed.kind === 'oauth2' ? 'yes' : 'no'
  if (scheme.type === 'apiKey') {
    if (observed.kind === 'apiKey') return observed.location && scheme.in && observed.location !== scheme.in ? 'location' : 'yes'
    // A key set by hand as a header or a query parameter.
    const name = scheme.parameter?.toLowerCase()
    if (name && scheme.in === 'header' && request.headers?.some((entry) => entry.key.toLowerCase() === name)) return 'yes'
    if (
      name &&
      scheme.in === 'query' &&
      request.url &&
      new RegExp(`[?&]${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=`, 'i').test(request.url)
    )
      return 'yes'
    return 'no'
  }
  return 'no'
}

const describeScheme = (scheme: NormalizedScheme | undefined, name: string) => {
  if (!scheme) return `${name} (not defined in components)`
  if (scheme.type === 'http') return `${name} (${scheme.scheme ?? 'http'})`
  if (scheme.type === 'apiKey') return `${name} (API key in the ${scheme.in ?? 'header'}${scheme.parameter ? `, ${scheme.parameter}` : ''})`
  return `${name} (${scheme.type})`
}

function compare(api: NormalizedApi, operation: NormalizedOperation, request: AuthRequest): AuthDrift[] {
  const operationName = `${operation.method} ${operation.path}`
  const observed = observe(request)
  const alternatives = operation.securityAlternatives
  const make = (kind: DriftKind, severity: DriftSeverity, declared: string, message: string): AuthDrift => ({
    requestId: request.id,
    operation: operationName,
    kind,
    severity,
    basis: 'declared-contract-mismatch',
    declared,
    observed: observed.summary,
    message,
  })
  const declaresNone = alternatives === null || alternatives.length === 0
  const optional = alternatives?.some((alternative) => alternative.length === 0) ?? false
  if (declaresNone || optional) {
    // Nothing is required. Sending credentials to an operation that declares none is worth a note, not a finding.
    if (observed.kind !== 'none' && declaresNone && alternatives !== null)
      return [
        make(
          'undeclared-auth',
          'info',
          'no authentication (security: [])',
          `The operation declares no authentication but the request sends ${observed.summary}.`
        ),
      ]
    return []
  }
  const byName = new Map(api.securitySchemes.map((scheme) => [scheme.name, scheme]))
  const declared = alternatives
    .map((alternative) => alternative.map((name) => describeScheme(byName.get(name), name)).join(' + '))
    .join(' or ')
  const unknown = [...new Set(alternatives.flat())].filter((name) => !byName.has(name))
  const results = alternatives.map((alternative) => alternative.map((name) => satisfies(observed, byName.get(name), request)))
  if (results.some((row, index) => alternatives[index].length === 1 && row[0] === 'yes')) return []
  if (observed.kind === 'none')
    return [
      make(
        'missing-auth',
        'warning',
        declared,
        `The operation requires authentication (${declared}) but the request is configured with none. It may rely on a variable, a script or a default set outside the collection.`
      ),
    ]
  const single = results.findIndex((row, index) => alternatives[index].length === 1 && row[0] === 'yes')
  if (single !== -1) return []
  const locationOnly = results.findIndex((row, index) => alternatives[index].length === 1 && row[0] === 'location')
  if (locationOnly !== -1)
    return [
      make(
        'api-key-location',
        'warning',
        declared,
        `The operation expects the API key in the ${byName.get(alternatives[locationOnly][0])?.in}, the request sends it in the ${observed.location}.`
      ),
    ]
  // An alternative that needs several schemes together, one of which the request does satisfy.
  const partial = results.findIndex((row, index) => alternatives[index].length > 1 && row.some((cell) => cell === 'yes'))
  if (partial !== -1)
    return [
      make(
        'partial-scheme',
        'info',
        declared,
        `The operation needs ${alternatives[partial].join(' and ')} together; the request is configured with ${observed.summary} only, which covers part of it.`
      ),
    ]
  if (unknown.length && unknown.length === new Set(alternatives.flat()).size)
    return [
      make(
        'unknown-scheme',
        'info',
        declared,
        `The operation names ${unknown.join(', ')}, which the document does not define in components, so it cannot be compared.`
      ),
    ]
  return [
    make(
      'scheme-mismatch',
      'warning',
      declared,
      `The operation declares ${declared}, but the request is configured with ${observed.summary}.`
    ),
  ]
}

export function compareAuthDrift(api: NormalizedApi, match: MatchResult, requests: readonly AuthRequest[]): AuthDriftResult {
  const byId = new Map(requests.map((request) => [request.id, request]))
  const operations = new Map(api.operations.map((operation) => [`${operation.method} ${operation.path}`, operation]))
  const drifts: AuthDrift[] = []
  let consistent = 0
  let skipped = 0
  for (const matched of match.matches) {
    const request = byId.get(matched.requestId)
    const operation = matched.operation ? operations.get(matched.operation) : undefined
    if (!request || !operation || (matched.status !== 'exact' && matched.status !== 'probable')) {
      skipped += 1
      continue
    }
    const found = compare(api, operation, request)
    if (found.length) drifts.push(...found)
    else consistent += 1
  }
  return { notice: AUTH_DRIFT_NOTICE, drifts, consistent, skipped }
}
