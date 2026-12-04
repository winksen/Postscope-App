import type { Occurrence } from './occurrences'
import type { ParsedRequest } from './parser'
import { isRuleId } from './rules'
import { globToRegExp, isValidDate } from './suppressions'

/**
 * Reviewed allowlists: a narrow, expiring way to say "this host, this path or this placeholder is expected for this rule".
 * They travel in the shared policy document next to suppressions and hide only the occurrences they match; hidden
 * occurrences stay visible in reports as suppressed and are never scored.
 *
 * Patterns are globs with `*` only, matched by a linear two pointer scan. There is no regular expression, so a policy
 * cannot create unbounded matching work. Every entry needs a reason and an expiry, and a pattern that is mostly wildcard
 * is rejected as too broad.
 */
export const ALLOWLIST_KINDS = ['host', 'path', 'placeholder'] as const
export type AllowlistKind = (typeof ALLOWLIST_KINDS)[number]

export interface AllowlistEntry {
  ruleId: string
  kind: AllowlistKind
  /** Glob using `*`. Hosts are matched without port, case-insensitively; paths without query string. */
  pattern: string
  /** Optional glob on the request id (`Users/*`) that limits where the entry applies. */
  scope?: string
  reason: string
  /** Last day (`YYYY-MM-DD`, UTC) the entry applies. Required. */
  expires: string
}

export const MAX_ALLOWLIST_ENTRIES = 50
export const MAX_PATTERN_LENGTH = 120
export const MIN_LITERAL_CHARACTERS = 4
/** An entry may not expire more than this many days from the day it is validated. */
export const MAX_EXPIRY_DAYS = 366
const MAX_SUBJECT_LENGTH = 2_048
const MAX_PLACEHOLDER_VALUES = 200
const KEYS = new Set(['ruleId', 'kind', 'pattern', 'scope', 'reason', 'expires'])

/** Matches `text` against a glob where `*` is any run of characters. Linear in pattern plus text, no backtracking blow-up. */
export function wildcardMatch(pattern: string, text: string): boolean {
  if (pattern.length > MAX_PATTERN_LENGTH || text.length > MAX_SUBJECT_LENGTH) return false
  let p = 0
  let t = 0
  let star = -1
  let mark = 0
  while (t < text.length) {
    if (p < pattern.length && pattern[p] === '*') {
      star = p
      mark = t
      p += 1
    } else if (p < pattern.length && pattern[p] === text[t]) {
      p += 1
      t += 1
    } else if (star >= 0) {
      p = star + 1
      mark += 1
      t = mark
    } else return false
  }
  while (p < pattern.length && pattern[p] === '*') p += 1
  return p === pattern.length
}

function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) < 32) return true
  return false
}

