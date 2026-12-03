import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-members-'))
const distDir = path.join(tmpRoot, 'dist')
fs.mkdirSync(distDir, { recursive: true })
fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>PostScope</title>')
Object.assign(process.env, {
  LOGGING_MODE: 'hybrid',
  DATA_DIR: path.join(tmpRoot, 'data'),
  TRUST_PROXY: 'true',
  TRUSTED_USER_HEADER: 'X-Auth-Request-Email',
  TRUSTED_GROUPS_HEADER: 'X-Auth-Request-Groups',
  TRUSTED_PROXY_PEERS: '127.0.0.1, ::1',
  TEAM_ADMINS: 'admin@example.com',
  RATE_LIMIT_WRITES_PER_MIN: '1000',
  RATE_LIMIT_READS_PER_MIN: '10000',
  LOG_LEVEL: 'error',
})

const { createRequestHandler } = await import('../server/requestPipeline')
const { resetProjectStore } = await import('../server/projectStore')
const { resetLibraryCache } = await import('../server/libraryStore')
const { rateLimiter } = await import('../server/security')
const { flushAuditLog } = await import('../server/auditLog')

let server: http.Server
let port = 0
let projectId = ''

function call(pathname: string, as: string, options: { method?: string; body?: unknown; groups?: string; ifMatch?: string } = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
    const headers: Record<string, string> = { 'X-Auth-Request-Email': as }
    if (options.groups) headers['X-Auth-Request-Groups'] = options.groups
    if (payload) headers['Content-Type'] = 'application/json'
    if (options.ifMatch !== undefined) headers['If-Match'] = options.ifMatch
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
const members = () => `/api/projects/${projectId}/members`
const sample = { rawJson: JSON.stringify({ info: { name: 'S' }, item: [{ name: 'A', request: { url: 'https://example.com' } }] }) }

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
  projectId = (await call('/api/projects', 'admin@example.com', { method: 'POST', body: { name: 'Team' } })).json.id
})

test('an administrator onboards and removes members without file edits, including whole groups', async () => {
  assert.equal((await call(`/api/projects/${projectId}`, 'newbie@example.com')).status, 404)
  assert.equal(
    (await call(members(), 'admin@example.com', { method: 'PUT', body: { subject: 'Newbie@Example.com', role: 'contributor' } })).status,
    200
  )
  // The member signs in later and has the role at once.
  assert.equal((await call(`/api/projects/${projectId}`, 'newbie@example.com')).json.role, 'contributor')
  assert.equal((await call(`/api/collections?project=${projectId}`, 'newbie@example.com', { method: 'POST', body: sample })).status, 201)
  // Group mapping: everybody in the group is a viewer, the strongest role wins.
  assert.equal((await call(members(), 'admin@example.com', { method: 'PUT', body: { group: 'eng', role: 'viewer' } })).status, 200)
  assert.equal((await call(`/api/projects/${projectId}`, 'dev@example.com', { groups: 'eng,ops' })).json.role, 'viewer')
  assert.equal((await call(`/api/projects/${projectId}`, 'newbie@example.com', { groups: 'eng' })).json.role, 'contributor')
  assert.equal((await call(`/api/projects/${projectId}`, 'dev@example.com', { groups: 'ops' })).status, 404)
  const listed = (await call(members(), 'admin@example.com')).json.members
  assert.deepEqual(listed.map((m: { subject?: string; group?: string }) => m.group ?? m.subject).sort(), [
    'admin@example.com',
    'eng',
    'newbie@example.com',
  ])
  assert.equal((await call(`${members()}?subject=newbie@example.com`, 'admin@example.com', { method: 'DELETE' })).status, 200)
  assert.equal((await call(`/api/projects/${projectId}`, 'newbie@example.com')).status, 404)
  assert.equal((await call(`${members()}?group=eng`, 'admin@example.com', { method: 'DELETE' })).status, 200)
  assert.equal((await call(`${members()}?subject=ghost@example.com`, 'admin@example.com', { method: 'DELETE' })).status, 404)
})

