import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-trust-'))
const distDir = path.join(tmpRoot, 'dist')
fs.mkdirSync(distDir, { recursive: true })
fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>PostScope</title>')
Object.assign(process.env, {
  LOGGING_MODE: 'hybrid',
  DATA_DIR: path.join(tmpRoot, 'data'),
  TRUST_PROXY: 'true',
  TRUSTED_USER_HEADER: 'X-Auth-Request-Email',
  TRUSTED_PROXY_PEERS: '127.0.0.1, ::1',
  TEAM_ADMINS: 'admin@example.com',
  APP_VERSION: '9.9.9',
  RATE_LIMIT_WRITES_PER_MIN: '1000',
  RATE_LIMIT_READS_PER_MIN: '10000',
  LOG_LEVEL: 'error',
})

const { createRequestHandler } = await import('../server/requestPipeline')
const { signBody } = await import('../server/ingestTrust')
const { resetProjectStore, setMembership } = await import('../server/projectStore')
const { resetLibraryCache } = await import('../server/libraryStore')
const { actorId } = await import('../server/identity')
const { rateLimiter } = await import('../server/security')

let server: http.Server
let port = 0

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any
function call(pathname: string, as: string, options: { method?: string; body?: unknown; ifMatch?: string } = {}) {
  return new Promise<{ status: number; json: Json; etag?: string }>((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
    const headers: Record<string, string> = { 'X-Auth-Request-Email': as }
    if (payload) headers['Content-Type'] = 'application/json'
    if (options.ifMatch !== undefined) headers['If-Match'] = options.ifMatch
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: options.method ?? 'GET', headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null, etag: res.headers.etag })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

before(async () => {
  const handle = createRequestHandler({ mode: 'production', distDir })
  server = http.createServer((req, res) => void handle(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  resetProjectStore()
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

let project = ''
beforeEach(async () => {
  resetProjectStore()
  fs.rmSync(path.join(tmpRoot, 'data'), { recursive: true, force: true })
  resetLibraryCache()
  rateLimiter.sweep(Date.now() + 3_600_000)
  project = (await call('/api/projects', 'admin@example.com', { method: 'POST', body: { name: 'Alpha' } })).json.id
  for (const [who, role] of [
    ['dev@example.com', 'contributor'],
    ['rev@example.com', 'reviewer'],
    ['view@example.com', 'viewer'],
  ] as const)
    await setMembership(project, { type: 'user', subject: who, actorId: actorId('proxy', who) }, role, 'test')
})

const asAdmin = 'admin@example.com'
const send = (pathname: string, token: string, body: string, contentType = 'application/json', extra: Record<string, string> = {}) =>
  new Promise<{ status: number; json: Json }>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': contentType, ...extra, 'Content-Length': Buffer.byteLength(body) },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') }))
      }
    )
    req.on('error', reject)
    req.write(body)
    req.end()
  })
const fp = (n: number) => n.toString(16).padStart(64, '0')
const doc = (extra: Record<string, unknown> = {}) => ({
  schema: 'postscope-scan-ingest',
  version: 1,
  run: { origin: 'ci' },
  collection: { name: 'Billing', sha256: fp(1), bytes: 10, requests: 1 },
  engine: { version: '0.5.1', rulesetDigest: 'abcdef0123456789' },
  policy: { digest: 'abcdef0123456789', mode: 'open' },
  score: { total: 90, security: 90, hygiene: 90 },
  analysis: 'complete',
  findings: [{ ruleId: 'HARDCODED_PASSWORD', severity: 'critical', fingerprint: fp(2) }],
  ...extra,
})
let token = ''
beforeEach(async () => {
  token = (await call(`/api/projects/${project}/service-tokens`, asAdmin, { method: 'POST', body: { name: 'CI main' } })).json.token
})

const KEY = 'k'.repeat(40)
const post = (document: unknown, key: string, signed: boolean | string = false) => {
  const text = JSON.stringify(document)
  const headers: Record<string, string> = { 'Idempotency-Key': key }
  if (signed === true) headers['X-PostScope-Signature'] = signBody(KEY, 'ci1', text)
  else if (typeof signed === 'string') headers['X-PostScope-Signature'] = signed
  return send('/api/ingest/scans', token, text, 'application/json', headers)
}
const trusted = { repository: 'acme/api', refs: ['refs/heads/main'], workflow: 'security-scan' }
const run = (extra: Record<string, unknown> = {}) => ({
  origin: 'ci',
  repository: 'acme/api',
  ref: 'refs/heads/main',
  commit: 'a'.repeat(40),
  workflow: 'security-scan',
  startedAt: new Date().toISOString(),
  ...extra,
})
const configure = async (binding: unknown = trusted) => {
  process.env.INGEST_SIGNING_KEYS = `${project}:ci1:${KEY}`
  return call(`/api/projects/${project}/ingest-trust`, asAdmin, { method: 'PUT', body: binding })
}
after(() => {
  delete process.env.INGEST_SIGNING_KEYS
})

