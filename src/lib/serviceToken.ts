/**
 * Service tokens for CI. A token is `psk_<id>_<secret>`: the id is public and names the record, the secret is shown once
 * when the token is created and is stored only as a SHA-256 digest. A token is bound to one project and to a list of
 * scopes; today the only scope is `ingest`, which can submit scan results and read nothing else.
 */
export const TOKEN_PREFIX = 'psk'
export const SERVICE_SCOPES = ['ingest'] as const
export type ServiceScope = (typeof SERVICE_SCOPES)[number]

export const DEFAULT_LIFETIME_DAYS = 30
export const MAX_LIFETIME_DAYS = 90
export const MAX_ROTATION_GRACE_HOURS = 72
export const MAX_TOKENS_PER_PROJECT = 25

export const TOKEN_FORMAT = /^psk_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/

export function isServiceScope(value: unknown): value is ServiceScope {
  return typeof value === 'string' && (SERVICE_SCOPES as readonly string[]).includes(value)
}

export interface ParsedToken {
  id: string
  secret: string
}

/** Splits a presented token. A value that is not shaped like a token is never looked up. */
export function parseServiceToken(value: string | undefined | null): ParsedToken | null {
  const match = TOKEN_FORMAT.exec((value ?? '').trim())
  return match ? { id: match[1], secret: match[2] } : null
}

/** The `Authorization: Bearer` value of a request, when it carries a service token. */
export function bearerServiceToken(header: string | string[] | undefined): ParsedToken | null {
  if (typeof header !== 'string') return null
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header)
  return match ? parseServiceToken(match[1]) : null
}

/** Shown in lists and logs in place of the secret: the prefix and the public id only. */
export function tokenLabel(id: string): string {
  return `${TOKEN_PREFIX}_${id}_...`
}

export type TokenState = 'active' | 'expired' | 'revoked'

export function tokenState(record: { expiresAt: number; revokedAt?: number }, now: number): TokenState {
  if (record.revokedAt !== undefined) return 'revoked'
  return record.expiresAt <= now ? 'expired' : 'active'
}

export interface TokenRequest {
  name: string
  scopes: ServiceScope[]
  lifetimeDays: number
}

/** Validates a creation request. A token always expires; there is no way to ask for one that does not. */
export function validateTokenRequest(input: unknown): TokenRequest | { problem: string } {
  if (!input || typeof input !== 'object') return { problem: 'The request must be an object.' }
  const { name, scopes, lifetimeDays } = input as Record<string, unknown>
  if (typeof name !== 'string' || !/^[\w .-]{3,60}$/.test(name.trim()))
    return { problem: 'name must be 3 to 60 letters, digits, spaces, dots, dashes or underscores.' }
  let cleanScopes: ServiceScope[] = ['ingest']
  if (scopes !== undefined) {
    if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every(isServiceScope))
      return { problem: `scopes must list only: ${SERVICE_SCOPES.join(', ')}.` }
    cleanScopes = [...new Set(scopes)]
  }
  let days = DEFAULT_LIFETIME_DAYS
  if (lifetimeDays !== undefined) {
    if (typeof lifetimeDays !== 'number' || !Number.isInteger(lifetimeDays) || lifetimeDays < 1 || lifetimeDays > MAX_LIFETIME_DAYS)
      return { problem: `lifetimeDays must be a whole number from 1 to ${MAX_LIFETIME_DAYS}.` }
    days = lifetimeDays
  }
  return { name: name.trim(), scopes: cleanScopes, lifetimeDays: days }
}
