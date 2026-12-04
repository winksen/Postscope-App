import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-pilot-'))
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

const asDev = 'dev@example.com'
const occ = (n: number, ruleId = 'HARDCODED_PASSWORD') => ({
  fingerprint: n.toString(16).padStart(64, '0'),
  ruleId,
  requestId: `req-${n}`,
  location: 'body',
})

// The pilot tasks, in the order a team does them. Repair runs in the browser and is covered by the accessibility journeys.
test('pilot rehearsal: import, assign, request an exception, rescan and share a review, each without help from the code under test', async () => {
  // 1. Import: a contributor saves the collection and its scan results.
  const saved = (
    await call(`/api/collections?project=${project}`, asDev, {
      method: 'POST',
      body: { rawJson: collection('Billing', 'https://a.example.com'), name: 'Billing' },
    })
  ).json as Json
  const scanned = await call(`/api/collections/${saved.id}/occurrences?project=${project}`, asDev, {
    method: 'POST',
    body: { occurrences: [occ(1), occ(2), occ(3, 'KNOWN_SECRET_PATTERN')] },
  })
  const [one, two] = (scanned.json.occurrences as Json[]).map((item) => item.workflowId as string)

  // 2. Assign: an owner and a due date, visible in the owner's own list.
  const assigned = await call(`/api/collections/${saved.id}/occurrences/owner?project=${project}`, asDev, {
    method: 'POST',
    body: { workflowId: one, owner: { subject: 'rev@example.com' }, dueDate: '2099-01-31' },
  })
  assert.equal(assigned.status, 200)
  const mine = (await call(`/api/projects/${project}/assigned?owner=me`, 'rev@example.com')).json.items as Json[]
  assert.equal(mine.length, 1)

  // 3. Exception: requested by a contributor, approved by someone else, and only then does it count as accepted.
  const asked = await call(`/api/projects/${project}/exceptions`, asDev, {
    method: 'POST',
    body: {
      workflowIds: [two],
      justification: 'Compensating control documented in the design review.',
      expires: new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10),
    },
  })
  assert.equal(asked.status, 201)
  const beforeApproval = (await call(`/api/projects/${project}/team-report?collection=${saved.id}`, 'view@example.com')).json
  assert.equal(beforeApproval.summary.acceptedWithException, 0)
  await call(`/api/projects/${project}/exceptions/decision`, 'rev@example.com', {
    method: 'POST',
    body: { id: asked.json.id, decision: 'approve' },
  })

  // 4. Rescan: a newer revision where the first finding is gone.
  const next = (
    await call(`/api/collections?project=${project}`, asDev, {
      method: 'POST',
      body: { rawJson: collection('Billing', 'https://b.example.com'), name: 'Billing', collectionId: saved.collectionId },
    })
  ).json as Json
  const target = next.id ?? saved.id
  await call(`/api/collections/${target}/occurrences?project=${project}`, asDev, {
    method: 'POST',
    body: { occurrences: [occ(2), occ(3, 'KNOWN_SECRET_PATTERN')] },
  })

  // 5. Shared review: a teammate opens the link and reads the report; a stranger learns nothing.
  assert.equal((await call(`/api/projects/${project}/review-link/${target}`, 'view@example.com')).status, 200)
  assert.equal((await call(`/api/projects/${project}/review-link/${target}`, 'stranger@example.com')).status, 404)
  const report = (await call(`/api/projects/${project}/team-report?collection=${target}`, 'view@example.com')).json
  assert.equal(report.summary.acceptedWithException, 1)
  assert.equal(report.summary.credentialsWithoutRotation, 1)
  assert.equal(report.summary.unresolved, report.unresolved.length)
  assert.ok(report.nextActions.length > 0)
  assert.ok(!report.unresolved.some((item: Json) => item.workflowId === one), 'the finding the rescan no longer sees is not listed')
})
