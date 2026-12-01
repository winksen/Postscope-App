import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import * as client from 'openid-client'
import { ensureAppEnv } from './loadEnv'
import { createActor, createSessionStore, isTeamIdentityConfigured, parseGroupsClaim, type Actor, type SessionRecord } from './identity'
import { sendJson } from './http'
import { log, errorFields } from './logger'

/**
 * OpenID Connect sign-in for self-hosted teams: authorization code flow with PKCE, state and nonce. Token and
 * ID-token validation (issuer, audience, signature, nonce, expiry) is done by the maintained `openid-client` library;
 * this file owns the cookies, the one-time login records, the session and the CSRF check.
 */

export interface OidcSettings {
  issuer: URL
  clientId: string
  clientSecret: string
  /** The public address of this app, for example https://postscope.example.com (no path). */
  publicUrl: URL
  scopes: string
  groupsClaim: string
  sessionMs: number
  idleMs: number
  /** How long group and role claims taken at sign-in stay believed before the person must sign in again. */
  claimsMaxAgeMs: number
  /** Loopback issuers over plain http are allowed for local development and tests only. */
  allowInsecure: boolean
}

const LOGIN_TTL_MS = 10 * 60_000
const MAX_PENDING = 1000

function envValue(name: string): string {
  ensureAppEnv()
  return (process.env[name] ?? '').trim()
}

function isLoopback(url: URL): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

export function isOidcConfigured(): boolean {
  return envValue('OIDC_ISSUER') !== ''
}

/** Problems with the OIDC settings, as startup errors. Empty when OIDC is off or correct. */
export function oidcSettingsProblems(): string[] {
  if (!isOidcConfigured()) return []
  const problems: string[] = []
  let issuer: URL | null = null
  let publicUrl: URL | null = null
  try {
    issuer = new URL(envValue('OIDC_ISSUER'))
  } catch {
    problems.push('OIDC_ISSUER is not a valid URL.')
  }
  try {
    publicUrl = new URL(envValue('OIDC_PUBLIC_URL'))
  } catch {
    problems.push('OIDC_PUBLIC_URL is missing or not a valid URL (the address users open, for example https://postscope.example.com).')
  }
  if (issuer && issuer.protocol !== 'https:' && !(issuer.protocol === 'http:' && isLoopback(issuer)))
    problems.push('OIDC_ISSUER must use https (plain http is accepted only for localhost).')
  if (publicUrl && publicUrl.protocol !== 'https:' && !(publicUrl.protocol === 'http:' && isLoopback(publicUrl)))
    problems.push('OIDC_PUBLIC_URL must use https (plain http is accepted only for localhost).')
  if (!envValue('OIDC_CLIENT_ID')) problems.push('OIDC_CLIENT_ID is missing.')
  if (!envValue('OIDC_CLIENT_SECRET')) problems.push('OIDC_CLIENT_SECRET is missing.')
  if (envValue('TRUSTED_USER_HEADER'))
    problems.push('OIDC sign-in and TRUSTED_USER_HEADER cannot be used together; choose one identity source.')
  return problems
}

export function getOidcSettings(): OidcSettings | null {
  if (!isOidcConfigured() || oidcSettingsProblems().length > 0) return null
  const hours = Number(envValue('OIDC_SESSION_HOURS') || 8)
  const idleMinutes = Number(envValue('OIDC_IDLE_MINUTES') || 60)
  return {
    issuer: new URL(envValue('OIDC_ISSUER')),
    clientId: envValue('OIDC_CLIENT_ID'),
    clientSecret: envValue('OIDC_CLIENT_SECRET'),
    publicUrl: new URL(envValue('OIDC_PUBLIC_URL')),
    scopes: envValue('OIDC_SCOPES') || 'openid email profile',
    groupsClaim: envValue('OIDC_GROUPS_CLAIM') || 'groups',
    sessionMs: Math.min(Math.max(hours, 0.25), 72) * 3_600_000,
    idleMs: Math.min(Math.max(idleMinutes, 5), 1440) * 60_000,
    claimsMaxAgeMs: Math.min(Math.max(Number(envValue('OIDC_CLAIMS_MAX_AGE_MINUTES') || 15), 1), 240) * 60_000,
    allowInsecure: isLoopback(new URL(envValue('OIDC_ISSUER'))),
  }
}

interface PendingLogin {
  verifier: string
  nonce: string
  browser: string
  createdAt: number
}

const pending = new Map<string, PendingLogin>()
let sessions = createSessionStore({ absoluteMs: 8 * 3_600_000, idleMs: 3_600_000 })
let sessionKey = ''
let discovered: { key: string; config: client.Configuration } | null = null

/** For tests: forget the cached discovery, the sessions and the pending logins. */
export function resetOidc(): void {
  pending.clear()
  sessions = createSessionStore({ absoluteMs: 8 * 3_600_000, idleMs: 3_600_000 })
  sessionKey = ''
  discovered = null
}

