import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-occ-'))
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
const fp = (n: number) => n.toString(16).padStart(64, '0')
const RULE = 'MISSING_AUTH'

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
  projectB = (await call('/api/projects', 'admin@example.com', { method: 'POST', body: { name: 'Beta' } })).json.id
  await setMembership(
    projectA,
    { type: 'user', subject: 'dev@example.com', actorId: actorId('proxy', 'dev@example.com') },
    'contributor',
    'test'
  )
  await setMembership(
    projectA,
    { type: 'user', subject: 'view@example.com', actorId: actorId('proxy', 'view@example.com') },
    'viewer',
    'test'
  )
})

async function twoRevisions() {
  const first = await call(`/api/collections?project=${projectA}`, 'dev@example.com', {
    method: 'POST',
    body: { rawJson: collection('Billing', 'https://a.example.com'), name: 'Billing' },
  })
  const second = await call(`/api/collections?project=${projectA}`, 'dev@example.com', {
    method: 'POST',
    body: { rawJson: collection('Billing', 'https://b.example.com'), name: 'Billing', collectionId: first.json.collectionId },
  })
  return { first: first.json, second: second.json }
}
const post = (id: string, occurrences: unknown, as = 'dev@example.com', project = projectA) =>
  call(`/api/collections/${id}/occurrences?project=${project}`, as, { method: 'POST', body: { occurrences } })
const occ = (n: number) => ({ fingerprint: fp(n), ruleId: RULE, requestId: `req-${n}`, location: 'url' })

test('new, recurring, reappearing and resolved occurrences reconcile and keep their ids', async () => {
  const { first, second } = await twoRevisions()
  const one = await post(first.id, [occ(1), occ(2)])
  assert.equal(one.status, 200, JSON.stringify(one.json))
  assert.deepEqual(one.json.summary, { new: 2, recurring: 0, reappeared: 0, resolved: 0 })
  const ids = Object.fromEntries(one.json.occurrences.map((o: Json) => [o.fingerprint, o.workflowId]))
  assert.match(ids[fp(1)], /^fo1_[0-9a-f]{24}$/)

  const two = await post(second.id, [occ(2), occ(3)])
  assert.deepEqual(two.json.summary, { new: 1, recurring: 1, reappeared: 0, resolved: 1 })
  const list = (await call(`/api/collections/${second.id}/occurrences?project=${projectA}`, 'view@example.com')).json.occurrences as Json[]
  const byFp = Object.fromEntries(list.map((o) => [o.fingerprint, o]))
  assert.equal(byFp[fp(2)].workflowId, ids[fp(2)], 'recurring keeps its id')
  assert.equal(byFp[fp(1)].present, false)
  assert.equal(byFp[fp(1)].resolvedRevision, 2)
  assert.equal(byFp[fp(3)].firstRevision, 2)
  assert.equal(byFp[fp(2)].firstRevision, 1)

  const again = await post(second.id, [occ(1), occ(2), occ(3)])
  assert.deepEqual(again.json.summary, { new: 0, recurring: 2, reappeared: 1, resolved: 0 })
  assert.equal(again.json.occurrences.find((o: Json) => o.fingerprint === fp(1)).workflowId, ids[fp(1)], 'reappearing keeps its id')
})

test('an older revision cannot reopen what a later scan resolved', async () => {
  const { first, second } = await twoRevisions()
  assert.equal((await post(second.id, [occ(1)])).status, 200)
  const stale = await post(first.id, [occ(1)])
  assert.equal(stale.status, 409)
})

test('workflow ids are scoped to the project and the collection, and nothing but identifiers is accepted', async () => {
  const { first } = await twoRevisions()
  assert.equal((await post(first.id, [{ fingerprint: 'nope', ruleId: RULE }])).status, 400)
  assert.equal((await post(first.id, [{ fingerprint: fp(1), ruleId: 'NOT_A_RULE' }])).status, 400)
  assert.equal((await post(first.id, 'x')).status, 400)
  const ok = await post(first.id, [{ ...occ(1), preview: 'ghp_secretvalue', value: 'hunter2' }])
  assert.equal(ok.status, 200)
  assert.ok(!JSON.stringify(ok.json).includes('hunter2'))
  assert.ok(!JSON.stringify(ok.json).includes('ghp_'))
})

