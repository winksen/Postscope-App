import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-gov-'))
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
const { sweepExpired } = await import('../server/exceptionStore')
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
const fp = (n: number) => n.toString(16).padStart(64, '0')
const RULE = 'HARDCODED_PASSWORD'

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

const occ = (n: number) => ({ fingerprint: fp(n), ruleId: RULE, requestId: `req-${n}`, location: 'body' })
async function upload() {
  const first = await call(`/api/collections?project=${project}`, 'dev@example.com', {
    method: 'POST',
    body: { rawJson: collection('Billing', 'https://a.example.com'), name: 'Billing' },
  })
  return first.json as Json
}
const scan = (id: string, occurrences: unknown[]) =>
  call(`/api/collections/${id}/occurrences?project=${project}`, 'dev@example.com', { method: 'POST', body: { occurrences } })
const evidence = async (as = 'view@example.com') => (await call(`/api/projects/${project}/evidence`, as)).json as Json
const request = (workflowIds: string[], as = 'dev@example.com', days = 30) =>
  call(`/api/projects/${project}/exceptions`, as, {
    method: 'POST',
    body: {
      workflowIds,
      justification: 'Compensating control documented in the design review.',
      expires: new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10),
    },
  })
const decide = (id: string, decision: string, as: string, note?: string) =>
  call(`/api/projects/${project}/exceptions/decision`, as, { method: 'POST', body: { id, decision, note } })

test('human closure, browser overrides and bulk edits cannot hide an unaccepted critical occurrence', async () => {
  const record = await upload()
  const seen = (await scan(record.id, [occ(1), occ(2)])).json.occurrences as Json[]
  const [one, two] = seen.map((item) => item.workflowId as string)
  assert.equal((await evidence()).unacceptedCritical.length, 2)

  const status = (workflowId: string, value: string, as = 'dev@example.com') =>
    call(`/api/collections/${record.id}/occurrences/status?project=${project}`, as, { method: 'POST', body: { workflowId, status: value } })
  for (const as of ['dev@example.com', 'rev@example.com', 'admin@example.com']) {
    assert.ok((await status(one, 'verified_resolved', as)).status >= 400, `${as} cannot close a finding the scan still finds`)
    assert.ok((await status(one, 'accepted_risk', as)).status >= 400, `${as} cannot accept a risk without an approved exception`)
  }
  const bulk = await call(`/api/projects/${project}/bulk`, 'admin@example.com', {
    method: 'POST',
    body: { collectionId: record.id, workflowIds: [one, two], action: 'status', status: 'accepted_risk' },
  })
  assert.ok(bulk.status >= 400 || (bulk.json?.results ?? []).every((item: Json) => !item.ok), 'a bulk edit cannot accept risk')
  assert.equal((await evidence()).unacceptedCritical.length, 2, 'nothing was concealed')
})

test('an exception needs an independent approval, covers only what it names, and ends on revoke, expiry or recurrence', async () => {
  const record = await upload()
  const [one, two] = ((await scan(record.id, [occ(1), occ(2)])).json.occurrences as Json[]).map((item) => item.workflowId as string)
  const asked = await request([one])
  assert.equal(asked.status, 201, JSON.stringify(asked.json))
  assert.equal((await decide(asked.json.id, 'approve', 'dev@example.com')).status, 403, 'the requester cannot approve')
  assert.equal((await decide(asked.json.id, 'approve', 'view@example.com')).status, 403)
  assert.equal((await evidence()).unacceptedCritical.length, 2, 'a request alone accepts nothing')

  assert.equal((await decide(asked.json.id, 'approve', 'rev@example.com')).status, 200)
  let now = await evidence()
  assert.deepEqual(
    now.unacceptedCritical.map((item: Json) => item.workflowId),
    [two],
    'only the named occurrence is accepted'
  )
  const entry = now.exceptions.find((item: Json) => item.id === asked.json.id)
  assert.equal(entry.state, 'approved')
  assert.equal(entry.decidedBy, actorId('proxy', 'rev@example.com'))
  assert.equal(now.schema, 'postscope-decision-evidence')

  // Revoking returns it to open and it is reported again.
  assert.equal((await decide(asked.json.id, 'revoke', 'admin@example.com', 'control removed')).status, 200)
  assert.equal((await evidence()).unacceptedCritical.length, 2)

  // Expiry: a later approval lapses on the explicit clock and the occurrence is unaccepted again.
  const second = await request([one])
  await decide(second.json.id, 'approve', 'rev@example.com')
  assert.equal((await evidence()).unacceptedCritical.length, 1)
  assert.equal(sweepExpired(project, Date.now() + 40 * 86_400_000), 1)
  now = await evidence()
  assert.equal(now.unacceptedCritical.length, 2)
  assert.equal(now.exceptions.find((item: Json) => item.id === second.json.id).state, 'expired')
})

