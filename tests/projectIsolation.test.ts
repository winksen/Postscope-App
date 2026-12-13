import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-iso-'))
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
  RATE_LIMIT_WRITES_PER_MIN: '1000',
  RATE_LIMIT_READS_PER_MIN: '10000',
  LOG_LEVEL: 'error',
})

const { createRequestHandler } = await import('../server/requestPipeline')
const { resetProjectStore, setMembership } = await import('../server/projectStore')
const { resetLibraryCache, withLibraryScope, listCollections, pruneLibrary } = await import('../server/libraryStore')
const { actorId } = await import('../server/identity')
const { rateLimiter } = await import('../server/security')
const { flushAuditLog } = await import('../server/auditLog')

let server: http.Server
let port = 0
let projectA = ''
let projectB = ''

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
const body = (name: string, url = 'https://example.com') => ({
  rawJson: JSON.stringify({ info: { name }, item: [{ name: 'A', request: { url } }] }),
  name,
})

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
  projectA = (await call('/api/projects', 'admin@example.com', { method: 'POST', body: { name: 'Project A' } })).json.id
  projectB = (await call('/api/projects', 'admin@example.com', { method: 'POST', body: { name: 'Project B' } })).json.id
  await setMembership(
    projectA,
    { type: 'user', actorId: actorId('proxy', 'alice@example.com'), subject: 'alice@example.com' },
    'contributor',
    'test'
  )
  await setMembership(projectB, { type: 'user', actorId: actorId('proxy', 'bob@example.com'), subject: 'bob@example.com' }, 'admin', 'test')
})

test('a member of project A cannot read, count, delete or deduplicate against project B objects', async () => {
  const secret = await call(`/api/collections?project=${projectB}`, 'bob@example.com', {
    method: 'POST',
    body: body('B only', 'https://b.internal.example'),
  })
  assert.equal(secret.status, 201)
  const id = secret.json.id
  // Guessed id in the own project: not found.
  assert.equal((await call(`/api/collections/${id}?project=${projectA}`, 'alice@example.com')).status, 404)
  // Naming project B directly: not a member.
  assert.equal((await call(`/api/collections/${id}?project=${projectB}`, 'alice@example.com')).status, 404)
  assert.equal((await call(`/api/collections?project=${projectB}`, 'alice@example.com')).status, 404)
  // Own listing holds no trace and no count of B.
  assert.deepEqual((await call(`/api/collections?project=${projectA}`, 'alice@example.com')).json.collections, [])
  // Deleting a guessed id in the own project removes nothing of B.
  assert.equal(
    (await call(`/api/collections/${id}?project=${projectA}`, 'alice@example.com', { method: 'DELETE' })).status,
    403,
    'contributors cannot delete at all'
  )
  assert.equal((await call(`/api/collections/${id}?project=${projectB}`, 'bob@example.com')).status, 200, 'B is untouched')
  // Uploading the identical content to A neither deduplicates against B nor reveals it.
  const same = await call(`/api/collections?project=${projectA}`, 'alice@example.com', {
    method: 'POST',
    body: body('B only', 'https://b.internal.example'),
  })
  assert.equal(same.status, 201)
  assert.ok(!same.json.deduplicated)
  assert.equal((await call(`/api/collections?project=${projectA}`, 'alice@example.com')).json.collections.length, 1)
  assert.equal((await call(`/api/collections?project=${projectB}`, 'bob@example.com')).json.collections.length, 1)
})

test('storage, cache, retention and the audit log are scoped to the project', async () => {
  await call(`/api/collections?project=${projectA}`, 'alice@example.com', { method: 'POST', body: body('In A') })
  await call(`/api/collections?project=${projectB}`, 'bob@example.com', { method: 'POST', body: body('In B') })
  const dirA = path.join(tmpRoot, 'data', 'library', 'projects', projectA)
  assert.equal(fs.readdirSync(dirA).filter((f) => f.endsWith('.json')).length, 1)
  assert.deepEqual(
    (await withLibraryScope(projectA, listCollections)).map((c) => c.name),
    ['In A']
  )
  assert.equal((await listCollections()).length, 0, 'the legacy library is separate')
  assert.ok((await pruneLibrary()) >= 0)
  await flushAuditLog()
  const audit = fs
    .readdirSync(path.join(tmpRoot, 'data', 'audit'))
    .map((f) => fs.readFileSync(path.join(tmpRoot, 'data', 'audit', f), 'utf8'))
    .join('')
  assert.ok(audit.includes(projectA) && audit.includes(projectB))
  assert.throws(() => withLibraryScope('../escape', async () => 1), /Invalid project id/)
  assert.equal((await call('/api/collections?project=..%2F..%2Fetc', 'alice@example.com')).status, 404, 'a path is not a project')
})