function sessionStore(settings: OidcSettings) {
  const key = `${settings.sessionMs}:${settings.idleMs}`
  if (key !== sessionKey) {
    sessions = createSessionStore({ absoluteMs: settings.sessionMs, idleMs: settings.idleMs })
    sessionKey = key
  }
  return sessions
}

export function oidcSessions() {
  const settings = getOidcSettings()
  return settings ? sessionStore(settings) : sessions
}

async function configuration(settings: OidcSettings): Promise<client.Configuration> {
  const key = `${settings.issuer.href}|${settings.clientId}`
  if (discovered?.key === key) return discovered.config
  const config = await client.discovery(
    settings.issuer,
    settings.clientId,
    { client_secret: settings.clientSecret },
    undefined,
    settings.allowInsecure ? { execute: [client.allowInsecureRequests] } : undefined
  )
  discovered = { key, config }
  return config
}

function secure(settings: OidcSettings): boolean {
  return settings.publicUrl.protocol === 'https:'
}

const SESSION_COOKIE = 'ps_session'
const LOGIN_COOKIE = 'ps_login'
const cookieName = (settings: OidcSettings, name: string) => (secure(settings) ? `__Host-${name}` : name)

function readCookie(req: IncomingMessage, name: string): string | undefined {
  const header = req.headers.cookie
  if (!header) return undefined
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim()
  }
  return undefined
}

function setCookie(res: ServerResponse, settings: OidcSettings, name: string, value: string, maxAgeSeconds: number): void {
  const parts = [`${cookieName(settings, name)}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSeconds}`]
  if (secure(settings)) parts.push('Secure')
  const existing = res.getHeader('Set-Cookie')
  const list = Array.isArray(existing) ? existing : existing ? [String(existing)] : []
  res.setHeader('Set-Cookie', [...list, parts.join('; ')])
}

function sweepPending(now: number): void {
  for (const [state, login] of pending) if (now - login.createdAt > LOGIN_TTL_MS) pending.delete(state)
}

function redirect(res: ServerResponse, location: string): void {
  res.statusCode = 302
  res.setHeader('Location', location)
  res.setHeader('Cache-Control', 'no-store')
  res.end()
}

function fail(res: ServerResponse, status: number, message: string): void {
  res.setHeader('Cache-Control', 'no-store')
  sendJson(res, status, { error: message })
}

/** The session of this request, or null. Counts as use for the idle timeout. */
export function oidcSession(req: IncomingMessage): SessionRecord | null {
  const settings = getOidcSettings()
  if (!settings) return null
  return sessionStore(settings).get(readCookie(req, cookieName(settings, SESSION_COOKIE)))
}

export type OidcResolution = { status: 'ok'; actor: Actor; session: SessionRecord } | { status: 'missing' } | { status: 'refresh' }

export function resolveOidcActor(req: IncomingMessage): OidcResolution {
  const session = oidcSession(req)
  if (!session) return { status: 'missing' }
  const settings = getOidcSettings()
  // Group claims were read at sign-in. Past their maximum age the person signs in again, which reads them anew
  // (and fails when the provider no longer allows the account).
  if (settings && Date.now() - Number(session.data.claimsAt ?? 0) > settings.claimsMaxAgeMs) {
    sessionStore(settings).revoke(session.id)
    return { status: 'refresh' }
  }
  return { status: 'ok', actor: session.actor, session }
}

/** True when a state changing request carries the CSRF token of its session. */
export function hasValidCsrf(req: IncomingMessage, session: SessionRecord): boolean {
  const sent = req.headers['x-csrf-token']
  const expected = session.data.csrf
  if (typeof sent !== 'string' || !expected || sent.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(sent), Buffer.from(expected))
}

function safeReturnTo(value: string | null): string {
  return value && value.startsWith('/') && !value.startsWith('//') && !value.includes('\\') ? value : '/'
}

async function login(res: ServerResponse, settings: OidcSettings, url: URL): Promise<void> {
  const config = await configuration(settings)
  const now = Date.now()
  sweepPending(now)
  if (pending.size >= MAX_PENDING) return fail(res, 429, 'Too many sign-in attempts. Try again in a few minutes.')
  const state = client.randomState()
  const nonce = client.randomNonce()
  const verifier = client.randomPKCECodeVerifier()
  const browser = randomBytes(24).toString('hex')
  pending.set(state, { verifier, nonce, browser, createdAt: now })
  setCookie(
    res,
    settings,
    LOGIN_COOKIE,
    `${browser}.${Buffer.from(safeReturnTo(url.searchParams.get('returnTo'))).toString('base64url')}`,
    600
  )
  const target = client.buildAuthorizationUrl(config, {
    redirect_uri: new URL('/auth/callback', settings.publicUrl).href,
    scope: settings.scopes,
    state,
    nonce,
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
  })
  redirect(res, target.href)
}

