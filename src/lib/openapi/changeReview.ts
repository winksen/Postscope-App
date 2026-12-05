import type { NormalizedApi, NormalizedOperation } from './normalize'
import { matchOperations, type MatchOptions, type MatchRequest, type MatchResult } from './match'

/**
 * Reviews a change between two revisions of an OpenAPI contract together with the collection that exercises it. The result has
 * three separate parts so one kind of difference cannot be presented as another: what the declared contract changed, what the
 * collection covers before and after, and the differences in how the two sides were read (format, adapter, policy), which are
 * never counted as API changes. It compares declared designs; it says nothing about runtime behavior.
 */
export interface ReadingContext {
  /** Adapter or format that read the document (`postman`, `openapi-3.0`). */
  format?: string
  adapter?: string
  /** Digest or name of the policy used for the scan. */
  policy?: string
  ruleset?: string
}

export type ContractChangeKind =
  | 'operation-added'
  | 'operation-removed'
  | 'parameter-added-required'
  | 'parameter-became-required'
  | 'parameter-removed'
  | 'auth-added'
  | 'auth-removed'
  | 'auth-changed'
  | 'server-removed'

export interface ContractChange {
  kind: ContractChangeKind
  operation?: string
  /** True when an existing client built against the earlier contract may stop working. This is a design judgement, not a test. */
  potentiallyBreaking: boolean
  detail: string
  /** Collection requests that matched the operation in the earlier revision (`operation-removed` and other changes to an existing one). */
  affectedRequests: string[]
}

export interface CoverageSide {
  operations: number
  covered: number
  uncovered: string[]
  unmatchedRequests: string[]
  ambiguousRequests: string[]
}

export interface ChangeReview {
  notice: string
  contract: { changes: ContractChange[]; breaking: number; added: number; removed: number }
  collection: {
    before: CoverageSide
    after: CoverageSide
    /** Requests that matched an operation before and match none after. */
    newlyUnmatched: string[]
    /** Operations that gained or lost coverage. */
    newlyCovered: string[]
    newlyUncovered: string[]
  }
  /** Differences in how each side was read. They are listed here so they are not mistaken for contract changes. */
  reading: Array<{ field: keyof ReadingContext; before: string; after: string }>
  /** One line saying whether a comparison of findings across the two revisions is like for like. */
  comparable: boolean
}

export const CHANGE_REVIEW_NOTICE =
  'This compares declared contracts and the collection that covers them. It does not describe runtime behavior.'

const label = (operation: NormalizedOperation) => `${operation.method} ${operation.path}`
const keyOf = (operation: NormalizedOperation) => label(operation)

function side(api: NormalizedApi, match: MatchResult): CoverageSide {
  return {
    operations: api.operations.length,
    covered: api.operations.length - match.uncovered.length,
    uncovered: match.uncovered,
    unmatchedRequests: match.matches.filter((entry) => entry.status === 'unmatched').map((entry) => entry.requestId),
    ambiguousRequests: match.matches.filter((entry) => entry.status === 'ambiguous').map((entry) => entry.requestId),
  }
}

function requestsFor(match: MatchResult, operation: string): string[] {
  return match.matches
    .filter((entry) => entry.operation === operation || entry.candidates?.includes(operation))
    .map((entry) => entry.requestId)
}

const requiredParameters = (operation: NormalizedOperation) =>
  new Set(operation.parameters.filter((parameter) => parameter.required).map((parameter) => `${parameter.in}:${parameter.name}`))
const allParameters = (operation: NormalizedOperation) =>
  new Set(operation.parameters.map((parameter) => `${parameter.in}:${parameter.name}`))
const authLabel = (operation: NormalizedOperation) =>
  operation.securityAlternatives === null
    ? 'not declared'
    : operation.securityAlternatives.length === 0
      ? 'none'
      : operation.securityAlternatives.map((names) => (names.length ? names.join(' + ') : 'optional')).join(' or ')
const requiresAuth = (operation: NormalizedOperation) =>
  (operation.securityAlternatives ?? []).length > 0 && !(operation.securityAlternatives ?? []).some((names) => names.length === 0)

