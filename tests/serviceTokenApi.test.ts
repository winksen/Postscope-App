import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-tok-'))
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
const create = (body: unknown, as = asAdmin) => call(`/api/projects/${project}/service-tokens`, as, { method: 'POST', body })
const bearer = (pathname: string, token: string, method = 'GET') =>
  new Promise<{ status: number; json: Json }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { Authorization: `Bearer ${token}` } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null })
      })
    })
    req.on('error', reject)
    req.end()
  })

test('only an administrator creates a token, the secret is shown once and the list never holds it', async () => {
  assert.equal((await create({ name: 'CI main' }, 'dev@example.com')).status, 403)
  const made = await create({ name: 'CI main' })
  assert.equal(made.status, 201)
  assert.match(made.json.token, /^psk_[0-9a-f]{12}_/)
  assert.equal(made.json.record.state, 'active')
  const secret = made.json.token.split('_')[2]
  const listed = await call(`/api/projects/${project}/service-tokens`, asAdmin)
  assert.equal(listed.json.tokens.length, 1)
  assert.ok(!JSON.stringify(listed.json).includes(secret), 'the secret is not listed')
  assert.ok(!JSON.stringify(listed.json).includes('digest'))
  assert.equal((await call(`/api/projects/${project}/service-tokens`, 'dev@example.com')).status, 403)
  assert.equal((await create({ name: 'x' })).status, 400)
  const files = fs.readdirSync(path.join(tmpRoot, 'data'), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  assert.ok(files.length > 0)
  for (const file of files)
    assert.equal(
      fs.readFileSync(path.join(file.parentPath, file.name)).includes(Buffer.from(secret)),
      false,
      `${file.name} must not hold the secret`
    )
})

test('a token authenticates only the ingest routes and only for its project', async () => {
  const made = (await create({ name: 'CI main' })).json
  const self = await bearer('/api/ingest/self', made.token)
  assert.equal(self.status, 200)
  assert.equal(self.json.projectId, project)
  assert.deepEqual(self.json.scopes, ['ingest'])
  for (const route of [
    `/api/projects/${project}/evidence`,
    `/api/projects/${project}/service-tokens`,
    '/api/collections',
    `/api/projects/${project}/members`,
  ])
    assert.ok([401, 403, 404].includes((await bearer(route, made.token)).status), `${route} must not accept a service token`)
  assert.equal((await bearer('/api/ingest/anything', made.token)).status, 404)
  const [, id, secret] = made.token.split('_')
  assert.equal((await bearer('/api/ingest/self', `psk_${id}_${'B'.repeat(43)}`)).status, 401, 'wrong secret')
  assert.equal((await bearer('/api/ingest/self', `psk_ffffffffffff_${secret}`)).status, 401, 'unknown id')
  assert.equal((await bearer('/api/ingest/self', 'not-a-token')).status, 401)
  const other = (await call('/api/projects', asAdmin, { method: 'POST', body: { name: 'Beta' } })).json.id
  const otherList = await call(`/api/projects/${other}/service-tokens`, asAdmin)
  assert.equal(otherList.json.tokens.length, 0, 'tokens are listed per project')
})

test('revocation takes effect immediately and last use is visible', async () => {
  const made = (await create({ name: 'CI main' })).json
  assert.equal((await bearer('/api/ingest/self', made.token)).status, 200)
  const listed = (await call(`/api/projects/${project}/service-tokens`, asAdmin)).json.tokens[0]
  assert.equal(listed.useCount, 1)
  assert.ok(listed.lastUsedAt > 0)
  assert.equal((await call(`/api/projects/${project}/service-tokens?id=${made.record.id}`, asAdmin, { method: 'DELETE' })).status, 200)
  assert.equal((await bearer('/api/ingest/self', made.token)).status, 401)
  assert.equal((await call(`/api/projects/${project}/service-tokens`, asAdmin)).json.tokens[0].state, 'revoked')
})

test('rotation replaces a token, ending the old one at once or after a grace period', async () => {
  const first = (await create({ name: 'CI main' })).json
  const rotated = await call(`/api/projects/${project}/service-tokens?rotate=${first.record.id}`, asAdmin, { method: 'POST', body: {} })
  assert.equal(rotated.status, 201)
  assert.equal(rotated.json.record.rotatedFrom, first.record.id)
  assert.equal((await bearer('/api/ingest/self', first.token)).status, 401, 'the old token stops at once')
  assert.equal((await bearer('/api/ingest/self', rotated.json.token)).status, 200)
  const graceful = await call(`/api/projects/${project}/service-tokens?rotate=${rotated.json.record.id}`, asAdmin, {
    method: 'POST',
    body: { graceHours: 2 },
  })
  assert.equal((await bearer('/api/ingest/self', rotated.json.token)).status, 200, 'the old token works during the grace period')
  assert.equal((await bearer('/api/ingest/self', graceful.json.token)).status, 200)
  assert.equal(
    (
      await call(`/api/projects/${project}/service-tokens?rotate=${rotated.json.record.id}`, asAdmin, {
        method: 'POST',
        body: { graceHours: 100 },
      })
    ).status,
    400
  )
  assert.equal(
    (await call(`/api/projects/${project}/service-tokens?rotate=${first.record.id}`, asAdmin, { method: 'POST', body: {} })).status,
    409,
    'a revoked token is not rotated'
  )
})