test('a signed result from the configured source, workflow and policy is verified', async () => {
  assert.equal((await configure()).status, 200)
  const result = await post(doc({ run: run() }), 'run-verified-0001', true)
  assert.equal(result.status, 201)
  assert.equal(result.json.trust, 'verified')
  assert.match(result.json.trustReason, /Signed with a key this project trusts/)
})

test('a valid ordinary token cannot make a result verified, whatever the document says', async () => {
  await configure()
  const unsigned = await post(doc({ run: run() }), 'run-unsigned-0001')
  assert.equal(unsigned.json.trust, 'unverified')
  assert.match(unsigned.json.trustReason, /not signed/)
})

test('another repository, branch, workflow, a stale run or another policy stays unverified with the reason', async () => {
  await configure()
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['repo', { run: run({ repository: 'attacker/fork' }) }, /repository is not the one/],
    ['ref', { run: run({ ref: 'refs/pull/9/merge' }) }, /branch is not one/],
    ['flow', { run: run({ workflow: 'other' }) }, /workflow is not the one/],
    ['old', { run: run({ startedAt: new Date(Date.now() - 3 * 86_400_000).toISOString() }) }, /older than 24 hours/],
    ['future', { run: run({ startedAt: new Date(Date.now() + 3_600_000).toISOString() }) }, /future/],
    [
      'nocommit',
      {
        run: {
          origin: 'ci',
          repository: 'acme/api',
          ref: 'refs/heads/main',
          workflow: 'security-scan',
          startedAt: new Date().toISOString(),
        },
      },
      /no commit/,
    ],
  ]
  for (const [name, extra, reason] of cases) {
    const result = await post(doc(extra), `run-${name}-0001`, true)
    assert.equal(result.status, 201, name)
    assert.equal(result.json.trust, 'unverified', name)
    assert.match(result.json.trustReason, reason, name)
  }
})

test('with no trusted source configured nothing is verified, and a wrong signature is refused', async () => {
  process.env.INGEST_SIGNING_KEYS = `${project}:ci1:${KEY}`
  const none = await post(doc({ run: run() }), 'run-nobinding-1', true)
  assert.equal(none.json.trust, 'unverified')
  assert.match(none.json.trustReason, /no trusted source/)
  await configure()
  assert.equal((await post(doc({ run: run() }), 'run-forged-sig-1', 'v1=ci1:' + 'a'.repeat(64))).status, 401)
  assert.equal(
    (await post(doc({ run: run() }), 'run-badkey-0001', signBody(KEY, 'other', JSON.stringify(doc({ run: run() }))))).status,
    401
  )
  assert.equal((await post(doc({ run: run() }), 'run-garbage-001', 'garbage')).status, 401)
  assert.equal(
    (await post(doc({ run: run() }), 'run-tampered-01', signBody(KEY, 'ci1', 'something else'))).status,
    401,
    'a signature for another body'
  )
  assert.equal(
    (await call(`/api/projects/${project}/ci-scans`, 'view@example.com')).json.scans.length,
    1,
    'only the unsigned one was stored'
  )
})

test('only administrators set the trusted source, and signing key secrets are never shown', async () => {
  assert.equal((await configure(trusted)).status, 200)
  assert.equal((await call(`/api/projects/${project}/ingest-trust`, 'dev@example.com', { method: 'PUT', body: trusted })).status, 403)
  assert.equal((await configure({ repository: 'bad repo!', refs: ['refs/heads/main'] })).status, 400)
  assert.equal((await configure({ repository: 'acme/api', refs: ['main'] })).status, 400)
  const shown = await call(`/api/projects/${project}/ingest-trust`, asAdmin)
  assert.deepEqual(shown.json.signingKeys, ['ci1'])
  assert.ok(!JSON.stringify(shown.json).includes(KEY))
})