test('roles and project isolation apply', async () => {
  const { first } = await twoRevisions()
  assert.equal((await post(first.id, [occ(1)], 'view@example.com')).status, 403)
  assert.equal((await post(first.id, [occ(1)], 'stranger@example.com')).status, 404)
  assert.equal((await call(`/api/collections/${first.id}/occurrences?project=${projectA}`, 'stranger@example.com')).status, 404)
  assert.equal((await post(first.id, [occ(1)], 'admin@example.com', projectB)).status, 404, 'another project cannot reach the record')
  assert.equal((await call(`/api/collections/${first.id}/occurrences?project=${projectA}`, 'view@example.com')).status, 200)
})

const setStatus = (id: string, workflowId: string, status: string, as = 'dev@example.com', extra: Record<string, unknown> = {}) =>
  call(`/api/collections/${id}/occurrences/status?project=${projectA}`, as, { method: 'POST', body: { workflowId, status, ...extra } })

test('human status stays apart from scanner presence and only a later scan verifies resolution', async () => {
  const { first, second } = await twoRevisions()
  const one = await post(first.id, [occ(1), occ(2)])
  const wf = (n: number) => one.json.occurrences.find((o: Json) => o.fingerprint === fp(n)).workflowId as string
  assert.equal(one.json.occurrences[0].status, 'open')

  const progress = await setStatus(first.id, wf(1), 'in_progress', 'dev@example.com', { note: 'looking at it' })
  assert.equal(progress.status, 200, JSON.stringify(progress.json))
  assert.equal(progress.json.occurrence.status, 'in_progress')
  assert.equal(progress.json.history.length, 1)
  assert.equal((await setStatus(first.id, wf(1), 'verified_resolved')).status, 400, 'a person cannot verify')
  assert.equal((await setStatus(first.id, wf(2), 'accepted_risk')).status, 200)

  const listed = (await call(`/api/collections/${first.id}/occurrences?project=${projectA}`, 'view@example.com')).json
  assert.equal(listed.counts.present, 2, 'in progress and accepted risk still count')
  assert.deepEqual([listed.counts.byStatus.in_progress, listed.counts.byStatus.accepted_risk], [1, 1])

  const scan = await post(second.id, [occ(2)])
  const byFp = Object.fromEntries(scan.json.occurrences.map((o: Json) => [o.fingerprint, o]))
  assert.equal(byFp[fp(1)].status, 'verified_resolved')
  assert.equal(byFp[fp(1)].present, false)
  assert.equal(byFp[fp(2)].status, 'accepted_risk', 'still found, so still accepted')

  const back = await post(second.id, [occ(1), occ(2)])
  const reopened = back.json.occurrences.find((o: Json) => o.fingerprint === fp(1))
  assert.equal(reopened.status, 'open')
  assert.equal(reopened.workflowId, wf(1), 'the same tracked occurrence reopens')
  const history = (await setStatus(second.id, wf(1), 'in_progress')).json.history
  assert.deepEqual(
    history.map((h: Json) => [h.from, h.to, h.by === 'scan' ? 'scan' : 'person']),
    [
      ['open', 'in_progress', 'person'],
      ['in_progress', 'verified_resolved', 'scan'],
      ['verified_resolved', 'open', 'scan'],
      ['open', 'in_progress', 'person'],
    ]
  )
})

test('status changes are role checked and guard against concurrent edits', async () => {
  const { first } = await twoRevisions()
  const id = (await post(first.id, [occ(1)])).json.occurrences[0].workflowId as string
  assert.equal((await setStatus(first.id, id, 'in_progress', 'view@example.com')).status, 403)
  assert.equal((await setStatus(first.id, id, 'in_progress', 'stranger@example.com')).status, 404)
  assert.equal((await setStatus(first.id, 'fo1_nope', 'in_progress')).status, 404)
  assert.equal((await setStatus(first.id, id, 'bogus')).status, 400)
  assert.equal((await setStatus(first.id, id, 'in_progress', 'dev@example.com', { expectedStatus: 'open' })).status, 200)
  assert.equal((await setStatus(first.id, id, 'accepted_risk', 'dev@example.com', { expectedStatus: 'open' })).status, 409)
})
