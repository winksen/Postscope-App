import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-rot-'))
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
      body: { rawJson: collection('Payroll', 'https://a.example.com'), name: 'Payroll' },
    })
  ).json as Json
const seen = (id: string, ruleId: string, location: string) =>
  call(`/api/collections/${id}/occurrences?project=${project}`, 'dev@example.com', {
    method: 'POST',
    body: { occurrences: [{ fingerprint: 'a'.repeat(64), ruleId, requestId: 'Run', location }] },
  })
const rotate = (body: unknown, as = 'dev@example.com') => call(`/api/projects/${project}/rotation`, as, { method: 'POST', body })

test('a rotation record documents the rotation without changing the finding or storing a secret', async () => {
  const record = await upload()
  const workflowId = ((await seen(record.id, 'KNOWN_SECRET_PATTERN', 'header (GitHub token)')).json.occurrences as Json[])[0]
    .workflowId as string
  const guide = await call(`/api/projects/${project}/rotation?workflow=${workflowId}`, 'view@example.com')
  assert.equal(guide.json.guidance.provider.id, 'github')
  assert.equal(guide.json.guidance.redactionDoesNotRevoke, true)

  const before = (await call(`/api/projects/${project}/team-report?collection=${record.id}`, 'view@example.com')).json
  assert.equal(before.summary.credentialsWithoutRotation, 1)
  assert.ok(before.nextActions.some((action: string) => /does not revoke a credential/.test(action)))

  assert.equal((await rotate({ workflowId, state: 'rotated' })).status, 400, 'a rotation needs a reference')
  assert.equal(
    (await rotate({ workflowId, state: 'rotated', note: ['ghp', 'b'.repeat(36)].join('_') })).status,
    400,
    'a credential is refused'
  )
  assert.equal(
    (await rotate({ workflowId, state: 'rotated', reference: 'CHG-4521' }, 'view@example.com')).status,
    403,
    'a viewer cannot record'
  )
  const ok = await rotate({ workflowId, state: 'rotated', reference: 'CHG-4521' })
  assert.equal(ok.status, 201)

  const after = (await call(`/api/projects/${project}/team-report?collection=${record.id}`, 'view@example.com')).json
  assert.equal(after.summary.credentialsWithoutRotation, 0)
  assert.equal(after.summary.unresolved, 1, 'the finding is still unresolved: a record is not proof')
  assert.equal(after.unresolved[0].rotation, 'rotated')
  assert.equal((await call(`/api/projects/${project}/evidence`, 'view@example.com')).json.rotations.length, 1)
})

test('only credential findings and known occurrences can have a record', async () => {
  const record = await upload()
  const other = ((await seen(record.id, 'INSECURE_HTTP', 'url')).json.occurrences as Json[])[0].workflowId as string
  assert.equal((await rotate({ workflowId: other, state: 'acknowledged' })).status, 400)
  assert.equal((await rotate({ workflowId: 'wf_missing', state: 'acknowledged' })).status, 404)
  assert.equal((await rotate({ state: 'acknowledged' })).status, 400)
})
