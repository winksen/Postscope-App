import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-team-'))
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
const collection = (name: string, url: string) => JSON.stringify({ info: { name }, item: [{ name: 'A', request: { url } }] })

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

const upload = async () =>
  (
    await call(`/api/collections?project=${project}`, 'dev@example.com', {
      method: 'POST',
      body: { rawJson: collection('Payroll Acme', 'https://a.example.com'), name: 'Payroll Acme' },
    })
  ).json as Json
const occurrence = { fingerprint: 'a'.repeat(64), ruleId: 'HARDCODED_PASSWORD', requestId: 'Payroll/Run', location: 'body' }
const report = (record: string, as: string, query = '') => call(`/api/projects/${project}/team-report?collection=${record}${query}`, as)

test('members read a report whose counts trace to occurrences', async () => {
  const record = await upload()
  await call(`/api/collections/${record.id}/occurrences?project=${project}`, 'dev@example.com', {
    method: 'POST',
    body: { occurrences: [occurrence] },
  })
  const answer = await report(record.id, 'view@example.com')
  assert.equal(answer.status, 200)
  assert.equal(answer.json.schema, 'postscope-team-review-report')
  assert.equal(answer.json.summary.unresolved, answer.json.unresolved.length)
  assert.equal(answer.json.summary.unresolved, 1)
  assert.equal(answer.json.decisions.gate.pass, false)
  assert.equal(answer.json.freshness.scanIsCurrent, true)
  assert.ok(answer.json.unresolved[0].where.includes('Payroll/Run'))
})

test('the external profile removes names, and bad input and non-members are refused', async () => {
  const record = await upload()
  await call(`/api/collections/${record.id}/occurrences?project=${project}`, 'dev@example.com', {
    method: 'POST',
    body: { occurrences: [occurrence] },
  })
  const external = await report(record.id, 'view@example.com', '&profile=external')
  assert.equal(external.status, 200)
  assert.ok(!JSON.stringify(external.json).includes('Payroll'))
  assert.equal((await report(record.id, 'view@example.com', '&profile=public')).status, 400)
  assert.equal((await report(record.id, 'view@example.com', '&format=pdf')).status, 400)
  assert.equal((await report('not-an-id', 'view@example.com')).status, 400)
  assert.ok([403, 404].includes((await report(record.id, 'stranger@example.com')).status))
  const post = await call(`/api/projects/${project}/team-report?collection=${record.id}`, 'dev@example.com', { method: 'POST', body: {} })
  assert.equal(post.status, 405)
})
