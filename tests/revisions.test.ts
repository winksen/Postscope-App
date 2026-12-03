import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-rev-'))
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
let projectA = ''
let projectB = ''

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
const DIGEST = 'a'.repeat(64)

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
  projectA = (await call('/api/projects', 'admin@example.com', { method: 'POST', body: { name: 'Alpha' } })).json.id
  projectB = (await call('/api/projects', 'admin@example.com', { method: 'POST', body: { name: 'Bravo' } })).json.id
  await setMembership(
    projectA,
    { type: 'user', actorId: actorId('proxy', 'dev@example.com'), subject: 'dev@example.com' },
    'contributor',
    'test'
  )
  await setMembership(
    projectA,
    { type: 'user', actorId: actorId('proxy', 'other@example.com'), subject: 'other@example.com' },
    'contributor',
    'test'
  )
})

test('two revisions of one collection keep separate histories and provenance', async () => {
  const first = await call(`/api/collections?project=${projectA}`, 'dev@example.com', {
    method: 'POST',
    body: {
      rawJson: collection('Billing', 'https://billing.example.com/v1'),
      name: 'Billing',
      source: { kind: 'git', path: 'collections/billing.json', revision: 'abc1234' },
      environments: [{ name: 'staging', digest: DIGEST }],
    },
  })
  assert.equal(first.status, 201)
  assert.equal(first.json.revision, 1)
  const second = await call(`/api/collections?project=${projectA}`, 'other@example.com', {
    method: 'POST',
    body: {
      rawJson: collection('Billing', 'https://billing.example.com/v2'),
      name: 'Billing',
      collectionId: first.json.collectionId,
      source: { kind: 'cli' },
    },
  })
  assert.equal(second.status, 201)
  assert.equal(second.json.collectionId, first.json.collectionId)
  assert.equal(second.json.revision, 2)
  assert.notEqual(second.json.id, first.json.id)

  const history = await call(`/api/collections/${second.json.id}/revisions?project=${projectA}`, 'dev@example.com')
  assert.equal(history.status, 200)
  assert.deepEqual(
    history.json.revisions.map((r: Json) => [r.seq, r.importedBy, r.source.kind, r.engineVersion]),
    [
      [1, 'dev@example.com', 'git', '9.9.9'],
      [2, 'other@example.com', 'cli', '9.9.9'],
    ]
  )
  assert.deepEqual(history.json.revisions[0].source, { kind: 'git', path: 'collections/billing.json', revision: 'abc1234' })
  assert.deepEqual(history.json.revisions[0].environments, [{ name: 'staging', digest: DIGEST }])
  assert.deepEqual(history.json.revisions[1].environments, [])
  // Each revision opens with its own content and provenance.
  const open1 = await call(`/api/collections/${first.json.id}?project=${projectA}`, 'dev@example.com')
  assert.ok(open1.json.rawJson.includes('/v1'))
  assert.equal(open1.json.revision.seq, 1)
  const open2 = await call(`/api/collections/${second.json.id}?project=${projectA}`, 'dev@example.com')
  assert.ok(open2.json.rawJson.includes('/v2'))
  assert.equal(open2.json.revision.importedBy, 'other@example.com')
})

