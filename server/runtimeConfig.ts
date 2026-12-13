import path from 'node:path'
import { ensureAppEnv } from './loadEnv'
import { log } from './logger'
import { resolveEncryptionState, type EncryptionState } from './libraryCrypto'
import { sanitizeAuditOptions, type AuditOptions } from '../src/lib/auditor'
import { isSeverity, parseScoreWeights, type ScoreWeights } from '../src/lib/severity'
import { parseRulePacks } from '../src/lib/rulePacks'
import { RULE_LIST, isRuleId } from '../src/lib/rules'

/**
 * Optional hardening and operations settings. Every value is read lazily from the environment
 * (so tests and the Vite dev server see live values) and validated with safe defaults.
 */

const warned = new Set<string>()

function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return
  warned.add(key)
  log.warn(message)
}

export function parseFlag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback
  const normalized = value.trim().toLowerCase()
  if (['true', '1', 'yes', 'on'].includes(normalized)) return true
  if (['false', '0', 'no', 'off'].includes(normalized)) return false
  return fallback
}

function parseNumber(name: string, fallback: number, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}): number {
  ensureAppEnv()
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < min || value > max) {
    warnOnce(name, `Ignoring invalid ${name}=${raw}; using ${fallback}.`)
    return fallback
  }
  return value
}

export function env(name: string): string | undefined {
  ensureAppEnv()
  const value = process.env[name]
  return value === undefined ? undefined : value.trim()
}

export function getDataDir(): string {
  const configured = env('DATA_DIR')
  return configured ? path.resolve(configured) : path.join(process.cwd(), 'data')
}

export function getLibraryDir(): string {
  return path.join(getDataDir(), 'library')
}

/** Maximum stored collection size (rawJson characters). Default 15 MB, capped at 100 MB. */
export function getMaxCollectionBytes(): number {
  return Math.round(parseNumber('MAX_COLLECTION_MB', 15, { min: 0.1, max: 100 }) * 1_000_000)
}

export function getLibraryLimits() {
  return {
    /** 0 = unlimited. Oldest collections are pruned beyond this count. */
    maxItems: Math.floor(parseNumber('LIBRARY_MAX_ITEMS', 0, { min: 0, max: 1_000_000 })),
    /** 0 = keep forever. */
    retentionDays: parseNumber('LIBRARY_RETENTION_DAYS', 0, { min: 0, max: 36_500 }),
    /** 0 = unlimited. New saves are rejected once the library would exceed this size. */
    maxTotalBytes: Math.round(parseNumber('LIBRARY_MAX_TOTAL_MB', 0, { min: 0, max: 1_000_000 }) * 1_000_000),
  }
}

/**
 * `AUDIT_POLICY_MODE=governed` turns the AUDIT_* settings into minimums: nobody (a project, a browser preference, a
 * command line flag) can switch a listed rule back on, lower a listed severity or change a required pack. Results made
 * with local settings on top are labelled previews. `open` (default) keeps them as defaults people may change.
 */
export function getPolicyMode(): 'open' | 'governed' {
  const value = (env('AUDIT_POLICY_MODE') ?? 'open').toLowerCase()
  if (value === 'open' || value === 'governed') return value
  warnOnce('AUDIT_POLICY_MODE', `Ignoring invalid AUDIT_POLICY_MODE=${value}; using open.`)
  return 'open'
}

/** `AUDIT_REQUIRED_RULES`: rules nobody may disable in governed mode, as ids or `critical` for every rule that is critical by default. */
export function getRequiredRules(): string[] {
  const value = (env('AUDIT_REQUIRED_RULES') ?? '').trim()
  if (!value) return []
  if (value.toLowerCase() === 'critical') return RULE_LIST.filter((rule) => rule.severity === 'critical').map((rule) => rule.id)
  const ids = value
    .split(',')
    .map((rule) => rule.trim().toUpperCase())
    .filter(Boolean)
  const unknown = ids.filter((rule) => !isRuleId(rule))
  if (unknown.length) warnOnce('AUDIT_REQUIRED_RULES', `Unknown rule ids in AUDIT_REQUIRED_RULES: ${unknown.join(', ')}`)
  return ids.filter(isRuleId)
}

