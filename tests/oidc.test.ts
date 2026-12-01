import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { SignJWT, exportJWK, generateKeyPair } from 'jose'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-oidc-'))
const distDir = path.join(tmpRoot, 'dist')
fs.mkdirSync(distDir, { recursive: true })
fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>PostScope</title>')
Object.assign(process.env, {
  LOGGING_MODE: 'hybrid',
  DATA_DIR: path.join(tmpRoot, 'data'),
  RATE_LIMIT_WRITES_PER_MIN: '1000',
  RATE_LIMIT_READS_PER_MIN: '10000',
  LOG_LEVEL: 'error',
})

const { createRequestHandler } = await import('../server/requestPipeline')
const { resetProjectStore } = await import('../server/projectStore')
const { resetOidc, oidcSettingsProblems, oidcSessions } = await import('../server/oidc')
const { validateRuntimeSettings } = await import('../server/startupValidation')
const { rateLimiter } = await import('../server/security')

// A minimal identity provider: discovery, keys, token endpoint and end-session endpoint.
let idp: http.Server
let idpUrl = ''
let app: http.Server
let appUrl = ''
let privateKey: CryptoKey
let jwk: object
const codes = new Map<string, { challenge: string; nonce: string; redirectUri: string }>()
const behavior = {
  issuer: '',
  audience: 'postscope-client',
  nonce: '' as string | null,
  groups: ['eng'] as unknown,
  expiresIn: 300,
  sub: 'user-1',
  email: 'alice@example.com',
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

before(async () => {
  const pair = await generateKeyPair('RS256')
  privateKey = pair.privateKey
  jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }
  idp = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', idpUrl)
    const json = (body: unknown) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/.well-known/openid-configuration')
      return json({
        issuer: idpUrl,
        authorization_endpoint: `${idpUrl}/authorize`,
        token_endpoint: `${idpUrl}/token`,
        jwks_uri: `${idpUrl}/jwks`,
        end_session_endpoint: `${idpUrl}/logout`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
        code_challenge_methods_supported: ['S256'],
      })
    if (url.pathname === '/jwks') return json({ keys: [jwk] })
    if (url.pathname === '/token') {
      const form = new URLSearchParams(await readBody(req))
      const record = codes.get(form.get('code') ?? '')
      codes.delete(form.get('code') ?? '')
      const verifier = form.get('code_verifier') ?? ''
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
      if (!record || record.challenge !== challenge || form.get('redirect_uri') !== record.redirectUri) {
        res.statusCode = 400
        return json({ error: 'invalid_grant' })
      }
      const now = Math.floor(Date.now() / 1000)
      const claims: Record<string, unknown> = { email: behavior.email, groups: behavior.groups }
      if (behavior.nonce !== null) claims.nonce = behavior.nonce || record.nonce
      const idToken = await new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(behavior.issuer || idpUrl)
        .setAudience(behavior.audience)
        .setSubject(behavior.sub)
        .setIssuedAt(now)
        .setExpirationTime(now + behavior.expiresIn)
        .sign(privateKey)
      return json({ access_token: 'at', token_type: 'Bearer', expires_in: 300, id_token: idToken })
    }
    res.statusCode = 404
    res.end()
  })
  await new Promise<void>((resolve) => idp.listen(0, '127.0.0.1', resolve))
  idpUrl = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`
  const handle = createRequestHandler({ mode: 'production', distDir })
  app = http.createServer((req, res) => void handle(req, res))
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve))
  appUrl = `http://127.0.0.1:${(app.address() as AddressInfo).port}`
})

after(async () => {
  await new Promise<void>((resolve) => idp.close(() => resolve()))
  await new Promise<void>((resolve) => app.close(() => resolve()))
  resetProjectStore()
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

beforeEach(() => {
  resetOidc()
  rateLimiter.sweep(Date.now() + 3_600_000)
  Object.assign(process.env, {
    OIDC_ISSUER: idpUrl,
    OIDC_CLIENT_ID: 'postscope-client',
    OIDC_CLIENT_SECRET: 'not-a-real-secret',
    OIDC_PUBLIC_URL: appUrl,
  })
  Object.assign(behavior, { issuer: '', audience: 'postscope-client', nonce: '', groups: ['eng'], expiresIn: 300, sub: 'user-1' })
})

interface Raw {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}

function call(pathname: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: Number(new URL(appUrl).port), path: pathname, method: options.method ?? 'GET', headers: options.headers },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
      }
    )
    req.on('error', reject)
    if (options.body) req.write(options.body)
    req.end()
  })
}

const cookiesOf = (res: Raw) =>
  (res.headers['set-cookie'] ?? [])
    .map((c) => c.split(';')[0])
    .filter((c) => !c.endsWith('='))
    .join('; ')