test('provenance survives a rename, and identical content never links projects', async () => {
  const saved = await call(`/api/collections?project=${projectA}`, 'dev@example.com', {
    method: 'POST',
    body: { rawJson: collection('Old name', 'https://x.example.com'), name: 'Old name' },
  })
  const renamed = await call(`/api/collections/${saved.json.id}?project=${projectA}`, 'dev@example.com', {
    method: 'PATCH',
    body: { name: 'New name' },
  })
  assert.equal(renamed.status, 200)
  const history = await call(`/api/collections/${saved.json.id}/revisions?project=${projectA}`, 'dev@example.com')
  assert.equal(history.json.name, 'New name')
  assert.equal(history.json.revisions[0].importedBy, 'dev@example.com')
  assert.equal(history.json.revisions[0].seq, 1)
  // Same bytes in project B: a separate record with its own history, never a duplicate of A's.
  await setMembership(projectB, { type: 'user', subject: 'dev@example.com' }, 'contributor', 'test')
  const other = await call(`/api/collections?project=${projectB}`, 'dev@example.com', {
    method: 'POST',
    body: { rawJson: collection('Old name', 'https://x.example.com'), name: 'Old name' },
  })
  assert.equal(other.status, 201)
  assert.ok(!other.json.deduplicated)
  assert.notEqual(other.json.collectionId, saved.json.collectionId)
  assert.equal(
    (await call(`/api/collections/${saved.json.id}/revisions?project=${projectB}`, 'dev@example.com')).status,
    404,
    'A history is not visible through B'
  )
  assert.equal(
    (
      await call(`/api/collections?project=${projectA}`, 'dev@example.com', {
        method: 'POST',
        body: { rawJson: collection('X', 'https://x.example.com'), name: 'X', collectionId: other.json.collectionId },
      })
    ).status,
    404,
    'cannot add a revision to a collection of another project'
  )
})

test('provenance is validated and never carries environment values', async () => {
  const post = (extra: Record<string, unknown>) =>
    call(`/api/collections?project=${projectA}`, 'dev@example.com', {
      method: 'POST',
      body: { rawJson: collection('P', `https://p${Math.random()}.example.com`), name: 'P', ...extra },
    })
  assert.equal((await post({ environments: [{ name: 'prod', digest: 'short' }] })).status, 400)
  assert.equal((await post({ environments: [{ name: 'prod', digest: DIGEST, values: [{ key: 'token', value: 'secret' }] }] })).status, 400)
  assert.equal((await post({ environments: 'staging' })).status, 400)
  assert.equal((await post({ source: { kind: 'ftp' } })).status, 400)
  assert.equal((await post({ source: { kind: 'git', path: 'x'.repeat(301) } })).status, 400)
  assert.equal((await post({ source: { kind: 'git', path: 'a\u0000b' } })).status, 400)
  assert.equal((await post({ source: { kind: 'api' }, environments: [{ name: 'dev', digest: DIGEST }] })).status, 201)
})

test('deleting the last revision removes the logical collection', async () => {
  const saved = await call(`/api/collections?project=${projectA}`, 'dev@example.com', {
    method: 'POST',
    body: { rawJson: collection('Gone', 'https://gone.example.com'), name: 'Gone' },
  })
  assert.equal((await call(`/api/collections/${saved.json.id}?project=${projectA}`, 'admin@example.com', { method: 'DELETE' })).status, 200)
  assert.equal((await call(`/api/collections/${saved.json.id}/revisions?project=${projectA}`, 'dev@example.com')).status, 404)
})

test('tags, the latest-only view and decorated pages for the project workspace', async () => {
  const first = await call(`/api/collections?project=${projectA}`, 'dev@example.com', {
    method: 'POST',
    body: { rawJson: collection('Billing v1', 'https://b1.example.com'), name: 'Billing' },
  })
  const second = await call(`/api/collections?project=${projectA}`, 'dev@example.com', {
    method: 'POST',
    body: { rawJson: collection('Billing v2', 'https://b2.example.com'), name: 'Billing', collectionId: first.json.collectionId },
  })
  const other = await call(`/api/collections?project=${projectA}`, 'dev@example.com', {
    method: 'POST',
    body: { rawJson: collection('Search', 'https://s.example.com'), name: 'Search' },
  })
  const tags = (id: string, body: unknown, as = 'dev@example.com') =>
    call(`/api/collections/${id}/tags?project=${projectA}`, as, { method: 'PUT', body })
  assert.equal((await tags(first.json.id, { tags: ['Payments', 'prod', 'payments'] })).status, 200)
  assert.equal((await tags(first.json.id, { tags: ['bad tag'] })).status, 400)
  assert.equal((await tags(first.json.id, { tags: Array.from({ length: 11 }, (_, i) => `t${i}`) })).status, 400)
  assert.equal((await tags('00000000-0000-4000-8000-000000000000', { tags: [] })).status, 404)
  await setMembership(projectA, { type: 'user', subject: 'view@example.com' }, 'viewer', 'test')
  assert.equal((await tags(first.json.id, { tags: ['x'] }, 'view@example.com')).status, 403, 'viewers cannot tag')

  const all = await call(`/api/collections?project=${projectA}&limit=10`, 'dev@example.com')
  assert.equal(all.json.total, 3)
  const latest = await call(`/api/collections?project=${projectA}&latest=true`, 'dev@example.com')
  assert.deepEqual(
    latest.json.collections.map((c: Json) => c.id).sort(),
    [second.json.id, other.json.id].sort(),
    'the superseded revision is hidden'
  )
  const billing = latest.json.collections.find((c: Json) => c.id === second.json.id)
  assert.deepEqual([billing.revision, billing.revisions, billing.tags, billing.importedBy], [2, 2, ['payments', 'prod'], 'dev@example.com'])
  const tagged = await call(`/api/collections?project=${projectA}&tag=PAYMENTS`, 'dev@example.com')
  assert.equal(tagged.json.total, 2, 'the tag belongs to the logical collection, so both revisions match')
  const taggedLatest = await call(`/api/collections?project=${projectA}&tag=payments&latest=true`, 'dev@example.com')
  assert.deepEqual(
    taggedLatest.json.collections.map((c: Json) => c.id),
    [second.json.id]
  )
  assert.equal((await call(`/api/collections?project=${projectA}&tag=nothing`, 'dev@example.com')).json.total, 0)
})

