import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-ci-'))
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

const post = (token: string, document: unknown, key: string | null = 'run-12345-attempt-1') =>
  send('/api/ingest/scans', token, JSON.stringify(document), 'application/json', key ? { 'Idempotency-Key': key } : {})
const scans = async () => (await call(`/api/projects/${project}/ci-scans`, 'view@example.com')).json.scans as Json[]

test('retrying a CI run creates one scan', async () => {
  const first = await post(token, doc())
  assert.equal(first.status, 201)
  assert.equal(first.json.duplicate, false)
  const retry = await post(token, doc())
  assert.equal(retry.status, 200)
  assert.equal(retry.json.duplicate, true)
  assert.equal(retry.json.id, first.json.id)
  assert.equal((await scans()).length, 1)
  const other = await post(token, doc(), 'run-12345-attempt-2')
  assert.equal(other.status, 201, 'a different key with the same document is another run')
  assert.equal((await scans()).length, 2)
})

test('the same key with a different document is a conflict and stores nothing new', async () => {
  await post(token, doc())
  const changed = await post(token, doc({ score: { total: 10, security: 10, hygiene: 10 } }))
  assert.equal(changed.status, 409)
  const list = await scans()
  assert.equal(list.length, 1)
  assert.equal(list[0].score.total, 90)
})

test('every CI submission is labelled unverified and cannot satisfy a trusted gate', async () => {
  const stored = (await post(token, doc({ policy: { digest: 'abcdef0123456789', mode: 'governed' } }))).json
  assert.equal(stored.trust, 'unverified')
  assert.match(stored.trustReason, /not signed with a key this project trusts/)
  assert.equal(stored.findings.critical, 1)
  // The document cannot choose its own trust: the field is not part of the schema.
  const forged = await post(token, { ...doc(), trust: 'verified' }, 'run-forged-0001')
  assert.equal(forged.status, 422)
  assert.equal(
    (await scans()).every((scan) => scan.trust === 'unverified'),
    true
  )
})

test('an idempotency key is required, validation still happens first, and only members can read the list', async () => {
  assert.equal((await post(token, doc(), null)).status, 400)
  assert.equal((await post(token, doc(), 'short')).status, 400)
  assert.equal((await post(token, { ...doc(), findings: 'x' })).status, 422)
  assert.equal((await scans()).length, 0, 'nothing was stored by a refused request')
  assert.equal((await post('psk_ffffffffffff_' + 'B'.repeat(43), doc())).status, 401)
  assert.equal((await call(`/api/projects/${project}/ci-scans`, 'stranger@example.com')).status, 404)
})

test('stored scans hold no collection content and no evidence', async () => {
  await post(token, doc())
  const text = JSON.stringify(await scans())
  for (const field of ['evidence', 'preview', 'rawJson', 'headers']) assert.ok(!text.includes(field))
})