/** Free space below which the service reports not ready and refuses saves with a clear message. Default 100 MB. */
export function getStorageMinFreeBytes(): number {
  return Math.round(parseNumber('STORAGE_MIN_FREE_MB', 100, { min: 0, max: 100_000_000 }) * 1_000_000)
}

export function isLibraryDeleteAllowed(): boolean {
  return parseFlag(env('LIBRARY_ALLOW_DELETE'), true)
}

export function isLibraryRedactionEnabled(): boolean {
  return parseFlag(env('LIBRARY_REDACT_SECRETS'), false)
}

export interface BasicAuthConfig {
  username: string
  password: string
}

/** Optional HTTP Basic auth for the whole app. Both variables must be set to enable it. */
export function getBasicAuthConfig(): BasicAuthConfig | null {
  const username = env('BASIC_AUTH_USER')
  const password = env('BASIC_AUTH_PASSWORD')
  if (!username && !password) return null
  if (!username || !password) {
    warnOnce('BASIC_AUTH', 'BASIC_AUTH_USER and BASIC_AUTH_PASSWORD must both be set; Basic auth is disabled.')
    return null
  }
  if (password.length < 12) warnOnce('BASIC_AUTH_WEAK', 'BASIC_AUTH_PASSWORD is shorter than 12 characters; use a long random value.')
  return { username, password }
}

/**
 * Explicit, documented override that lets team storage (LOGGING_MODE=hybrid or on) start without authentication.
 * Only for an isolated network where reachability is already restricted; the server still logs a warning.
 */
export function isUnauthenticatedTeamStorageAllowed(): boolean {
  return parseFlag(env('ALLOW_UNAUTHENTICATED_TEAM_STORAGE'), false)
}

export function getRateLimits() {
  return {
    /** Mutating API requests (save/delete) per client per minute. 0 disables. */
    writesPerMinute: Math.floor(parseNumber('RATE_LIMIT_WRITES_PER_MIN', 30, { min: 0, max: 100_000 })),
    /** Read API requests per client per minute. 0 disables. */
    readsPerMinute: Math.floor(parseNumber('RATE_LIMIT_READS_PER_MIN', 600, { min: 0, max: 1_000_000 })),
    /** Failed Basic auth attempts per client per 15 minutes before 429. */
    authFailuresPer15Min: Math.floor(parseNumber('RATE_LIMIT_AUTH_FAILURES', 20, { min: 1, max: 100_000 })),
  }
}

export function isTrustProxyEnabled(): boolean {
  return parseFlag(env('TRUST_PROXY'), false)
}

/**
 * Number of trusted reverse proxies in front of the app (only used with TRUST_PROXY=true). The client address
 * is taken that many entries from the right of X-Forwarded-For; entries further left are client-controlled.
 */
export function getTrustProxyHops(): number {
  return Math.floor(parseNumber('TRUST_PROXY_HOPS', 1, { min: 1, max: 10 }))
}

/** When false, the unauthenticated /api/health endpoint omits the application version. */
export function isHealthVersionExposed(): boolean {
  return parseFlag(env('HEALTH_EXPOSE_VERSION'), true)
}

export function isHstsEnabled(): boolean {
  return parseFlag(env('ENABLE_HSTS'), false)
}

export function isAccessLogEnabled(): boolean {
  return parseFlag(env('ACCESS_LOG'), false)
}

/** Extra origins allowed to call mutating APIs (comma-separated, e.g. https://postscope.example.com). */
export function getAllowedOrigins(): string[] {
  return (env('ALLOWED_ORIGINS') ?? '')
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, '').toLowerCase())
    .filter(Boolean)
}

/**
 * Team audit policy defaults sent to every browser:
 * AUDIT_DISABLED_RULES=GET_WITH_BODY,INSECURE_HTTP
 * AUDIT_SEVERITY_OVERRIDES=INSECURE_HTTP=critical,MISSING_AUTH=info
 * AUDIT_RULE_PACKS=auto (default), none, or a list such as iam-am,-iam-pam (a leading - switches a pack off)
 */