async function callback(req: IncomingMessage, res: ServerResponse, settings: OidcSettings, url: URL): Promise<void> {
  const state = url.searchParams.get('state')
  const cookie = readCookie(req, cookieName(settings, LOGIN_COOKIE))
  const [browser, encodedReturn] = (cookie ?? '').split('.')
  // The login record is single use: a replayed callback finds nothing.
  const login = state ? pending.get(state) : undefined
  if (state) pending.delete(state)
  setCookie(res, settings, LOGIN_COOKIE, '', 0)
  if (!state || !login || !browser) return fail(res, 400, 'The sign-in attempt is unknown or was already used. Start again.')
  if (Date.now() - login.createdAt > LOGIN_TTL_MS) return fail(res, 400, 'The sign-in attempt expired. Start again.')
  if (browser.length !== login.browser.length || !timingSafeEqual(Buffer.from(browser), Buffer.from(login.browser)))
    return fail(res, 400, 'The sign-in attempt does not belong to this browser. Start again.')
  const config = await configuration(settings)
  const current = new URL(req.url ?? '/', settings.publicUrl)
  let tokens
  try {
    tokens = await client.authorizationCodeGrant(config, current, {
      pkceCodeVerifier: login.verifier,
      expectedState: state,
      expectedNonce: login.nonce,
      idTokenExpected: true,
    })
  } catch (error) {
    log.warn('OIDC sign-in rejected', errorFields(error))
    return fail(res, 401, 'Sign-in was rejected by the identity provider or failed validation.')
  }
  const claims = tokens.claims()
  if (!claims?.sub) return fail(res, 401, 'The identity provider did not return a subject.')
  const groupClaim = claims[settings.groupsClaim]
  const groupList = Array.isArray(groupClaim) ? groupClaim : typeof groupClaim === 'string' ? groupClaim.split(',') : []
  const groups = parseGroupsClaim(groupList.filter((g): g is string => typeof g === 'string').join(','))
  if (groups === null) return fail(res, 401, 'The group claim from the identity provider is not usable.')
  const subject = typeof claims.email === 'string' && claims.email ? claims.email : String(claims.sub)
  const actor = createActor('oidc', `${settings.issuer.href}#${claims.sub}`, groups)
  const session = sessionStore(settings).create(
    { ...actor, subject },
    { csrf: randomBytes(24).toString('hex'), idToken: tokens.id_token ?? '', claimsAt: String(Date.now()) }
  )
  setCookie(res, settings, SESSION_COOKIE, session.id, Math.floor(settings.sessionMs / 1000))
  let returnTo = '/'
  try {
    returnTo = safeReturnTo(Buffer.from(encodedReturn ?? '', 'base64url').toString('utf8'))
  } catch {
    /* keep the default */
  }
  redirect(res, returnTo)
}

async function logout(req: IncomingMessage, res: ServerResponse, settings: OidcSettings): Promise<void> {
  const session = oidcSession(req)
  if (!session) return fail(res, 401, 'Authentication required.')
  if (!hasValidCsrf(req, session)) return fail(res, 403, 'Missing or invalid CSRF token.')
  sessionStore(settings).revoke(session.id)
  setCookie(res, settings, SESSION_COOKIE, '', 0)
  let endSession: string | null = null
  try {
    const config = await configuration(settings)
    if (config.serverMetadata().end_session_endpoint)
      endSession = client.buildEndSessionUrl(config, {
        post_logout_redirect_uri: settings.publicUrl.href,
        ...(session.data.idToken ? { id_token_hint: session.data.idToken } : {}),
      }).href
  } catch {
    /* the local session is already gone; provider logout is best effort */
  }
  sendJson(res, 200, { ok: true, endSessionUrl: endSession })
}

/** Handles `/auth/login`, `/auth/callback` and `/auth/logout`. Returns false for any other path. */
export async function handleOidcRoutes(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (!url.pathname.startsWith('/auth/')) return false
  const settings = getOidcSettings()
  if (!settings) return false
  try {
    if (url.pathname === '/auth/login' && req.method === 'GET') await login(res, settings, url)
    else if (url.pathname === '/auth/callback' && req.method === 'GET') await callback(req, res, settings, url)
    else if (url.pathname === '/auth/logout' && req.method === 'POST') await logout(req, res, settings)
    else fail(res, 404, 'Not found')
  } catch (error) {
    log.error('OIDC route failed', errorFields(error))
    if (!res.headersSent) fail(res, 502, 'The identity provider could not be reached.')
  }
  return true
}

/** True when team requests get their identity from OIDC or from the trusted proxy. */
export function teamIdentityActive(): boolean {
  return isOidcConfigured() || isTeamIdentityConfigured()
}
