import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-perm-'))
const distDir = path.join(tmpRoot, 'dist')
fs.mkdirSync(distDir, { recursive: true })
fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>PostScope</title>')
Object.assign(process.env, {
  LOGGING_MODE: 'hybrid',
  DATA_DIR: path.join(tmpRoot, 'data'),
  TRUST_PROXY: 'true',
  TRUSTED_USER_HEADER: 'X-Auth-Request-Email',
  TRUSTED_PROXY_PEERS: '127.0.0.1, ::1',
  TEAM_ADMINS: 'admin@example.com, org@example.com',
  RATE_LIMIT_WRITES_PER_MIN: '1000',
  RATE_LIMIT_READS_PER_MIN: '10000',
  LOG_LEVEL: 'error',
})

const { createRequestHandler } = await import('../server/requestPipeline')
const { resetProjectStore, setMembership } = await import('../server/projectStore')
const { resetLibraryCache } = await import('../server/libraryStore')
const { ACTIONS, PERMISSION_MATRIX, can } = await import('../server/permissions')
const { actorId } = await import('../server/identity')
const { rateLimiter } = await import('../server/security')

let server: http.Server
let port = 0
let projectId = ''

function call(pathname: string, as: string, options: { method?: string; body?: unknown } = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
    const headers: Record<string, string> = { 'X-Auth-Request-Email': as }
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

const body = (name: string) => ({
  rawJson: JSON.stringify({ info: { name }, item: [{ name: 'A', request: { url: 'https://example.com' } }] }),
  name,
})
const ROLE_USERS = { viewer: 'v@example.com', contributor: 'c@example.com', reviewer: 'r@example.com', admin: 'a@example.com' } as const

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
beforeEach(async () => {
  resetProjectStore()
  fs.rmSync(path.join(tmpRoot, 'data'), { recursive: true, force: true })
  resetLibraryCache()
  rateLimiter.sweep(Date.now() + 3_600_000)
  projectId = (await call('/api/projects', 'admin@example.com', { method: 'POST', body: { name: 'Payments' } })).json.id
  for (const [role, email] of Object.entries(ROLE_USERS))
    await setMembership(projectId, { type: 'user', actorId: actorId('proxy', email), subject: email }, role as 'viewer', 'test')
})

test('the matrix is deny by default and every role is a superset of the one below', () => {
  assert.equal(can(null, 'collection.read'), false)
  for (const role of ['viewer', 'contributor', 'reviewer', 'admin'] as const)
    for (const action of PERMISSION_MATRIX[role]) assert.ok(ACTIONS.includes(action), `${role} ${action}`)
  assert.ok(PERMISSION_MATRIX.viewer.every((a) => PERMISSION_MATRIX.contributor.includes(a)))
  assert.ok(PERMISSION_MATRIX.contributor.every((a) => PERMISSION_MATRIX.reviewer.includes(a)))
  assert.deepEqual([...PERMISSION_MATRIX.admin].sort(), [...ACTIONS].sort())
  for (const action of ['collection.upload', 'collection.delete', 'policy.write', 'membership.write'] as const)
    assert.equal(can('viewer', action), false, action)
  for (const action of ['collection.delete', 'policy.write', 'membership.read', 'membership.write'] as const)
    assert.equal(can('contributor', action), false, action)
})

test('direct library calls follow the role of the caller in the named project', async () => {
  const q = `?project=${projectId}`
  // Upload: contributor, reviewer and admin may, a viewer and an outsider may not.
  assert.equal((await call(`/api/collections${q}`, ROLE_USERS.viewer, { method: 'POST', body: body('V') })).status, 403)
  assert.equal((await call(`/api/collections${q}`, 'outsider@example.com', { method: 'POST', body: body('O') })).status, 404)
  assert.equal(
    (await call(`/api/collections${q}`, 'org@example.com', { method: 'POST', body: body('Org') })).status,
    404,
    'organization administration is not data access'
  )
  const saved = await call(`/api/collections${q}`, ROLE_USERS.contributor, { method: 'POST', body: body('C') })
  assert.equal(saved.status, 201)
  assert.equal((await call(`/api/collections${q}`, ROLE_USERS.reviewer, { method: 'POST', body: body('R') })).status, 201)
  // List and read: every member.
  for (const email of Object.values(ROLE_USERS)) {
    assert.equal((await call(`/api/collections${q}`, email)).status, 200, `list ${email}`)
    assert.equal((await call(`/api/collections/${saved.json.id}${q}`, email)).status, 200, `read ${email}`)
  }
  assert.equal((await call('/api/collections', ROLE_USERS.viewer)).status, 400, 'no project named')
  assert.equal((await call(`/api/collections?project=prj_0000000000000000`, ROLE_USERS.viewer)).status, 404)
  // Delete: administrators only.
  for (const email of [ROLE_USERS.viewer, ROLE_USERS.contributor, ROLE_USERS.reviewer])
    assert.equal((await call(`/api/collections/${saved.json.id}${q}`, email, { method: 'DELETE' })).status, 403, `delete ${email}`)
  assert.equal((await call(`/api/collections/${saved.json.id}${q}`, ROLE_USERS.admin, { method: 'DELETE' })).status, 200)
})

test('project details and the member list follow the matrix', async () => {
  const mine = await call(`/api/projects/${projectId}`, ROLE_USERS.viewer)
  assert.equal(mine.status, 200)
  assert.equal(mine.json.members, undefined)
  assert.ok((await call(`/api/projects/${projectId}`, ROLE_USERS.admin)).json.members.length >= 4)
  assert.equal((await call(`/api/projects/${projectId}`, 'outsider@example.com')).status, 404)
})

test('renaming and tagging need upload rights, so a viewer is refused', async () => {
  const saved = await call(`/api/collections?project=${projectId}`, ROLE_USERS.contributor, { method: 'POST', body: body('Rename me') })
  const q = `?project=${projectId}`
  assert.equal(
    (await call(`/api/collections/${saved.json.id}${q}`, ROLE_USERS.viewer, { method: 'PATCH', body: { name: 'Hijacked' } })).status,
    403
  )
  assert.equal(
    (await call(`/api/collections/${saved.json.id}/tags${q}`, ROLE_USERS.viewer, { method: 'PUT', body: { tags: ['x'] } })).status,
    403
  )
  assert.equal(
    (await call(`/api/collections/${saved.json.id}${q}`, ROLE_USERS.contributor, { method: 'PATCH', body: { name: 'Renamed' } })).status,
    200
  )
  assert.equal(
    (await call(`/api/collections/${saved.json.id}/tags${q}`, ROLE_USERS.contributor, { method: 'PUT', body: { tags: ['ok'] } })).status,
    200
  )
})
