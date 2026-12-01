import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-projects-'))
const distDir = path.join(tmpRoot, 'dist')
fs.mkdirSync(distDir, { recursive: true })
fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>PostScope</title>')
Object.assign(process.env, {
  LOGGING_MODE: 'hybrid',
  DATA_DIR: path.join(tmpRoot, 'data'),
  TRUST_PROXY: 'true',
  TRUSTED_USER_HEADER: 'X-Auth-Request-Email',
  TRUSTED_PROXY_PEERS: '127.0.0.1, ::1',
  RATE_LIMIT_WRITES_PER_MIN: '1000',
  RATE_LIMIT_READS_PER_MIN: '10000',
  LOG_LEVEL: 'error',
})

const { createRequestHandler } = await import('../server/requestPipeline')
const { resetProjectStore } = await import('../server/projectStore')
const { rateLimiter } = await import('../server/security')

let server: http.Server
let port = 0

function call(pathname: string, as: string | null, options: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
    const headers: Record<string, string> = { ...options.headers }
    if (as) headers['X-Auth-Request-Email'] = as
    if (payload) headers['Content-Type'] = 'application/json'
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: options.method ?? 'GET', headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null })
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
beforeEach(() => {
  resetProjectStore()
  fs.rmSync(path.join(tmpRoot, 'data', 'team'), { recursive: true, force: true })
  rateLimiter.sweep(Date.now() + 3_600_000)
  delete process.env.TEAM_ADMINS
  delete process.env.BOOTSTRAP_TOKEN
})

test('only organization administrators create projects and the creator becomes its administrator', async () => {
  process.env.TEAM_ADMINS = 'Admin@Example.com'
  assert.equal((await call('/api/projects', null)).status, 401)
  assert.equal((await call('/api/projects', 'dev@example.com', { method: 'POST', body: { name: 'Payments' } })).status, 403)
  const created = await call('/api/projects', 'admin@example.com', { method: 'POST', body: { name: ' Payments  API ' } })
  assert.equal(created.status, 201)
  assert.equal(created.json.name, 'Payments API')
  assert.equal(created.json.role, 'admin')
  assert.match(created.json.id, /^prj_[0-9a-f]{16}$/)
  assert.equal(
    (await call('/api/projects', 'admin@example.com', { method: 'POST', body: { name: 'payments api' } })).status,
    409,
    'names are unique'
  )
  assert.equal((await call('/api/projects', 'admin@example.com', { method: 'POST', body: { name: 'x' } })).status, 400)
  const mine = await call(`/api/projects/${created.json.id}`, 'admin@example.com')
  assert.equal(mine.json.role, 'admin')
  assert.equal(mine.json.members.length, 1)
})

test('a project is private: others cannot list it or tell it from a project that does not exist', async () => {
  process.env.TEAM_ADMINS = 'admin@example.com'
  const created = await call('/api/projects', 'admin@example.com', { method: 'POST', body: { name: 'Secret' } })
  assert.deepEqual((await call('/api/projects', 'outsider@example.com')).json.projects, [])
  const real = await call(`/api/projects/${created.json.id}`, 'outsider@example.com')
  const fake = await call('/api/projects/prj_00000000000000ff', 'outsider@example.com')
  assert.equal(real.status, 404)
  assert.deepEqual(real.json, fake.json, 'same answer for a real and a guessed id')
  assert.equal((await call('/api/projects', 'admin@example.com')).json.projects.length, 1)
})

test('the first administrator can be claimed once with the setup token and never again', async () => {
  assert.equal((await call('/api/bootstrap', 'first@example.com', { method: 'POST' })).status, 404, 'no token configured')
  process.env.BOOTSTRAP_TOKEN = 'a-long-setup-token-123'
  assert.equal((await call('/api/bootstrap', 'first@example.com')).json.available, true)
  assert.equal((await call('/api/bootstrap', 'first@example.com', { method: 'POST' })).status, 403, 'no token')
  assert.equal(
    (await call('/api/bootstrap', 'first@example.com', { method: 'POST', headers: { 'X-Bootstrap-Token': 'wrong-wrong-wrong-12' } }))
      .status,
    403
  )
  const [a, b] = await Promise.all([
    call('/api/bootstrap', 'first@example.com', { method: 'POST', headers: { 'X-Bootstrap-Token': 'a-long-setup-token-123' } }),
    call('/api/bootstrap', 'second@example.com', { method: 'POST', headers: { 'X-Bootstrap-Token': 'a-long-setup-token-123' } }),
  ])
  assert.deepEqual([a.status, b.status].sort(), [201, 409], 'two simultaneous claims: one wins')
  const winner = a.status === 201 ? 'first@example.com' : 'second@example.com'
  const loser = a.status === 201 ? 'second@example.com' : 'first@example.com'
  assert.equal(
    (await call('/api/bootstrap', loser, { method: 'POST', headers: { 'X-Bootstrap-Token': 'a-long-setup-token-123' } })).status,
    409
  )
  assert.equal(
    (await call('/api/bootstrap', winner, { method: 'POST', headers: { 'X-Bootstrap-Token': 'a-long-setup-token-123' } })).status,
    409,
    'not even the winner'
  )
  assert.equal((await call('/api/bootstrap', loser)).json.available, false)
  assert.equal((await call('/api/projects', loser, { method: 'POST', body: { name: 'Nope' } })).status, 403)
  assert.equal((await call('/api/projects', winner, { method: 'POST', body: { name: 'Yes' } })).status, 201)
  // The claim survives a restart.
  resetProjectStore()
  assert.equal(
    (await call('/api/bootstrap', loser, { method: 'POST', headers: { 'X-Bootstrap-Token': 'a-long-setup-token-123' } })).status,
    409
  )
  assert.equal((await call('/api/projects', winner)).json.projects.length, 1)
})

test('configured administrators switch the one-time claim off', async () => {
  process.env.TEAM_ADMINS = 'admin@example.com'
  process.env.BOOTSTRAP_TOKEN = 'a-long-setup-token-123'
  assert.equal(
    (await call('/api/bootstrap', 'dev@example.com', { method: 'POST', headers: { 'X-Bootstrap-Token': 'a-long-setup-token-123' } }))
      .status,
    404
  )
  assert.equal((await call('/api/bootstrap', 'dev@example.com')).json.available, false)
})