/** Starts a login and plays the identity provider's redirect back to the callback. Returns the callback response. */
async function signIn(overrides: { state?: string; skipCookie?: boolean } = {}) {
  const start = await call('/auth/login')
  assert.equal(start.status, 302)
  const target = new URL(start.headers.location as string)
  assert.equal(target.origin, idpUrl)
  assert.equal(target.searchParams.get('code_challenge_method'), 'S256')
  assert.ok(target.searchParams.get('nonce'))
  const state = target.searchParams.get('state') as string
  const code = crypto.randomBytes(8).toString('hex')
  codes.set(code, {
    challenge: target.searchParams.get('code_challenge') as string,
    nonce: target.searchParams.get('nonce') as string,
    redirectUri: target.searchParams.get('redirect_uri') as string,
  })
  const query = new URLSearchParams({ code, state: overrides.state ?? state, iss: idpUrl })
  const cookie = cookiesOf(start)
  const done = await call(`/auth/callback?${query}`, { headers: overrides.skipCookie ? {} : { Cookie: cookie } })
  return { start, done, cookie, state, code, query }
}

test('sign-in completes with PKCE, state and nonce and the session reaches the team APIs', async () => {
  assert.equal((await call('/api/collections')).status, 401, 'no session')
  const { done } = await signIn()
  assert.equal(done.status, 302)
  const session = cookiesOf(done)
  assert.match(session, /^ps_session=/)
  assert.match(String(done.headers['set-cookie']), /HttpOnly/)
  assert.match(String(done.headers['set-cookie']), /SameSite=Lax/)
  const me = await call('/api/me', { headers: { Cookie: session } })
  assert.equal(me.status, 200)
  const body = JSON.parse(me.body)
  assert.equal(body.actor.source, 'oidc')
  assert.equal(body.actor.subject, 'alice@example.com')
  assert.deepEqual(body.actor.groups, ['eng'])
  assert.match(body.actor.id, /^act_/)
  assert.ok(body.csrfToken)
  assert.equal((await call('/api/collections', { headers: { Cookie: session } })).status, 200)
})

test('state changing requests need the CSRF token of the session', async () => {
  const session = cookiesOf((await signIn()).done)
  const csrf = JSON.parse((await call('/api/me', { headers: { Cookie: session } })).body).csrfToken
  const sample = JSON.stringify({
    rawJson: JSON.stringify({ info: { name: 'S' }, item: [{ name: 'A', request: { url: 'https://example.com' } }] }),
  })
  const headers = { Cookie: session, 'Content-Type': 'application/json', Origin: appUrl, Host: new URL(appUrl).host }
  assert.equal((await call('/api/collections', { method: 'POST', headers, body: sample })).status, 403, 'no token')
  assert.equal(
    (await call('/api/collections', { method: 'POST', headers: { ...headers, 'X-CSRF-Token': 'wrong' }, body: sample })).status,
    403
  )
  assert.equal(
    (await call('/api/collections', { method: 'POST', headers: { ...headers, 'X-CSRF-Token': csrf }, body: sample })).status,
    201
  )
})

test('a replayed callback, a missing state and a foreign browser are rejected', async () => {
  const first = await signIn()
  assert.equal(first.done.status, 302)
  const replay = await call(`/auth/callback?${first.query}`, { headers: { Cookie: first.cookie } })
  assert.equal(replay.status, 400, 'single use')
  assert.equal((await call('/auth/callback?code=x')).status, 400, 'no state')
  assert.equal((await signIn({ skipCookie: true })).done.status, 400, 'no login cookie')
  assert.equal((await signIn({ state: 'forged' })).done.status, 400, 'unknown state')
})

test('issuer, audience, nonce and expiry mismatches are rejected', async () => {
  behavior.issuer = 'https://evil.example'
  assert.equal((await signIn()).done.status, 401, 'issuer mismatch')
  behavior.issuer = ''
  behavior.audience = 'another-client'
  assert.equal((await signIn()).done.status, 401, 'audience mismatch')
  behavior.audience = 'postscope-client'
  behavior.nonce = 'forged-nonce'
  assert.equal((await signIn()).done.status, 401, 'nonce mismatch')
  behavior.nonce = null
  assert.equal((await signIn()).done.status, 401, 'nonce missing')
  behavior.nonce = ''
  behavior.expiresIn = -120
  assert.equal((await signIn()).done.status, 401, 'expired token')
  behavior.expiresIn = 300
  behavior.groups = ['ok', 'x'.repeat(200)]
  assert.equal((await signIn()).done.status, 401, 'unusable group claim')
  behavior.groups = ['eng']
  assert.equal((await signIn()).done.status, 302, 'a correct sign-in still works')
})