export function reviewContractChange(
  before: NormalizedApi,
  after: NormalizedApi,
  requests: readonly MatchRequest[],
  options: MatchOptions & { context?: { before?: ReadingContext; after?: ReadingContext } } = {}
): ChangeReview {
  const matchBefore = matchOperations(before, requests, options)
  const matchAfter = matchOperations(after, requests, options)
  const beforeOps = new Map(before.operations.map((operation) => [keyOf(operation), operation]))
  const afterOps = new Map(after.operations.map((operation) => [keyOf(operation), operation]))
  const changes: ContractChange[] = []

  for (const [name, operation] of afterOps)
    if (!beforeOps.has(name))
      changes.push({
        kind: 'operation-added',
        operation: name,
        potentiallyBreaking: false,
        detail: `${name} was added${requiresAuth(operation) ? ' and requires authentication' : ''}.`,
        affectedRequests: [],
      })
  for (const [name] of beforeOps)
    if (!afterOps.has(name)) {
      const affected = requestsFor(matchBefore, name)
      changes.push({
        kind: 'operation-removed',
        operation: name,
        potentiallyBreaking: true,
        detail: `${name} was removed${affected.length ? `; ${affected.length} collection request(s) used it` : ''}.`,
        affectedRequests: affected,
      })
    }
  for (const [name, now] of afterOps) {
    const was = beforeOps.get(name)
    if (!was) continue
    const affected = requestsFor(matchBefore, name)
    const wasRequired = requiredParameters(was)
    const wasAll = allParameters(was)
    for (const key of requiredParameters(now)) {
      if (!wasAll.has(key))
        changes.push({
          kind: 'parameter-added-required',
          operation: name,
          potentiallyBreaking: true,
          detail: `${name} now requires the ${key.replace(':', ' parameter ')}.`,
          affectedRequests: affected,
        })
      else if (!wasRequired.has(key))
        changes.push({
          kind: 'parameter-became-required',
          operation: name,
          potentiallyBreaking: true,
          detail: `${name}: the ${key.replace(':', ' parameter ')} became required.`,
          affectedRequests: affected,
        })
    }
    for (const key of wasAll)
      if (!allParameters(now).has(key))
        changes.push({
          kind: 'parameter-removed',
          operation: name,
          potentiallyBreaking: false,
          detail: `${name}: the ${key.replace(':', ' parameter ')} was removed.`,
          affectedRequests: affected,
        })
    if (authLabel(was) !== authLabel(now)) {
      const kind: ContractChangeKind =
        !requiresAuth(was) && requiresAuth(now) ? 'auth-added' : requiresAuth(was) && !requiresAuth(now) ? 'auth-removed' : 'auth-changed'
      changes.push({
        kind,
        operation: name,
        potentiallyBreaking: kind !== 'auth-removed',
        detail: `${name}: authentication changed from ${authLabel(was)} to ${authLabel(now)}.`,
        affectedRequests: affected,
      })
    }
  }
  for (const server of before.servers)
    if (!after.servers.includes(server))
      changes.push({
        kind: 'server-removed',
        potentiallyBreaking: true,
        detail: `The server ${server} is no longer declared.`,
        affectedRequests: [],
      })

  const wasCovered = new Set(before.operations.map(label).filter((name) => !matchBefore.uncovered.includes(name)))
  const nowCovered = new Set(after.operations.map(label).filter((name) => !matchAfter.uncovered.includes(name)))
  const matchedBefore = new Set(
    matchBefore.matches.filter((entry) => entry.status === 'exact' || entry.status === 'probable').map((entry) => entry.requestId)
  )
  const matchedAfter = new Set(
    matchAfter.matches.filter((entry) => entry.status === 'exact' || entry.status === 'probable').map((entry) => entry.requestId)
  )

  const reading: ChangeReview['reading'] = []
  const left = options.context?.before ?? {}
  const right = options.context?.after ?? {}
  for (const field of ['format', 'adapter', 'policy', 'ruleset'] as const)
    if ((left[field] ?? '') !== (right[field] ?? ''))
      reading.push({ field, before: left[field] ?? 'unknown', after: right[field] ?? 'unknown' })

  changes.sort(
    (a, b) =>
      Number(b.potentiallyBreaking) - Number(a.potentiallyBreaking) ||
      (a.operation ?? '').localeCompare(b.operation ?? '') ||
      a.kind.localeCompare(b.kind)
  )
  return {
    notice: CHANGE_REVIEW_NOTICE,
    contract: {
      changes,
      breaking: changes.filter((change) => change.potentiallyBreaking).length,
      added: changes.filter((change) => change.kind === 'operation-added').length,
      removed: changes.filter((change) => change.kind === 'operation-removed').length,
    },
    collection: {
      before: side(before, matchBefore),
      after: side(after, matchAfter),
      newlyUnmatched: [...matchedBefore].filter((id) => !matchedAfter.has(id)).sort(),
      newlyCovered: [...nowCovered].filter((name) => !wasCovered.has(name)).sort(),
      newlyUncovered: [...wasCovered].filter((name) => !nowCovered.has(name)).sort(),
    },
    reading,
    comparable: reading.length === 0,
  }
}
