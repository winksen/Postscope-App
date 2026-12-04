import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-ing-'))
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
const send = (pathname: string, token: string, body: string, contentType = 'application/json') =>
  new Promise<{ status: number; json: Json }>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(body) },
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

test('a valid document passes validation and nothing is stored', async () => {
  const ok = await send('/api/ingest/validate', token, JSON.stringify(doc()))
  assert.equal(ok.status, 200)
  assert.equal(ok.json.project, project)
  assert.equal(ok.json.findings, 1)
  assert.equal(
    (await call(`/api/projects/${project}/evidence`, asAdmin)).json.unacceptedCritical.length,
    0,
    'validation creates no finding'
  )
})

test('malformed, oversize, wrong type and credential bearing uploads are refused before anything is read further', async () => {
  assert.equal((await send('/api/ingest/validate', token, '{')).status, 422)
  assert.equal((await send('/api/ingest/validate', token, JSON.stringify(doc()), 'text/plain')).status, 415)
  // The server answers 413 and closes the connection, so a fast sender may see the reset instead of the answer.
  const oversize = await send('/api/ingest/validate', token, JSON.stringify(doc({ padding: 'x'.repeat(1_100_000) }))).then(
    (answer) => answer.status,
    (error: NodeJS.ErrnoException) => (error.code === 'ECONNRESET' || error.code === 'EPIPE' ? 413 : -1)
  )
  assert.equal(oversize, 413)
  const withEvidence = await send(
    '/api/ingest/validate',
    token,
    JSON.stringify(doc({ findings: [{ ruleId: 'HARDCODED_PASSWORD', severity: 'critical', fingerprint: fp(2), evidence: ['x'] }] }))
  )
  assert.equal(withEvidence.status, 422)
  assert.equal(withEvidence.json.ok, false)
  assert.equal((await send('/api/ingest/validate', 'psk_ffffffffffff_' + 'B'.repeat(43), JSON.stringify(doc()))).status, 401)
})

test('a document that names another project is refused and reveals nothing about it', async () => {
  const other = (await call('/api/projects', asAdmin, { method: 'POST', body: { name: 'Beta' } })).json.id
  const crossed = await send('/api/ingest/validate', token, JSON.stringify(doc({ project: other })))
  const unknown = await send('/api/ingest/validate', token, JSON.stringify(doc({ project: 'prj_0000000000000000' })))
  assert.equal(crossed.status, 422)
  assert.deepEqual(crossed.json, unknown.json, 'an existing and a missing project look the same')
  assert.equal((await send('/api/ingest/validate', token, JSON.stringify(doc({ project })))).status, 200)
})
