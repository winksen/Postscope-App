import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import type { ListPage, ListQuery, ListSort } from '../server/libraryStore'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-page-'))
const distDir = path.join(tmpRoot, 'dist')
fs.mkdirSync(distDir, { recursive: true })
fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>PostScope</title>')
Object.assign(process.env, {
  LOGGING_MODE: 'hybrid',
  DATA_DIR: path.join(tmpRoot, 'data'),
  RATE_LIMIT_WRITES_PER_MIN: '10000',
  RATE_LIMIT_READS_PER_MIN: '10000',
  LOG_LEVEL: 'error',
})

const store = await import('../server/libraryStore')
const { createRequestHandler } = await import('../server/requestPipeline')
const { rateLimiter } = await import('../server/security')

const PROJECT_A = 'prj_00000000000000a1'
const PROJECT_B = 'prj_00000000000000b2'
const raw = (name: string) =>
  JSON.stringify({ info: { name }, item: [{ name: 'A', request: { url: `https://${name.replace(/\W/g, '')}.example.com` } }] })

async function add(project: string | null, name: string) {
  return store.withLibraryScope(project, () => store.saveCollection(raw(name), name))
}
async function walk(project: string | null, query: Omit<ListQuery, 'cursor'>, between?: (page: number) => Promise<void>) {
  const seen: string[] = []
  let cursor: string | null = null
  let page = 0
  do {
    const result: ListPage = await store.withLibraryScope(project, () => store.listCollectionsPage({ ...query, cursor }))
    seen.push(...result.items.map((item) => item.name))
    cursor = result.nextCursor
    page += 1
    if (cursor && between) await between(page)
  } while (cursor)
  return seen
}