export function getAuditPolicy(): AuditOptions {
  const disabledRules = (env('AUDIT_DISABLED_RULES') ?? '')
    .split(',')
    .map((rule) => rule.trim().toUpperCase())
    .filter(Boolean)
  const severityOverrides: Record<string, string> = {}
  for (const pair of (env('AUDIT_SEVERITY_OVERRIDES') ?? '').split(',')) {
    const [rule, severity] = pair.split('=').map((part) => part?.trim())
    if (!rule || !severity) continue
    if (!isSeverity(severity.toLowerCase())) {
      warnOnce(`AUDIT_SEVERITY_${rule}`, `Ignoring invalid severity "${severity}" for ${rule} in AUDIT_SEVERITY_OVERRIDES.`)
      continue
    }
    severityOverrides[rule.toUpperCase()] = severity.toLowerCase()
  }
  const packs = parseRulePacks(env('AUDIT_RULE_PACKS'))
  if (packs.errors.length) warnOnce('AUDIT_RULE_PACKS', `Ignoring invalid AUDIT_RULE_PACKS entries: ${packs.errors.join('; ')}.`)
  const sanitized = sanitizeAuditOptions({ disabledRules, severityOverrides, rulePacks: packs.settings })
  const unknown = disabledRules.filter((rule) => !sanitized.disabledRules?.includes(rule as never))
  if (unknown.length) warnOnce('AUDIT_DISABLED_RULES', `Unknown rule ids in AUDIT_DISABLED_RULES: ${unknown.join(', ')}`)
  return sanitized
}

/**
 * Score weights shared with every browser: SCORE_WEIGHTS=critical=20,warning=8,info=2 (any subset, 0 to 100).
 * Invalid entries are ignored with a warning.
 */
export function getScoreWeights(): ScoreWeights {
  const { weights, errors } = parseScoreWeights(env('SCORE_WEIGHTS'))
  if (errors.length) warnOnce('SCORE_WEIGHTS', `Ignoring invalid SCORE_WEIGHTS entries: ${errors.join('; ')}.`)
  return weights
}

/**
 * Library encryption at rest. `LIBRARY_ENCRYPTION_KEY` (or `LIBRARY_ENCRYPTION_KEY_FILE`, for Docker secrets) holds a
 * 32 byte key as 64 hex characters or base64. `LIBRARY_ENCRYPTION_KEY_PREVIOUS[_FILE]` lists older keys that may
 * still decrypt records until they are rewritten with `library.js encrypt`.
 */
export function getLibraryEncryption(): EncryptionState {
  return resolveEncryptionState({
    key: env('LIBRARY_ENCRYPTION_KEY'),
    keyFile: env('LIBRARY_ENCRYPTION_KEY_FILE'),
    previous: env('LIBRARY_ENCRYPTION_KEY_PREVIOUS'),
    previousFile: env('LIBRARY_ENCRYPTION_KEY_PREVIOUS_FILE'),
  })
}

/** Append-only audit log of library saves, opens and removals. On by default whenever the library is enabled. */
export function isLibraryAuditLogEnabled(): boolean {
  return parseFlag(env('LIBRARY_AUDIT_LOG'), true)
}

export function getAuditLogDir(): string {
  return path.join(getDataDir(), 'audit')
}

/**
 * Name of the request header a trusted reverse proxy sets to the signed-in user (for example `X-Forwarded-User` or
 * `X-Auth-Request-Email`). Only used when TRUST_PROXY=true; anything that is not a valid header name is ignored.
 */
export function getTrustedUserHeader(): string | null {
  const name = env('TRUSTED_USER_HEADER')
  if (!name) return null
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(name)) {
    warnOnce('TRUSTED_USER_HEADER', `Ignoring invalid TRUSTED_USER_HEADER "${name}".`)
    return null
  }
  return name.toLowerCase()
}

/**
 * Name of the request header a trusted reverse proxy sets to the user's groups, comma separated (TRUSTED_GROUPS_HEADER,
 * for example `X-Forwarded-Groups`). Same rules as TRUSTED_USER_HEADER; groups map people to project roles.
 */
export function getTrustedGroupsHeader(): string | null {
  const name = env('TRUSTED_GROUPS_HEADER')
  if (!name) return null
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(name)) {
    warnOnce('TRUSTED_GROUPS_HEADER', `Ignoring invalid TRUSTED_GROUPS_HEADER "${name}".`)
    return null
  }
  return name.toLowerCase()
}

/**
 * Subjects (emails or identity provider subjects, comma separated, compared in lower case) that are organization
 * administrators from the first request (TEAM_ADMINS). When it is set, the one-time first-admin claim is disabled.
 */
