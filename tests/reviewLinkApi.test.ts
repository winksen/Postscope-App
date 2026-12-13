import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-links-'))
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
const { resetProjectStore, setMembership, removeMembership } = await import('../server/projectStore')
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

const upload = async (name = 'Billing') =>
  (
    await call(`/api/collections?project=${project}`, 'dev@example.com', {
      method: 'POST',
      body: { rawJson: collection(name, 'https://a.example.com'), name },
    })
  ).json as Json
const link = (projectId: string, revisionId: string, as: string) => call(`/api/projects/${projectId}/review-link/${revisionId}`, as)

test('a member opens the exact revision and learns it is the current one', async () => {
  const first = await upload()
  const ok = await link(project, first.id, 'view@example.com')
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json, { projectId: project, revisionId: first.id, seq: 1, current: true, revisions: 1 })
})

test('every reason a link cannot be opened gives the same answer, with no title, count or metadata', async () => {
  const record = await upload('Payroll secrets rotation')
  const other = (await call('/api/projects', 'admin@example.com', { method: 'POST', body: { name: 'Private payroll' } })).json.id
  const stranger = await link(project, record.id, 'stranger@example.com')
  const crossProject = await link(other, record.id, 'admin@example.com')
  const missingRevision = await link(project, '11111111-1111-4111-8111-111111111111', 'view@example.com')
  const missingProject = await link('prj_0000000000000000', record.id, 'admin@example.com')
  const malformed = await link(project, 'not-an-id', 'view@example.com')
  for (const answer of [stranger, crossProject, missingRevision, missingProject, malformed]) {
    assert.equal(answer.status, 404)
    assert.deepEqual(answer.json, { code: 'not_found', error: 'This review link is not available.' })
  }
  const text = JSON.stringify([stranger.json, crossProject.json, missingRevision.json])
  assert.ok(
    !text.includes('Payroll') && !text.includes('Private') && !text.includes(project),
    'nothing about the project or collection leaks'
  )
})

test('access follows membership: removing a member closes the link, and the check is read only', async () => {
  const record = await upload()
  assert.equal((await link(project, record.id, 'view@example.com')).status, 200)
  await removeMembership(project, { type: 'user', subject: 'view@example.com', actorId: actorId('proxy', 'view@example.com') })
  assert.equal((await link(project, record.id, 'view@example.com')).status, 404)
  const post = await call(`/api/projects/${project}/review-link/${record.id}`, 'dev@example.com', { method: 'POST', body: {} })
  assert.equal(post.status, 405)
})