test('unauthorized changes and removal of the only administrator are refused', async () => {
  await call(members(), 'admin@example.com', { method: 'PUT', body: { subject: 'rev@example.com', role: 'reviewer' } })
  for (const as of ['rev@example.com', 'outsider@example.com']) {
    const expected = as === 'rev@example.com' ? 403 : 404
    assert.equal((await call(members(), as, { method: 'PUT', body: { subject: 'x@example.com', role: 'admin' } })).status, expected, as)
    assert.equal((await call(members(), as)).status, expected, as)
    assert.equal((await call(`${members()}?subject=admin@example.com`, as, { method: 'DELETE' })).status, expected, as)
  }
  assert.equal(
    (await call(members(), 'admin@example.com', { method: 'PUT', body: { subject: 'x@example.com', role: 'owner' } })).status,
    400
  )
  assert.equal((await call(members(), 'admin@example.com', { method: 'PUT', body: { role: 'viewer' } })).status, 400)
  assert.equal((await call(`${members()}?subject=admin@example.com`, 'admin@example.com', { method: 'DELETE' })).status, 409, 'only admin')
  assert.equal(
    (await call(members(), 'admin@example.com', { method: 'PUT', body: { subject: 'admin@example.com', role: 'viewer' } })).status,
    409,
    'cannot demote the only admin'
  )
  await call(members(), 'admin@example.com', { method: 'PUT', body: { subject: 'second@example.com', role: 'admin' } })
  assert.equal(
    (await call(`${members()}?subject=admin@example.com`, 'admin@example.com', { method: 'DELETE' })).status,
    200,
    'allowed with another admin'
  )
})

test('membership changes are written to the audit log with the acting person', async () => {
  await call(members(), 'admin@example.com', { method: 'PUT', body: { subject: 'audit@example.com', role: 'viewer' } })
  await call(`${members()}?subject=audit@example.com`, 'admin@example.com', { method: 'DELETE' })
  await flushAuditLog()
  const dir = path.join(tmpRoot, 'data', 'audit')
  const lines = fs
    .readdirSync(dir)
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n'))
    .map((l) => JSON.parse(l))
  const set = lines.find((l) => l.action === 'member.set')
  assert.equal(set.target, 'audit@example.com')
  assert.equal(set.role, 'viewer')
  assert.equal(set.id, projectId)
  assert.match(set.actor, /^act_/)
  assert.ok(lines.some((l) => l.action === 'member.remove' && l.target === 'audit@example.com'))
})

test('two administrators changing the member list get one success and one conflict', async () => {
  const first = (await call(members(), 'admin@example.com')).json.token as string
  assert.match(first, /^[0-9a-f]{16}$/)
  const add = await call(members(), 'admin@example.com', {
    method: 'PUT',
    body: { subject: 'one@example.com', role: 'viewer' },
    ifMatch: first,
  })
  assert.equal(add.status, 200)
  assert.notEqual(add.json.token, first)
  const stale = await call(members(), 'admin@example.com', {
    method: 'PUT',
    body: { subject: 'two@example.com', role: 'viewer' },
    ifMatch: first,
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.json.current.token, add.json.token)
  assert.equal((await call(`${members()}?subject=two@example.com`, 'admin@example.com', { method: 'DELETE', ifMatch: first })).status, 409)
  const names = (await call(members(), 'admin@example.com')).json.members.map((x: { subject?: string }) => x.subject)
  assert.ok(names.includes('one@example.com') && !names.includes('two@example.com'), 'the refused change was not applied')
  const retry = await call(members(), 'admin@example.com', {
    method: 'PUT',
    body: { subject: 'two@example.com', role: 'viewer' },
    ifMatch: add.json.token,
  })
  assert.equal(retry.status, 200)
  const after = (await call(members(), 'admin@example.com')).json.members.map((x: { subject?: string }) => x.subject)
  assert.ok(after.includes('one@example.com') && after.includes('two@example.com'), 'retry kept both edits')
})