/** Validates entries from a policy document. Returns the accepted entries and one message per problem. */
export function parseAllowlists(input: unknown, now: Date = new Date()): { entries: AllowlistEntry[]; errors: string[] } {
  const errors: string[] = []
  const entries: AllowlistEntry[] = []
  if (!Array.isArray(input)) return { entries, errors: ['"allowlists" must be an array'] }
  if (input.length > MAX_ALLOWLIST_ENTRIES) errors.push(`"allowlists" has more than ${MAX_ALLOWLIST_ENTRIES} entries`)
  const limit = Date.parse(now.toISOString().slice(0, 10) + 'T00:00:00Z') + MAX_EXPIRY_DAYS * 86_400_000
  input.slice(0, MAX_ALLOWLIST_ENTRIES).forEach((raw, index) => {
    const where = `allowlists[${index}]`
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`${where} must be an object`)
      return
    }
    const item = raw as Record<string, unknown>
    const before = errors.length
    for (const key of Object.keys(item)) if (!KEYS.has(key)) errors.push(`${where} has unknown key "${key}"`)
    const ruleId = typeof item.ruleId === 'string' ? item.ruleId.toUpperCase() : ''
    if (!isRuleId(ruleId)) errors.push(`${where}.ruleId must be a known rule id`)
    if (!ALLOWLIST_KINDS.includes(item.kind as AllowlistKind)) errors.push(`${where}.kind must be one of ${ALLOWLIST_KINDS.join(', ')}`)
    const pattern = typeof item.pattern === 'string' ? item.pattern.trim() : ''
    if (!pattern) errors.push(`${where}.pattern is required`)
    else if (pattern.length > MAX_PATTERN_LENGTH) errors.push(`${where}.pattern is longer than ${MAX_PATTERN_LENGTH} characters`)
    else if (hasControlCharacter(pattern)) errors.push(`${where}.pattern must not contain control characters`)
    else if (pattern.replace(/\*/g, '').length < MIN_LITERAL_CHARACTERS)
      errors.push(`${where}.pattern is too broad: it needs at least ${MIN_LITERAL_CHARACTERS} characters besides "*"`)
    else if (item.kind === 'host' && /[/\s]/.test(pattern)) errors.push(`${where}.pattern for a host must not contain "/" or spaces`)
    else if (item.kind === 'path' && !pattern.startsWith('/') && !pattern.startsWith('*'))
      errors.push(`${where}.pattern for a path must start with "/"`)
    if (item.scope !== undefined && (typeof item.scope !== 'string' || !item.scope.trim() || item.scope.length > MAX_PATTERN_LENGTH))
      errors.push(`${where}.scope must be a non-empty glob of at most ${MAX_PATTERN_LENGTH} characters`)
    if (typeof item.reason !== 'string' || item.reason.trim().length < 10)
      errors.push(`${where}.reason is required: at least 10 characters explaining why this is expected`)
    if (typeof item.expires !== 'string' || !isValidDate(item.expires))
      errors.push(`${where}.expires is required and must be a date such as 2027-01-31`)
    else if (Date.parse(`${item.expires}T00:00:00Z`) > limit) errors.push(`${where}.expires is more than ${MAX_EXPIRY_DAYS} days away`)
    if (errors.length === before) {
      entries.push({
        ruleId,
        kind: item.kind as AllowlistKind,
        pattern,
        ...(typeof item.scope === 'string' ? { scope: item.scope.trim() } : {}),
        reason: String(item.reason).trim(),
        expires: String(item.expires),
      })
    }
  })
  return { entries, errors }
}

export function isAllowlistExpired(entry: Pick<AllowlistEntry, 'expires'>, now: Date): boolean {
  return now.getTime() > Date.parse(`${entry.expires}T23:59:59.999Z`)
}

function hostAndPath(url: string): { host: string; path: string } | null {
  const match = url.trim().match(/^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^/?#@]*@)?([^/?#:]+|\[[^\]]*\])(?::\d+)?([^?#]*)/i)
  if (!match) return null
  return { host: match[1].toLowerCase(), path: match[2] || '/' }
}

function placeholderValues(request: ParsedRequest): string[] {
  const values = [
    ...request.headers.map((header) => header.value),
    ...(request.authFields ?? []).map((field) => field.value),
    ...(request.url
      .split('?')[1]
      ?.split('&')
      .map((pair) => pair.split('=').slice(1).join('=')) ?? []),
  ]
  return values.slice(0, MAX_PLACEHOLDER_VALUES)
}

/** Whether `entry` allows this occurrence of its rule on this request. */
export function allowlistMatches(entry: AllowlistEntry, occurrence: Occurrence, request: ParsedRequest | undefined): boolean {
  if (occurrence.ruleId !== entry.ruleId) return false
  if (entry.scope && !(occurrence.requestId && globToRegExp(entry.scope).test(occurrence.requestId))) return false
  if (!request) return false
  if (entry.kind === 'placeholder') return placeholderValues(request).some((value) => wildcardMatch(entry.pattern, value.trim()))
  const parts = hostAndPath(request.url)
  if (!parts) return false
  return entry.kind === 'host' ? wildcardMatch(entry.pattern.toLowerCase(), parts.host) : wildcardMatch(entry.pattern, parts.path)
}