export function getTeamAdminSubjects(): string[] {
  return (env('TEAM_ADMINS') ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
}

/** One-time secret that lets the first person claim organization administration (BOOTSTRAP_TOKEN, at least 16 characters). */
export function getBootstrapToken(): string | null {
  const token = env('BOOTSTRAP_TOKEN')
  return token && token.length >= 16 ? token : null
}

/**
 * Signing keys that make a CI result verifiable (INGEST_SIGNING_KEYS, comma separated `<project id>:<key id>:<secret>`;
 * the secret is at least 32 characters). The operator controls them: they are never stored in the database or shown by
 * the API. A result signed with one of a project's keys, and bound to the project's configured source, is `verified`.
 */
export function getIngestSigningKeys(): Array<{ projectId: string; keyId: string; secret: string }> {
  const raw = env('INGEST_SIGNING_KEYS')
  if (!raw) return []
  const keys: Array<{ projectId: string; keyId: string; secret: string }> = []
  for (const part of raw.split(',')) {
    const [projectId, keyId, ...rest] = part.trim().split(':')
    const secret = rest.join(':')
    if (/^prj_[0-9a-f]{16}$/.test(projectId ?? '') && /^[A-Za-z0-9_-]{1,32}$/.test(keyId ?? '') && secret.length >= 32)
      keys.push({ projectId, keyId, secret })
    else
      warnOnce(
        `ingest-key:${part.slice(0, 12)}`,
        'INGEST_SIGNING_KEYS has an entry that is not <project id>:<key id>:<secret of 32 or more characters>; it was ignored.'
      )
  }
  return keys
}

/**
 * Secrets that sign webhook deliveries (WEBHOOK_SECRETS, comma separated `<project id>:<destination id>:<key id>:<secret>`;
 * the secret is at least 32 characters). They are scoped to one destination of one project, are held only in the
 * environment, and are never stored in the database or returned by the API. When a destination has several keys the
 * first one listed signs, and the others stay valid for receivers that have not rotated yet.
 */
export function getWebhookSecrets(): Array<{ projectId: string; destinationId: string; keyId: string; secret: string }> {
  const raw = env('WEBHOOK_SECRETS')
  if (!raw) return []
  const keys: Array<{ projectId: string; destinationId: string; keyId: string; secret: string }> = []
  for (const part of raw.split(',')) {
    const [projectId, destinationId, keyId, ...rest] = part.trim().split(':')
    const secret = rest.join(':')
    if (
      /^prj_[0-9a-f]{16}$/.test(projectId ?? '') &&
      /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(destinationId ?? '') &&
      /^[A-Za-z0-9_-]{1,32}$/.test(keyId ?? '') &&
      secret.length >= 32
    )
      keys.push({ projectId, destinationId, keyId, secret })
    else
      warnOnce(
        `webhook-secret:${part.slice(0, 12)}`,
        'WEBHOOK_SECRETS has an entry that is not <project id>:<destination id>:<key id>:<secret of 32 or more characters>; it was ignored.'
      )
  }
  return keys
}

/**
 * Repositories issues may be published to (GITHUB_ISSUE_REPOS, comma separated `owner/repo`), and the credential for each
 * project and repository (GITHUB_ISSUE_TOKENS, comma separated `<project id>:<owner/repo>:<token>`). Use a fine-grained
 * token for that one repository with only the Issues permission. Held in the environment, never stored or returned.
 */
export function getIssueConfig(): { repos: string[]; tokens: Array<{ projectId: string; repo: string; token: string }> } {
  const repoPattern = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/
  const repos = (env('GITHUB_ISSUE_REPOS') ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => repoPattern.test(entry))
  const tokens: Array<{ projectId: string; repo: string; token: string }> = []
  for (const part of (env('GITHUB_ISSUE_TOKENS') ?? '').split(',')) {
    if (!part.trim()) continue
    const [projectId, repo, ...rest] = part.trim().split(':')
    const token = rest.join(':')
    if (/^prj_[0-9a-f]{16}$/.test(projectId ?? '') && repoPattern.test(repo ?? '') && token.length >= 20 && !/\s/.test(token))
      tokens.push({ projectId, repo, token })
    else
      warnOnce(
        `issue-token:${part.slice(0, 12)}`,
        'GITHUB_ISSUE_TOKENS has an entry that is not <project id>:<owner/repo>:<token>; it was ignored.'
      )
  }
  return { repos, tokens }
}

/**
 * Where GitLab issues may be published (GITLAB_ISSUE_TARGETS, a JSON array of `{project, path, token, host?}`): `project` is
 * the PostScope project id, `path` the GitLab project path (`group/subgroup/name`), `token` a project access token with the
 * `api` scope limited to that one GitLab project and the Reporter role, and `host` the GitLab host (`gitlab.com` when
 * omitted; a self-managed host is named here by the operator, so it is the allowlist). Held in the environment, never
 * stored or returned. Self-managed hosts follow the outbound network policy: they must resolve to public addresses unless
 * listed in WEBHOOK_INTERNAL_HOSTS.
 */
export function getGitLabTargets(): Array<{ projectId: string; host: string; path: string; token: string }> {
  const raw = env('GITLAB_ISSUE_TARGETS')
  if (!raw) return []
  let list: unknown
  try {
    list = JSON.parse(raw)
  } catch {
    warnOnce('gitlab-targets', 'GITLAB_ISSUE_TARGETS is not valid JSON; it was ignored.')
    return []
  }
  if (!Array.isArray(list)) {
    warnOnce('gitlab-targets', 'GITLAB_ISSUE_TARGETS must be a JSON array; it was ignored.')
    return []
  }
  const targets: Array<{ projectId: string; host: string; path: string; token: string }> = []
  for (const item of list as Array<Record<string, unknown>>) {
    const host = typeof item?.host === 'string' ? item.host.trim().toLowerCase() : 'gitlab.com'
    const path = item?.path
    const token = item?.token
    if (
      /^prj_[0-9a-f]{16}$/.test(String(item?.project)) &&
      /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(host) &&
      typeof path === 'string' &&
      /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+){1,9}$/.test(path) &&
      typeof token === 'string' &&
      token.length >= 20 &&
      !/\s/.test(token)
    )
      targets.push({ projectId: String(item.project), host, path, token })
    else warnOnce('gitlab-target-entry', 'GITLAB_ISSUE_TARGETS has an entry that is not {project, path, token, host?}; it was ignored.')
  }
  return targets
}