test('two editors of the same revision get one success and one conflict, and a retry keeps both edits', async () => {
  const saved = await call(`/api/collections?project=${projectA}`, 'dev@example.com', {
    method: 'POST',
    body: { rawJson: collection('Race', 'https://r.example.com'), name: 'Race' },
  })
  const q = `?project=${projectA}`
  const opened = await call(`/api/collections/${saved.json.id}${q}`, 'dev@example.com')
  const token = String(opened.json.version)
  assert.equal(opened.etag, `"${token}"`)

  const rename = await call(`/api/collections/${saved.json.id}${q}`, 'dev@example.com', {
    method: 'PATCH',
    body: { name: 'Race renamed' },
    ifMatch: token,
  })
  assert.equal(rename.status, 200)
  const tag = await call(`/api/collections/${saved.json.id}/tags${q}`, 'other@example.com', {
    method: 'PUT',
    body: { tags: ['mine'] },
    ifMatch: token,
  })
  assert.equal(tag.status, 409, 'the second editor still holds the old token')
  assert.equal(tag.json.code, 'conflict')
  assert.equal(tag.json.current.name, 'Race renamed', 'the conflict shows what the other editor saved')
  assert.deepEqual(tag.json.current.tags, [])

  const unchanged = await call(`/api/collections/${saved.json.id}${q}`, 'dev@example.com')
  assert.deepEqual(unchanged.json.tags, [], 'the refused write changed nothing')

  const retry = await call(`/api/collections/${saved.json.id}/tags${q}`, 'other@example.com', {
    method: 'PUT',
    body: { tags: ['mine'] },
    ifMatch: String(tag.json.current.version),
  })
  assert.equal(retry.status, 200)
  const final = await call(`/api/collections/${saved.json.id}${q}`, 'dev@example.com')
  assert.equal((await call(`/api/collections/${saved.json.id}/revisions${q}`, 'dev@example.com')).json.name, 'Race renamed')
  assert.deepEqual(final.json.tags, ['mine'], 'both intentional edits survived')

  assert.equal(
    (await call(`/api/collections/${saved.json.id}${q}`, 'dev@example.com', { method: 'PATCH', body: { name: 'No token' } })).status,
    200,
    'a write without a token stays unconditional'
  )
  assert.equal(
    (await call(`/api/collections/${saved.json.id}${q}`, 'dev@example.com', { method: 'PATCH', body: { name: 'x' }, ifMatch: 'bad token' }))
      .status,
    400
  )
  const listed = await call(`/api/collections?project=${projectA}&q=Race`, 'dev@example.com')
  assert.equal(typeof listed.json.collections[0].version, 'number')
})