test('expired sessions are refused and logout revokes the session', async () => {
  const session = cookiesOf((await signIn()).done)
  const csrf = JSON.parse((await call('/api/me', { headers: { Cookie: session } })).body).csrfToken
  assert.equal((await call('/auth/logout', { method: 'POST', headers: { Cookie: session } })).status, 403, 'logout needs the token')
  const out = await call('/auth/logout', { method: 'POST', headers: { Cookie: session, 'X-CSRF-Token': csrf } })
  assert.equal(out.status, 200)
  assert.match(JSON.parse(out.body).endSessionUrl, /\/logout\?/)
  assert.equal((await call('/api/me', { headers: { Cookie: session } })).status, 401)
  const second = cookiesOf((await signIn()).done)
  assert.equal((await call('/api/me', { headers: { Cookie: second } })).status, 200)
  const store = oidcSessions()
  assert.ok(store.size() >= 1)
  const actorId = JSON.parse((await call('/api/me', { headers: { Cookie: second } })).body).actor.id
  assert.equal(store.revokeActor(actorId), 1)
  assert.equal((await call('/api/me', { headers: { Cookie: second } })).status, 401)
})

test('settings are validated at startup', () => {
  assert.deepEqual(oidcSettingsProblems(), [])
  process.env.OIDC_ISSUER = 'http://idp.example.com'
  assert.ok(oidcSettingsProblems().some((p) => /https/.test(p)))
  process.env.OIDC_ISSUER = idpUrl
  delete process.env.OIDC_CLIENT_SECRET
  const report = validateRuntimeSettings()
  assert.ok(report.errors.some((e) => e.code === 'OIDC_INVALID' && /OIDC_CLIENT_SECRET/.test(e.message)))
  process.env.OIDC_CLIENT_SECRET = 'x'
  assert.ok(!validateRuntimeSettings().errors.some((e) => e.code === 'TEAM_STORAGE_UNAUTHENTICATED'), 'OIDC counts as authentication')
})

test('claims older than their maximum age are refused so group changes apply within the declared interval', async () => {
  const session = cookiesOf((await signIn()).done)
  assert.equal((await call('/api/me', { headers: { Cookie: session } })).status, 200)
  const config = JSON.parse((await call('/api/config', { headers: { Cookie: session } })).body)
  assert.equal(config.claimsMaxAgeMinutes, 15, 'the interval is published')
  const id = session.split('=')[1]
  const record = oidcSessions().get(id)
  assert.ok(record)
  record.data.claimsAt = String(Date.now() - 16 * 60_000)
  const stale = await call('/api/me', { headers: { Cookie: session } })
  assert.equal(stale.status, 401)
  assert.equal(JSON.parse(stale.body).reason, 'refresh')
  assert.equal(JSON.parse(stale.body).loginUrl, '/auth/login')
  assert.equal((await call('/api/me', { headers: { Cookie: session } })).status, 401, 'the old session is gone')
  assert.equal((await call('/api/me', { headers: { Cookie: cookiesOf((await signIn()).done) } })).status, 200, 'signing in again works')
})

test('removing a person from a project ends their sessions', async () => {
  process.env.TEAM_ADMINS = 'admin@example.com'
  try {
    behavior.email = 'admin@example.com'
    behavior.sub = 'admin-1'
    const admin = cookiesOf((await signIn()).done)
    const csrf = JSON.parse((await call('/api/me', { headers: { Cookie: admin } })).body).csrfToken
    const headers = { Cookie: admin, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' }
    const project = JSON.parse((await call('/api/projects', { method: 'POST', headers, body: JSON.stringify({ name: 'Revoke' }) })).body)
    await call(`/api/projects/${project.id}/members`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ subject: 'alice@example.com', role: 'viewer' }),
    })
    behavior.email = 'alice@example.com'
    behavior.sub = 'alice-1'
    const alice = cookiesOf((await signIn()).done)
    assert.equal((await call(`/api/projects/${project.id}`, { headers: { Cookie: alice } })).status, 200)
    const removed = await call(`/api/projects/${project.id}/members?subject=alice@example.com`, { method: 'DELETE', headers })
    assert.equal(removed.status, 200)
    assert.equal(
      (await call(`/api/projects/${project.id}`, { headers: { Cookie: alice } })).status,
      401,
      'the removed person is signed out'
    )
    assert.equal((await call('/api/projects', { headers: { Cookie: admin } })).status, 200, 'other sessions are untouched')
  } finally {
    delete process.env.TEAM_ADMINS
    behavior.email = 'alice@example.com'
    behavior.sub = 'user-1'
  }
})