test('a scan that stops finding an occurrence closes it, and a recurrence reopens it under the same id', async () => {
  const record = await upload()
  const [one] = ((await scan(record.id, [occ(1)])).json.occurrences as Json[]).map((item) => item.workflowId as string)
  const gone = await scan(record.id, [])
  assert.equal((gone.json.occurrences as Json[])[0].status, 'verified_resolved')
  assert.equal((await evidence()).unacceptedCritical.length, 0)
  const back = (await scan(record.id, [occ(1)])).json.occurrences as Json[]
  assert.equal(back[0].workflowId, one)
  assert.equal(back[0].status, 'open')
  assert.equal((await evidence()).unacceptedCritical.length, 1, 'the recurrence is unaccepted and visible')
})

test('a removed member cannot act, and an approval goes stale when the collection changes', async () => {
  const record = await upload()
  await scan(record.id, [occ(1)])
  assert.equal(
    (
      await request([
        (await call(`/api/collections/${record.id}/occurrences?project=${project}`, 'view@example.com')).json.occurrences[0].workflowId,
      ])
    ).status,
    201
  )
  await removeMembership(project, { type: 'user', subject: 'dev@example.com', actorId: actorId('proxy', 'dev@example.com') })
  assert.equal((await request(['fo1_000000000000000000000000'])).status, 404, 'a revoked member no longer sees the project')
  assert.equal((await call(`/api/projects/${project}/evidence`, 'dev@example.com')).status, 404)

  const review = (decision: string) =>
    call(`/api/collections/${record.id}/reviews?project=${project}`, 'rev@example.com', { method: 'POST', body: { decision } })
  const gate = async () => (await call(`/api/collections/${record.id}/reviews/gate?project=${project}`, 'view@example.com')).json as Json
  await review('approve')
  assert.equal((await gate()).pass, true)
  await call(`/api/collections?project=${project}`, 'rev@example.com', {
    method: 'POST',
    body: { rawJson: collection('Billing', 'https://b.example.com'), name: 'Billing', collectionId: record.collectionId },
  })
  assert.equal((await gate()).pass, false, 'a stale approval cannot pass the gate')
  assert.equal((await evidence('rev@example.com')).reviews.length, 1)
})

test('decision evidence is project scoped, read only and carries no finding evidence', async () => {
  const record = await upload()
  await scan(record.id, [occ(1)])
  const mine = await call(`/api/projects/${project}/evidence`, 'view@example.com')
  assert.equal(mine.status, 200)
  assert.deepEqual(Object.keys(mine.json).sort(), [
    'baselineProposals',
    'exceptions',
    'generatedAt',
    'policyDrafts',
    'policyVersions',
    'projectId',
    'reviews',
    'rotations',
    'schema',
    'unacceptedCritical',
    'version',
  ])
  assert.equal((await call(`/api/projects/${project}/evidence`, 'stranger@example.com')).status, 404)
  assert.equal((await call(`/api/projects/${project}/evidence`, 'admin@example.com', { method: 'POST', body: {} })).status, 405)
})