let server: http.Server
let port = 0
before(async () => {
  const handle = createRequestHandler({ mode: 'production', distDir })
  server = http.createServer((req, res) => void handle(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})
beforeEach(() => {
  rateLimiter.sweep(Date.now() + 3_600_000)
  store.resetLibraryCache()
  fs.rmSync(path.join(tmpRoot, 'data'), { recursive: true, force: true })
})

test('paging in every sort covers each record exactly once', async () => {
  const names = Array.from({ length: 23 }, (_, i) => `Item ${String(i).padStart(2, '0')}`)
  for (const name of names) await add(PROJECT_A, name)
  for (const sort of ['saved', 'name', 'size'] as const)
    for (const order of ['asc', 'desc'] as const) {
      const seen = await walk(PROJECT_A, { sort, order, limit: 5 })
      assert.equal(seen.length, 23, `${sort} ${order}`)
      assert.deepEqual([...seen].sort(), [...names].sort(), `${sort} ${order}`)
    }
  assert.deepEqual(await walk(PROJECT_A, { sort: 'name', order: 'asc', limit: 7 }), names)
  assert.deepEqual(await walk(PROJECT_A, { sort: 'name', order: 'desc', limit: 7 }), [...names].reverse())
})

test('inserts and deletions between pages never skip or repeat a record that stays', async () => {
  const names = Array.from({ length: 20 }, (_, i) => `Doc ${String(i).padStart(2, '0')}`)
  const ids = new Map<string, string>()
  for (const name of names) ids.set(name, (await add(PROJECT_A, name)).id)
  const removed = new Set<string>()
  const seen = await walk(PROJECT_A, { sort: 'name', order: 'asc', limit: 4 }, async (page) => {
    if (page === 1) {
      // Delete the record the cursor points at, and one before and one after it; insert early and late names.
      for (const name of ['Doc 03', 'Doc 02', 'Doc 06']) {
        await store.withLibraryScope(PROJECT_A, () => store.deleteCollection(ids.get(name) as string))
        removed.add(name)
      }
      await add(PROJECT_A, 'Doc 00a')
      await add(PROJECT_A, 'Doc 19z')
    }
  })
  assert.equal(new Set(seen).size, seen.length, 'no record twice')
  for (const name of names.filter((n) => !removed.has(n) && n > 'Doc 03')) assert.ok(seen.includes(name), `${name} was not skipped`)
  assert.ok(seen.includes('Doc 19z'), 'a record added ahead of the cursor is shown')
  assert.ok(!seen.includes('Doc 00a'), 'a record added behind the cursor is not shown retroactively')
})

test('search filters inside the scope and totals never count other projects', async () => {
  for (const name of ['Billing API', 'Billing admin', 'Search']) await add(PROJECT_A, name)
  for (const name of ['Billing secret one', 'Billing secret two']) await add(PROJECT_B, name)
  const a = await store.withLibraryScope(PROJECT_A, () => store.listCollectionsPage({ q: 'BILLING', sort: 'name', order: 'asc' }))
  assert.deepEqual(
    a.items.map((i) => i.name),
    ['Billing admin', 'Billing API']
  )
  assert.equal(a.total, 2)
  const none = await store.withLibraryScope(PROJECT_A, () => store.listCollectionsPage({ q: 'secret' }))
  assert.equal(none.total, 0)
  assert.equal((await store.withLibraryScope(PROJECT_B, () => store.listCollectionsPage({}))).total, 2)
})

test('limits are clamped and bad cursors or sorts are rejected', async () => {
  for (let i = 0; i < 3; i += 1) await add(PROJECT_A, `Clamp ${i}`)
  const page = await store.withLibraryScope(PROJECT_A, () => store.listCollectionsPage({ limit: 100000 }))
  assert.equal(page.items.length, 3)
  assert.equal(
    (await store.withLibraryScope(PROJECT_A, () => store.listCollectionsPage({ limit: 0 }))).items.length,
    3,
    'zero falls back to the default'
  )
  assert.equal((await store.withLibraryScope(PROJECT_A, () => store.listCollectionsPage({ limit: 1 }))).items.length, 1)
  await assert.rejects(
    store.withLibraryScope(PROJECT_A, () => store.listCollectionsPage({ cursor: 'not-a-cursor' })),
    /Invalid cursor/
  )
  const first = await store.withLibraryScope(PROJECT_A, () => store.listCollectionsPage({ limit: 1, sort: 'name' }))
  await assert.rejects(
    store.withLibraryScope(PROJECT_A, () => store.listCollectionsPage({ cursor: first.nextCursor, sort: 'size' })),
    /Invalid cursor/,
    'a cursor belongs to its sort'
  )
  await assert.rejects(
    store.withLibraryScope(PROJECT_A, () => store.listCollectionsPage({ sort: 'bogus' as ListSort })),
    /Invalid sort/
  )
})

function get(pathname: string) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; json: Record<string, unknown> }>((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: pathname }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
        )
      })
      .on('error', reject)
  })
}

test('the endpoint pages when asked and keeps the old list, marked deprecated, for compatibility', async () => {
  for (let i = 0; i < 6; i += 1) await add(null, `Legacy ${i}`)
  const paged = await get('/api/collections?limit=4&sort=name&order=asc')
  assert.equal(paged.status, 200)
  assert.equal((paged.json.collections as unknown[]).length, 4)
  assert.equal(paged.json.total, 6)
  assert.ok(paged.json.nextCursor)
  assert.equal(paged.headers.deprecation, undefined)
  const next = await get(`/api/collections?limit=4&sort=name&order=asc&cursor=${paged.json.nextCursor}`)
  assert.equal((next.json.collections as unknown[]).length, 2)
  assert.equal(next.json.nextCursor, null)
  assert.equal((await get('/api/collections?cursor=junk')).status, 400)
  const legacy = await get('/api/collections')
  assert.equal((legacy.json.collections as unknown[]).length, 6)
  assert.equal(legacy.headers.deprecation, 'true')
  assert.match(String(legacy.headers.link), /successor-version/)
})