/**
 * Where webhooks may go. WEBHOOK_ALLOWED_HOSTS lists host names (`hooks.example.com` or `*.example.com`); with no list,
 * no webhook is sent. WEBHOOK_INTERNAL_HOSTS is the explicit internal-integration policy: only the names listed there may
 * resolve to a private or loopback address. Without it a name that resolves to one is refused.
 */
export function getWebhookPolicy(): { allowedHosts: string[]; internalHosts: string[] } {
  const list = (name: string) =>
    (env(name) ?? '')
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => /^(\*\.)?[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(entry))
  return { allowedHosts: list('WEBHOOK_ALLOWED_HOSTS'), internalHosts: list('WEBHOOK_INTERNAL_HOSTS') }
}

/**
 * Socket addresses of the reverse proxies allowed to assert a user (TRUSTED_PROXY_PEERS, comma separated IPs or CIDR
 * ranges such as `10.0.0.0/8`). Trusting the forwarded client address (TRUST_PROXY) is a separate decision: the
 * identity header is believed only when the TCP peer itself is listed here.
 */
export function getTrustedProxyPeerEntries(): string[] {
  return (env('TRUSTED_PROXY_PEERS') ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

/**
 * Strings that must not appear in a report shared outside the organization (PRIVACY_INTERNAL_IDENTIFIERS, comma
 * separated): tenant names, domains, project codes. The browser sends them to the external sharing profile.
 */
export function getInternalIdentifiers(): string[] {
  return (env('PRIVACY_INTERNAL_IDENTIFIERS') ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length >= 3)
}

/** Only http(s) URLs are allowed for outbound links so a misconfiguration cannot inject `javascript:` URLs. */
export function sanitizeExternalUrl(value: string | undefined, fallback: string): string {
  if (!value) return fallback
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.toString()
  } catch {
    /* fall through */
  }
  warnOnce(`URL_${value}`, `Ignoring non-http(s) URL "${value}"; using the default.`)
  return fallback
}
