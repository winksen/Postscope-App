import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-ready-'))
const data = path.join(tmpRoot, 'data')
const distDir = path.join(tmpRoot, 'dist')
fs.mkdirSync(distDir, { recursive: true })
fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>PostScope</title>')
Object.assign(process.env, {
  LOGGING_MODE: 'hybrid',
  DATA_DIR: data,
  APP_VERSION: '9.9.9',
  RATE_LIMIT_WRITES_PER_MIN: '1000',
  RATE_LIMIT_READS_PER_MIN: '10000',
  LOG_LEVEL: 'error',
})

const { createRequestHandler } = await import('../server/requestPipeline')
const { readiness, resetReadinessCache, CHECK_TIMEOUT_MS } = await import('../server/readiness')
const { resetLibraryCache, saveCollection, LibraryError } = await import('../server/libraryStore')
const { resetProjectStore } = await import('../server/projectStore')

let server: http.Server
let port = 0
const get = (pathname: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: pathname }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
      })
      .on('error', reject)
  })
const collection = JSON.stringify({ info: { name: 'Ready' }, item: [{ name: 'A', request: { url: 'https://ready.example.com' } }] })
const ENV_KEYS = ['LIBRARY_ENCRYPTION_KEY', 'STORAGE_MIN_FREE_MB', 'LIBRARY_AUDIT_LOG']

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
  for (const key of ENV_KEYS) delete process.env[key]
  resetProjectStore()
  resetLibraryCache()
  resetReadinessCache()
  fs.rmSync(data, { recursive: true, force: true })
})

test('a healthy process is live and ready, and the public answer carries no settings', async () => {
  const live = await get('/api/health')
  assert.equal(live.status, 200)
  assert.equal('storage' in JSON.parse(live.body), false, 'liveness does no storage work')
  const ready = await get('/api/ready')
  assert.equal(ready.status, 200)
  const body = JSON.parse(ready.body)
  assert.equal(body.status, 'ready')
  assert.deepEqual(Object.keys(body.checks).sort(), ['audit', 'capacity', 'encryption', 'schema', 'storage'])
  assert.equal(ready.body.includes(data), false, 'no paths')
  assert.equal((await get('/api/ready')).status, 200)
})

test('an invalid key makes a live process not ready, without revealing the setting', async () => {
  process.env.LIBRARY_ENCRYPTION_KEY = 'definitely-not-a-key'
  resetReadinessCache()
  assert.equal((await get('/api/health')).status, 200, 'still alive')
  const ready = await get('/api/ready')
  assert.equal(ready.status, 503)
  const body = JSON.parse(ready.body)
  assert.deepEqual(body.checks.encryption, { status: 'fail', reason: 'key_invalid' })
  assert.equal(ready.body.includes('definitely-not-a-key'), false)

  process.env.LIBRARY_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex')
  resetReadinessCache()
  const good = JSON.parse((await get('/api/ready')).body)
  assert.equal(good.checks.encryption.status, 'ok')
  assert.equal(good.status, 'ready')
})

test('a volume that cannot be written makes it not ready, for the library and for the audit trail', async () => {
  fs.mkdirSync(data, { recursive: true })
  fs.writeFileSync(path.join(data, 'library'), 'a file where the library folder should be')
  resetReadinessCache()
  const library = await readiness({ fresh: true })
  assert.equal(library.ready, false)
  assert.deepEqual(library.checks.storage, { status: 'fail', reason: 'read_only' })

  fs.rmSync(path.join(data, 'library'))
  fs.rmSync(path.join(data, 'audit'), { recursive: true, force: true })
  fs.writeFileSync(path.join(data, 'audit'), 'a file where the audit folder should be')
  const audit = await readiness({ fresh: true })
  assert.deepEqual(audit.checks.audit, { status: 'fail', reason: 'read_only' })
  assert.equal(audit.checks.storage.status, 'ok')

  process.env.LIBRARY_AUDIT_LOG = 'false'
  assert.equal((await readiness({ fresh: true })).checks.audit.status, 'skipped')
})

test('low disk space reports not ready and saves explain why', async () => {
  process.env.STORAGE_MIN_FREE_MB = '100000000'
  const report = await readiness({ fresh: true })
  assert.deepEqual(report.checks.capacity, { status: 'fail', reason: 'low_space' })
  await assert.rejects(saveCollection(collection, 'Ready'), (error: unknown) => {
    assert.ok(error instanceof LibraryError)
    assert.equal(error.status, 507)
    assert.match(error.message, /out of disk space/)
    return true
  })
  process.env.STORAGE_MIN_FREE_MB = '1'
  assert.equal((await readiness({ fresh: true })).checks.capacity.status, 'ok')
  assert.ok((await saveCollection(collection, 'Ready')).id)
})

test('a metadata database from a newer schema is not ready', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  fs.mkdirSync(path.join(data, 'team'), { recursive: true })
  const db = new DatabaseSync(path.join(data, 'team', 'postscope.db'))
  db.exec('PRAGMA user_version = 999')
  db.close()
  assert.deepEqual((await readiness({ fresh: true })).checks.schema, { status: 'fail', reason: 'schema_newer' })
  fs.writeFileSync(path.join(data, 'team', 'postscope.db'), 'not a database file at all, long enough to be read')
  assert.equal((await readiness({ fresh: true })).checks.schema.reason, 'schema_unreadable')
})

test('probes are bounded: a stuck check times out, and concurrent calls share one run', async () => {
  const started = Date.now()
  const stuck = await readiness({ fresh: true, timeoutMs: 50, checks: { storage: () => new Promise(() => undefined) } })
  assert.deepEqual(stuck.checks.storage, { status: 'fail', reason: 'timeout' })
  assert.equal(stuck.ready, false)
  assert.ok(Date.now() - started < 1500)
  assert.ok(CHECK_TIMEOUT_MS <= 5000)

  let runs = 0
  const counting = async () => {
    runs += 1
    return { status: 'ok' as const }
  }
  resetReadinessCache()
  await Promise.all(Array.from({ length: 20 }, () => readiness({ checks: { storage: counting } })))
  await readiness({ checks: { storage: counting } })
  assert.equal(runs, 1, 'twenty concurrent probes and one more inside the cache window ran the check once')
})

test('a write failure from the volume becomes a message people can act on', async () => {
  fs.mkdirSync(data, { recursive: true })
  const real = fs.promises.writeFile
  const failWith = (code: string) => {
    fs.promises.writeFile = (async () => {
      throw Object.assign(new Error('boom'), { code })
    }) as typeof fs.promises.writeFile
  }
  try {
    failWith('ENOSPC')
    await assert.rejects(saveCollection(collection, 'One'), { status: 507 })
    failWith('EROFS')
    await assert.rejects(saveCollection(collection, 'Two'), (error: unknown) => {
      assert.ok(error instanceof LibraryError)
      assert.equal(error.status, 503)
      assert.match(error.message, /read-only/)
      return true
    })
  } finally {
    fs.promises.writeFile = real
  }
})