test('retention previews an exact list, keeps approved and latest versions and stays in its project', async () => {
  const save = (name: string, url: string, collectionId?: string) =>
    call(`/api/collections?project=${projectB}`, 'bob@example.com', { method: 'POST', body: { ...body(name, url), collectionId } })
  const first = await save('api', 'https://one.example')
  const second = await save('api', 'https://two.example', first.json.collectionId)
  const third = await save('api', 'https://three.example', first.json.collectionId)
  assert.equal(third.status, 201)
  const other = await call(`/api/collections?project=${projectA}`, 'alice@example.com', { method: 'POST', body: body('A') })
  assert.equal(
    (
      await call(`/api/collections/${second.json.id}/reviews?project=${projectB}`, 'bob@example.com', {
        method: 'POST',
        body: { decision: 'approve' },
      })
    ).status,
    201
  )
  // A newer version after the approval: three is kept for its approval alone.
  const fourth = await save('api', 'https://four.example', first.json.collectionId)
  assert.equal(fourth.status, 201)
  const { planRetention, applyRetention, parseRetentionPolicy } = await import('../server/retention')
  const later = Date.now() + 10 * 86_400_000
  const policy = parseRetentionPolicy({ versionDays: 1 })
  const { setRetentionPolicy } = await import('../server/retention')
  setRetentionPolicy(projectB, policy)
  // The review was recorded while three was the newest, so the approval names revision three.
  const plan = planRetention(projectB, later)
  assert.deepEqual(plan.versions.sort(), [first.json.id, second.json.id].sort())
  assert.ok(plan.protected.some((entry) => entry.id === third.json.id && entry.reason === 'approved evidence'))
  await assert.rejects(() => applyRetention(projectB, 'stale', later), /Preview again/)
  await applyRetention(projectB, plan.digest, later)
  assert.equal((await call(`/api/collections/${first.json.id}?project=${projectB}`, 'bob@example.com')).status, 404)
  assert.equal((await call(`/api/collections/${third.json.id}?project=${projectB}`, 'bob@example.com')).status, 200)
  assert.equal((await call(`/api/collections/${other.json.id}?project=${projectA}`, 'alice@example.com')).status, 200)
  assert.equal((await call(`/api/projects/${projectB}/retention/preview`, 'alice@example.com', { method: 'POST' })).status, 404)
  assert.throws(() => parseRetentionPolicy({ versionDays: 0 }), /whole number/)
})

test('a project is exported, deleted in two steps and leaves the other project alone', async () => {
  const saved = await call(`/api/collections?project=${projectB}`, 'bob@example.com', { method: 'POST', body: body('B data') })
  const other = await call(`/api/collections?project=${projectA}`, 'alice@example.com', { method: 'POST', body: body('A data') })
  const at = (path: string) => `/api/projects/${projectB}/${path}`
  assert.equal((await call(at('export'), 'alice@example.com')).status, 404)
  const exported = await call(at('export'), 'bob@example.com')
  assert.equal(exported.status, 200)
  assert.equal(exported.json.collections[0].id, saved.json.id)

  assert.equal((await call(at('deletion/purge'), 'bob@example.com', { method: 'POST', body: { confirm: projectB } })).status, 409)
  process.env.PROJECT_LEGAL_HOLD = projectB
  assert.equal((await call(at('deletion'), 'bob@example.com', { method: 'POST' })).status, 409)
  delete process.env.PROJECT_LEGAL_HOLD
  assert.equal((await call(at('deletion'), 'bob@example.com', { method: 'POST' })).status, 202)
  // Still inside the grace period.
  assert.equal((await call(at('deletion/purge'), 'bob@example.com', { method: 'POST', body: { confirm: projectB } })).status, 409)

  const { purgeProject } = await import('../server/projectLifecycle')
  const receipt = await purgeProject(projectB, Date.now() + 8 * 86_400_000)
  assert.ok(receipt.removed.revisions >= 1)
  assert.match(receipt.backups, /Backups made before now/)
  assert.ok(!fs.existsSync(path.join(tmpRoot, 'data', 'library', 'projects', projectB)))
  assert.equal((await call(`/api/collections/${saved.json.id}?project=${projectB}`, 'bob@example.com')).status, 404)
  assert.equal((await call(`/api/collections/${other.json.id}?project=${projectA}`, 'alice@example.com')).status, 200)
})
