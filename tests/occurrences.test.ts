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
const { resetProjectStore, setMembership, removeMembership } = await import('../server/projectStore')
const { resetLibraryCache } = await import('../server/libraryStore')
const { actorId } = await import('../server/identity')
const { sweepExpired, exceptionNotices } = await import('../server/exceptionStore')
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

/** Accepts the risk the legitimate way: a contributor requests an exception, an administrator approves it. */
async function accept(workflowIds: string[]) {
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10)
  const created = await call(`/api/projects/${projectA}/exceptions`, 'dev@example.com', {
    method: 'POST',
    body: { workflowIds, justification: 'Compensating control documented in the design review.', expires: future },
  })
  assert.equal(created.status, 201, JSON.stringify(created.json))
  const decided = await call(`/api/projects/${projectA}/exceptions/decision`, 'admin@example.com', {
    method: 'POST',
    body: { id: created.json.id, decision: 'approve' },
  })
  assert.equal(decided.status, 200, JSON.stringify(decided.json))
  return created.json.id as string
}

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
  await accept([wf(2)])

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
  assert.equal((await setStatus(first.id, id, 'in_progress', 'dev@example.com', { expectedStatus: 'open' })).status, 409)
})

const assign = (id: string, workflowId: string, body: Record<string, unknown>, as = 'dev@example.com') =>
  call(`/api/collections/${id}/occurrences/owner?project=${projectA}`, as, { method: 'POST', body: { workflowId, ...body } })

test('owners must be project members, due dates are validated and every reassignment is kept', async () => {
  const { first } = await twoRevisions()
  const wf = (await post(first.id, [occ(1), occ(2)])).json.occurrences[0].workflowId as string

  assert.equal((await assign(first.id, wf, { owner: { subject: 'nobody@example.com' } })).status, 400, 'not a member')
  assert.equal((await assign(first.id, wf, { owner: { subject: 'dev@example.com' }, dueDate: '2026-02-30' })).status, 400)
  assert.equal((await assign(first.id, wf, { owner: { subject: 'dev@example.com' }, dueDate: 'soon' })).status, 400)
  assert.equal((await assign(first.id, wf, { owner: { subject: 'dev@example.com' } }, 'view@example.com')).status, 403)

  const one = await assign(first.id, wf, { owner: { subject: 'dev@example.com' }, dueDate: '2099-01-31', reason: 'payments owner' })
  assert.equal(one.status, 200, JSON.stringify(one.json))
  assert.deepEqual(one.json.occurrence.owner, { type: 'user', subject: 'dev@example.com' })
  const two = await assign(first.id, wf, { owner: { subject: 'view@example.com' } })
  assert.equal(two.json.occurrence.dueDate, '2099-01-31', 'the due date is kept when only the owner changes')
  const cleared = await assign(first.id, wf, { owner: null, dueDate: null })
  assert.equal(cleared.json.occurrence.owner, undefined)
  assert.deepEqual(
    cleared.json.history.map((h: Json) => [h.owner?.subject ?? null, h.dueDate ?? null]),
    [
      ['dev@example.com', '2099-01-31'],
      ['view@example.com', '2099-01-31'],
      [null, null],
    ]
  )
})

test('an owner finds their work, and a removed member leaves an explicit unassigned state', async () => {
  const { first } = await twoRevisions()
  const items = (await post(first.id, [occ(1), occ(2)])).json.occurrences as Json[]
  await assign(first.id, items[0].workflowId, { owner: { subject: 'dev@example.com' }, dueDate: '2000-01-01' })
  await assign(first.id, items[1].workflowId, { owner: { subject: 'view@example.com' } })

  const mine = (await call(`/api/projects/${projectA}/assigned?owner=me`, 'dev@example.com')).json.items as Json[]
  assert.equal(mine.length, 1)
  assert.equal(mine[0].workflowId, items[0].workflowId)
  assert.equal(mine[0].overdue, true)
  assert.equal(mine[0].collectionName, 'Billing')
  assert.equal((await call(`/api/projects/${projectA}/assigned?owner=view@example.com`, 'dev@example.com')).status, 403)
  assert.equal((await call(`/api/projects/${projectA}/assigned?owner=view@example.com`, 'admin@example.com')).json.items.length, 1)
  assert.equal((await call(`/api/projects/${projectA}/assigned`, 'stranger@example.com')).status, 404)

  assert.equal(await removeMembership(projectA, { type: 'user', subject: 'view@example.com' }), true)
  const listed = (await call(`/api/collections/${first.id}/occurrences?project=${projectA}`, 'dev@example.com')).json.occurrences as Json[]
  const orphan = listed.find((o) => o.workflowId === items[1].workflowId)
  assert.equal(orphan.ownerState, 'unassigned')
  assert.equal(orphan.owner.subject, 'view@example.com', 'the previous owner stays visible')
  assert.equal(listed.find((o) => o.workflowId === items[0].workflowId).ownerState, 'active')
})

test('ownership rules preview exactly what changes, apply only to unowned or rule-owned findings, and need an administrator', async () => {
  const { first } = await twoRevisions()
  await setMembership(projectA, { type: 'group', group: 'billing' }, 'contributor', 'test')
  await setMembership(projectA, { type: 'group', group: 'payments' }, 'contributor', 'test')
  const seen = [
    { ...occ(1), path: ['Billing', 'Refunds', 'Create'] },
    { ...occ(2), path: ['Billing', 'Invoices', 'List'] },
    { ...occ(3), path: ['Elsewhere', 'Ping'] },
  ]
  const items = (await post(first.id, seen)).json.occurrences as Json[]
  const wf = (n: number) => items.find((o) => o.fingerprint === fp(n)).workflowId as string
  const rules = [
    { id: 'billing', collection: 'Billing', owner: { group: 'billing' } },
    { id: 'refunds', collection: 'Billing', folder: 'Refunds', owner: { group: 'payments' } },
  ]
  assert.equal((await call(`/api/projects/${projectA}/ownership`, 'dev@example.com', { method: 'PUT', body: { rules } })).status, 403)
  assert.equal(
    (await call(`/api/projects/${projectA}/ownership`, 'admin@example.com', { method: 'PUT', body: { rules: [{ id: 'bad' }] } })).status,
    400
  )
  const saved = await call(`/api/projects/${projectA}/ownership`, 'admin@example.com', { method: 'PUT', body: { rules }, ifMatch: '0' })
  assert.equal(saved.status, 200)
  assert.equal(
    (await call(`/api/projects/${projectA}/ownership`, 'admin@example.com', { method: 'PUT', body: { rules }, ifMatch: '0' })).status,
    409
  )

  const manual = await assign(first.id, wf(2), { owner: { subject: 'dev@example.com' } })
  assert.equal(manual.status, 200)
  const preview = (await call(`/api/projects/${projectA}/ownership/preview`, 'view@example.com', { method: 'POST', body: {} })).json
  assert.deepEqual(
    preview.changes.map((c: Json) => [c.workflowId, c.rule]),
    [[wf(1), 'refunds']]
  )
  assert.equal(preview.keptManual, 1)
  assert.deepEqual(preview.unmatched, [wf(3)])

  assert.equal((await call(`/api/projects/${projectA}/ownership/apply`, 'dev@example.com', { method: 'POST', body: {} })).status, 403)
  const applied = (await call(`/api/projects/${projectA}/ownership/apply`, 'admin@example.com', { method: 'POST', body: {} })).json
  assert.equal(applied.changes.length, 1)
  const after = (await call(`/api/collections/${first.id}/occurrences?project=${projectA}`, 'dev@example.com')).json.occurrences as Json[]
  assert.deepEqual(after.find((o) => o.workflowId === wf(1)).owner, { type: 'group', group: 'payments' })
  assert.equal(after.find((o) => o.workflowId === wf(1)).ownerSource, 'rule')
  assert.equal(after.find((o) => o.workflowId === wf(2)).owner.subject, 'dev@example.com', 'a manual owner stays')
  assert.equal(after.find((o) => o.workflowId === wf(3)).owner, undefined)
  assert.equal(
    (await call(`/api/projects/${projectA}/ownership/preview`, 'view@example.com', { method: 'POST', body: {} })).json.changes.length,
    0,
    'nothing left to change'
  )
})

test('the inbox shows new, unowned and overdue findings, saved views reproduce the same authorized query', async () => {
  const { first, second } = await twoRevisions()
  await post(first.id, [occ(1), occ(2)])
  const scan = (await post(second.id, [occ(2), occ(3), occ(4)])).json.occurrences as Json[]
  const wf = (n: number) => scan.find((o) => o.fingerprint === fp(n)).workflowId as string
  await assign(second.id, wf(2), { owner: { subject: 'dev@example.com' }, dueDate: '2000-01-01' })
  await accept([wf(4)])
  const inbox = (query: string, as = 'dev@example.com', project = projectA) => call(`/api/projects/${project}/inbox?${query}`, as)

  const all = (await inbox('')).json
  assert.equal(all.total, 3, 'resolved occurrences are not in the default inbox')
  const fresh = (await inbox('preset=new')).json
  assert.deepEqual(fresh.items.map((i: Json) => i.workflowId).sort(), [wf(3), wf(4)].sort())
  assert.equal((await inbox('preset=unowned')).json.total, 2)
  const overdue = (await inbox('preset=overdue')).json
  assert.deepEqual(
    overdue.items.map((i: Json) => i.workflowId),
    [wf(2)]
  )
  assert.equal(overdue.items[0].collectionName, 'Billing')
  assert.equal((await inbox('owner=me')).json.total, 1)
  assert.equal((await inbox('owner=none')).json.total, 2)
  assert.equal((await inbox('status=accepted_risk')).json.total, 1)
  assert.equal((await inbox('status=verified_resolved')).json.total, 0, 'only present occurrences are listed')
  assert.equal((await inbox('severity=info,warning,critical&limit=1')).json.items.length, 1)
  assert.equal((await inbox('status=bogus')).status, 400)

  const saved = await call(`/api/projects/${projectA}/views`, 'dev@example.com', {
    method: 'POST',
    body: { name: 'Mine', query: { owner: 'me' } },
  })
  assert.equal(saved.status, 201)
  assert.equal(
    (await call(`/api/projects/${projectA}/views`, 'dev@example.com', { method: 'POST', body: { name: 'Team', query: {}, shared: true } }))
      .status,
    403
  )
  const shared = await call(`/api/projects/${projectA}/views`, 'admin@example.com', {
    method: 'POST',
    body: { name: 'Overdue', query: { preset: 'overdue' }, shared: true },
  })
  assert.equal(shared.status, 201)
  assert.deepEqual(
    (await call(`/api/projects/${projectA}/views`, 'view@example.com')).json.views.map((v: Json) => v.name),
    ['Overdue'],
    'others see only shared views'
  )
  const opened = (await inbox(`view=${saved.json.id}`)).json
  assert.equal(opened.total, 1)
  assert.equal((await inbox(`view=${saved.json.id}`, 'view@example.com')).status, 404, 'a personal view is private')
  assert.equal((await inbox(`view=${shared.json.id}`, 'view@example.com')).json.total, 1, 'the shared view gives the same project data')
  assert.equal((await inbox('', 'stranger@example.com')).status, 404)
  assert.equal((await inbox('', 'other@example.com')).status, 404, 'another project member sees nothing')

  const stale = await call(`/api/projects/${projectA}/views`, 'dev@example.com', {
    method: 'POST',
    body: { name: 'Gone', query: { owner: { subject: 'left@example.com' } } },
  })
  const recovered = (await inbox(`view=${stale.json.id}`)).json
  assert.equal(recovered.empty, true)
  assert.match(recovered.stale[0], /no longer a member/)
  assert.match(recovered.hint, /no longer exist/)
  assert.equal((await call(`/api/projects/${projectA}/views?id=${saved.json.id}`, 'admin@example.com', { method: 'DELETE' })).status, 200)
  assert.equal((await call(`/api/projects/${projectA}/views?id=${shared.json.id}`, 'dev@example.com', { method: 'DELETE' })).status, 403)
})

const bulk = (body: Record<string, unknown>, as = 'dev@example.com', project = projectA) =>
  call(`/api/projects/${project}/bulk`, as, { method: 'POST', body })

test('bulk triage previews, applies per finding and reports partial failures with a retry list', async () => {
  const { first } = await twoRevisions()
  const items = (await post(first.id, [occ(1), occ(2), occ(3), occ(4)])).json.occurrences as Json[]
  const ids = items.map((o) => o.workflowId as string)
  await accept([ids[1]])

  const action = { type: 'status', status: 'in_progress' }
  const preview = await bulk({ action, targets: ids.map((workflowId) => ({ workflowId })), dryRun: true })
  assert.equal(preview.status, 200, JSON.stringify(preview.json))
  assert.equal(preview.json.applied, 0)
  assert.equal(preview.json.scope.count, 4)
  assert.equal(
    (await call(`/api/collections/${first.id}/occurrences?project=${projectA}`, 'dev@example.com')).json.counts.byStatus.in_progress,
    0,
    'a preview changes nothing'
  )

  // One finding changes after the person selected it; one is a stranger's workflow id; one is a viewer-forbidden change below.
  await accept([ids[2]])
  const outcome = await bulk({
    action,
    targets: [
      { workflowId: ids[0], expectStatus: 'open' },
      { workflowId: ids[2], expectStatus: 'open' },
      { workflowId: ids[3], expectStatus: 'open' },
      { workflowId: 'fo1_' + 'a'.repeat(24) },
    ],
  })
  assert.equal(outcome.status, 200)
  assert.equal(outcome.json.applied, 2)
  assert.equal(outcome.json.failed, 2)
  const byId = Object.fromEntries(outcome.json.results.map((r: Json) => [r.workflowId, r]))
  assert.equal(byId[ids[0]].ok, true)
  assert.match(byId[ids[2]].reason, /changed since you selected it \(now accepted_risk\)/)
  assert.match(byId['fo1_' + 'a'.repeat(24)].reason, /not found/)
  assert.deepEqual(outcome.json.retry.map((t: Json) => t.workflowId).sort(), [ids[2], 'fo1_' + 'a'.repeat(24)].sort())

  // Bulk owner change by query; the owner must be a member.
  assert.equal(
    (await bulk({ action: { type: 'owner', owner: { subject: 'nobody@example.com' } }, targets: [{ workflowId: ids[0] }] })).status,
    400
  )
  const owned = await bulk({
    action: { type: 'owner', owner: { subject: 'dev@example.com' }, dueDate: '2099-05-05' },
    query: { status: ['open', 'in_progress'] },
  })
  assert.equal(owned.status, 200, JSON.stringify(owned.json))
  assert.equal(owned.json.scope.mode, 'query')
  assert.equal(owned.json.applied, 2)
  assert.equal((await call(`/api/projects/${projectA}/inbox?owner=me`, 'dev@example.com')).json.total, 2)
})

test('bulk triage checks the role, the project and the size', async () => {
  const { first } = await twoRevisions()
  const ids = ((await post(first.id, [occ(1)])).json.occurrences as Json[]).map((o) => o.workflowId as string)
  const action = { type: 'status', status: 'in_progress' }
  assert.equal((await bulk({ action, targets: [{ workflowId: ids[0] }] }, 'view@example.com')).status, 403)
  assert.equal(
    (await bulk({ action, targets: [{ workflowId: ids[0] }], dryRun: true }, 'view@example.com')).status,
    200,
    'a viewer may preview'
  )
  assert.equal((await bulk({ action, targets: [{ workflowId: ids[0] }] }, 'stranger@example.com')).status, 404)
  const other = await bulk({ action, targets: [{ workflowId: ids[0] }] }, 'admin@example.com', projectB)
  assert.equal(other.json.results[0].ok, false, 'another project cannot reach the finding')
  assert.equal((await bulk({ action: { type: 'status', status: 'verified_resolved' }, targets: [{ workflowId: ids[0] }] })).status, 400)
  assert.equal(
    (await bulk({ action, targets: Array.from({ length: 201 }, (_, i) => ({ workflowId: 'fo1_' + i.toString(16).padStart(24, '0') })) }))
      .status,
    400
  )
  assert.equal((await bulk({ action, targets: [] })).status, 400)
})

test('notes and tracker links are sanitized, attributed and removable only by their author or an administrator', async () => {
  const { first } = await twoRevisions()
  const wf = (await post(first.id, [occ(1)])).json.occurrences[0].workflowId as string
  const note = (body: Record<string, unknown>, as = 'dev@example.com') =>
    call(`/api/collections/${first.id}/occurrences/notes?project=${projectA}`, as, { method: 'POST', body: { workflowId: wf, ...body } })

  assert.equal((await note({ text: '<script>alert(1)</script>' })).status, 400)
  assert.equal((await note({ kind: 'reference', url: 'http://tracker.example.com/1' })).status, 400)
  assert.equal((await note({ text: 'fine' }, 'view@example.com')).status, 403)
  const token = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
  const saved = await note({ kind: 'rationale', text: `Token ${token} was rotated` })
  assert.equal(saved.status, 201, JSON.stringify(saved.json))
  assert.equal(saved.json.redacted, 1)
  assert.ok(!JSON.stringify(saved.json).includes(token))
  const link = await note({ kind: 'reference', url: 'https://tracker.example.com/PAY-7?auth=abc', label: 'PAY-7' })
  assert.equal(link.json.url, 'https://tracker.example.com/PAY-7')
  assert.equal(link.json.strippedLink, true)

  const listed = (await call(`/api/collections/${first.id}/occurrences/notes?project=${projectA}&workflowId=${wf}`, 'view@example.com'))
    .json.notes as Json[]
  assert.deepEqual(
    listed.map((n) => [n.kind, n.author === actorId('proxy', 'dev@example.com')]),
    [
      ['rationale', true],
      ['reference', true],
    ]
  )
  assert.ok(!JSON.stringify(listed).includes(token))

  const remove = (id: string, as: string) =>
    call(`/api/collections/${first.id}/occurrences/notes?project=${projectA}`, as, { method: 'POST', body: { workflowId: wf, remove: id } })
  assert.equal((await remove(listed[0].id, 'view@example.com')).status, 403)
  assert.equal((await remove(listed[0].id, 'dev@example.com')).status, 200)
  assert.equal((await remove(listed[1].id, 'admin@example.com')).status, 200)
  assert.equal(
    (await call(`/api/collections/${first.id}/occurrences/notes?project=${projectA}&workflowId=${wf}`, 'dev@example.com')).json.notes
      .length,
    0
  )
  assert.equal(
    (await call(`/api/collections/${first.id}/occurrences/notes?project=${projectA}&workflowId=fo1_nope`, 'dev@example.com')).status,
    404
  )
})

test('the timeline reconstructs how a finding reached its state and separates scans from decisions', async () => {
  const { first, second } = await twoRevisions()
  const wf = (await post(first.id, [occ(1)])).json.occurrences[0].workflowId as string
  await assign(first.id, wf, { owner: { subject: 'dev@example.com' }, dueDate: '2099-01-01' })
  await setStatus(first.id, wf, 'in_progress', 'dev@example.com', { note: 'started' })
  const token = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
  await call(`/api/collections/${first.id}/occurrences/notes?project=${projectA}`, 'dev@example.com', {
    method: 'POST',
    body: { workflowId: wf, kind: 'rationale', text: `rotated ${token}` },
  })
  await post(second.id, [])
  await post(second.id, [occ(1)])
  const timeline = (
    await call(`/api/collections/${second.id}/occurrences/timeline?project=${projectA}&workflowId=${wf}`, 'view@example.com')
  ).json.timeline as Json[]
  assert.deepEqual(
    timeline.map((e) => [e.kind, e.type]),
    [
      ['observation', 'first_seen'],
      ['decision', 'owner'],
      ['decision', 'status'],
      ['decision', 'rationale'],
      ['observation', 'not_found'],
      ['observation', 'status'],
    ]
  )
  assert.equal(timeline[4].actor, 'scan')
  assert.equal(timeline[1].actor, actorId('proxy', 'dev@example.com'))
  assert.match(timeline[2].summary, /in_progress: started/)
  assert.ok(!JSON.stringify(timeline).includes(token), 'a pasted token never reaches the timeline')
  assert.equal(
    (await call(`/api/collections/${first.id}/occurrences/timeline?project=${projectA}&workflowId=${wf}`, 'stranger@example.com')).status,
    404
  )
  assert.equal(
    (await call(`/api/collections/${first.id}/occurrences/timeline?project=${projectA}&workflowId=fo1_nope`, 'dev@example.com')).status,
    404
  )
})

test('an exception request alone suppresses nothing and is refused when unscoped or unreasoned', async () => {
  const { first } = await twoRevisions()
  const items = (await post(first.id, [occ(1), occ(2)])).json.occurrences as Json[]
  const [a, b] = items.map((o) => o.workflowId as string)
  const request = (body: Record<string, unknown>, as = 'dev@example.com', project = projectA) =>
    call(`/api/projects/${project}/exceptions`, as, { method: 'POST', body })
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10)
  const good = { workflowIds: [a], justification: 'The gateway strips this header before it leaves the network.', expires: future }

  assert.equal((await request({ ...good, justification: 'because' })).status, 400)
  assert.equal((await request({ ...good, workflowIds: [] })).status, 400)
  assert.equal((await request({ ...good, expires: '2001-01-01' })).status, 400)
  assert.equal((await request({ ...good, workflowIds: ['fo1_' + 'b'.repeat(24)] })).status, 400, 'an unknown finding')
  assert.equal((await request(good, 'view@example.com')).status, 403)
  assert.equal((await request(good, 'stranger@example.com')).status, 404)
  assert.equal((await request(good, 'admin@example.com', projectB)).status, 400, 'another project cannot name this finding')

  const created = await request(good)
  assert.equal(created.status, 201, JSON.stringify(created.json))
  assert.equal(created.json.state, 'requested')
  assert.equal((await request(good)).status, 400, 'already has an open request')

  const list = (await call(`/api/collections/${first.id}/occurrences?project=${projectA}`, 'dev@example.com')).json
  assert.equal(list.counts.present, 2)
  assert.equal(list.occurrences.find((o: Json) => o.workflowId === a).status, 'open', 'the finding is unchanged')
  assert.equal((await call(`/api/projects/${projectA}/inbox`, 'dev@example.com')).json.total, 2, 'it stays in the inbox and in gates')

  assert.equal((await call(`/api/projects/${projectA}/exceptions?state=requested`, 'view@example.com')).json.exceptions.length, 1)
  assert.equal((await call(`/api/projects/${projectA}/exceptions?state=bogus`, 'view@example.com')).status, 400)
  assert.equal(
    (await call(`/api/projects/${projectA}/exceptions?id=${created.json.id}`, 'admin@example.com', { method: 'DELETE' })).status,
    403,
    'only the requester withdraws'
  )
  const withdrawn = await call(`/api/projects/${projectA}/exceptions?id=${created.json.id}`, 'dev@example.com', { method: 'DELETE' })
  assert.equal(withdrawn.json.state, 'withdrawn')
  assert.equal((await request({ ...good, workflowIds: [b] })).status, 201)
})

test('independent approval: reviewers decide, requesters cannot approve their own, forged status cannot accept risk', async () => {
  const { first } = await twoRevisions()
  await setMembership(
    projectA,
    { type: 'user', subject: 'rev@example.com', actorId: actorId('proxy', 'rev@example.com') },
    'reviewer',
    'test'
  )
  await setMembership(
    projectA,
    { type: 'user', subject: 'rev2@example.com', actorId: actorId('proxy', 'rev2@example.com') },
    'reviewer',
    'test'
  )
  const [a, b] = ((await post(first.id, [occ(1), occ(2)])).json.occurrences as Json[]).map((o) => o.workflowId as string)
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10)
  const request = (as: string, ids: string[]) =>
    call(`/api/projects/${projectA}/exceptions`, as, {
      method: 'POST',
      body: { workflowIds: ids, justification: 'Compensating control documented in the design review.', expires: future },
    })
  const decide = (as: string, id: string, decision: string, note?: string) =>
    call(`/api/projects/${projectA}/exceptions/decision`, as, { method: 'POST', body: { id, decision, note } })

  // Forged client state: the status endpoint and bulk triage can never grant accepted risk.
  assert.equal((await setStatus(first.id, a, 'accepted_risk')).status, 400)
  const forged = await call(`/api/projects/${projectA}/bulk`, 'dev@example.com', {
    method: 'POST',
    body: { action: { type: 'status', status: 'accepted_risk' }, targets: [{ workflowId: a }] },
  })
  assert.equal(forged.json.applied, 0)
  assert.match(forged.json.results[0].reason, /approved exception/)

  const req = (await request('rev@example.com', [a])).json
  assert.equal((await decide('dev@example.com', req.id, 'approve')).status, 403, 'a contributor cannot decide')
  assert.equal((await decide('view@example.com', req.id, 'approve')).status, 403)
  assert.equal((await decide('stranger@example.com', req.id, 'approve')).status, 404)
  const self = await decide('rev@example.com', req.id, 'approve')
  assert.equal(self.status, 403, 'separation of requester and approver')
  assert.match(self.json.error, /your own request/)
  assert.equal((await decide('rev2@example.com', req.id, 'reject')).status, 400, 'a refusal needs a reason')

  const approved = await decide('rev2@example.com', req.id, 'approve', 'Checked the gateway config.')
  assert.equal(approved.status, 200, JSON.stringify(approved.json))
  assert.equal(approved.json.state, 'approved')
  const after = (await call(`/api/collections/${first.id}/occurrences?project=${projectA}`, 'dev@example.com')).json
  const found = after.occurrences.find((o: Json) => o.workflowId === a)
  assert.equal(found.status, 'accepted_risk')
  assert.equal(found.present, true, 'the scanner result is preserved')
  assert.equal(after.counts.present, 2, 'it still counts as a finding')
  assert.equal((await decide('rev2@example.com', req.id, 'approve')).status, 400, 'already decided')
  assert.equal((await setStatus(first.id, a, 'open')).status, 400, 'only revoking reopens it')

  const timeline = (await call(`/api/collections/${first.id}/occurrences/timeline?project=${projectA}&workflowId=${a}`, 'dev@example.com'))
    .json.timeline as Json[]
  assert.ok(
    timeline.some((e) => e.type === 'status' && e.actor === actorId('proxy', 'rev2@example.com') && /accepted_risk/.test(e.summary))
  )

  const revoked = await decide('admin@example.com', req.id, 'revoke', 'Control was removed.')
  assert.equal(revoked.json.state, 'revoked')
  const reopened = (await call(`/api/collections/${first.id}/occurrences?project=${projectA}`, 'dev@example.com')).json.occurrences.find(
    (o: Json) => o.workflowId === a
  )
  assert.equal(reopened.status, 'open')

  const second = (await request('dev@example.com', [b])).json
  assert.equal((await decide('rev@example.com', second.id, 'reject', 'Not enough evidence.')).json.state, 'rejected')
  assert.equal((await call(`/api/projects/${projectA}/inbox?status=open`, 'dev@example.com')).json.total, 2)
})

test('an expired exception reopens the finding on the server clock and notifies the owner', async () => {
  const { first } = await twoRevisions()
  const [a, b] = ((await post(first.id, [occ(1), occ(2)])).json.occurrences as Json[]).map((o) => o.workflowId as string)
  await assign(first.id, a, { owner: { subject: 'dev@example.com' } })
  const id = await accept([a, b])
  const soonDays = 40
  assert.equal(sweepExpired(projectA, Date.now() + 5 * 86_400_000), 0, 'not expired yet')
  const during = (await call(`/api/projects/${projectA}/inbox?status=accepted_risk`, 'dev@example.com')).json
  assert.equal(during.total, 2)

  const expiredAt = Date.now() + soonDays * 86_400_000
  assert.equal(sweepExpired(projectA, expiredAt), 1)
  assert.equal(sweepExpired(projectA, expiredAt), 0, 'idempotent')
  const after = (await call(`/api/collections/${first.id}/occurrences?project=${projectA}`, 'dev@example.com')).json.occurrences as Json[]
  assert.deepEqual(
    after.map((o) => o.status),
    ['open', 'open']
  )
  assert.equal(((await call(`/api/projects/${projectA}/exceptions?state=expired`, 'dev@example.com')).json.exceptions as Json[])[0].id, id)
  const timeline = (await call(`/api/collections/${first.id}/occurrences/timeline?project=${projectA}&workflowId=${a}`, 'dev@example.com'))
    .json.timeline as Json[]
  assert.ok(timeline.some((e) => e.actor === 'clock' && /expired/.test(e.summary)))

  const notices = exceptionNotices(projectA, { id: actorId('proxy', 'dev@example.com'), subject: 'dev@example.com', groups: [] }, expiredAt)
  assert.deepEqual(
    notices.map((n) => [n.kind, n.workflowId, n.exceptionId]),
    [['reopened_by_expiry', a, id]]
  )
  assert.equal(
    exceptionNotices(projectA, { id: 'x', subject: 'view@example.com', groups: [] }, expiredAt).length,
    0,
    'only the owner is told'
  )
  assert.equal((await call(`/api/projects/${projectA}/notifications`, 'dev@example.com')).status, 200)
  assert.equal((await call(`/api/projects/${projectA}/notifications`, 'stranger@example.com')).status, 404)
})

test('the requester is warned before an exception ends', async () => {
  const { first } = await twoRevisions()
  const [a] = ((await post(first.id, [occ(1)])).json.occurrences as Json[]).map((o) => o.workflowId as string)
  await accept([a])
  const requester = { id: actorId('proxy', 'dev@example.com'), subject: 'dev@example.com', groups: [] }
  assert.deepEqual(
    exceptionNotices(projectA, requester, Date.now() + 20 * 86_400_000).map((n) => n.kind),
    ['expiring_soon']
  )
  assert.deepEqual(exceptionNotices(projectA, requester, Date.now() + 2 * 86_400_000), [], 'not close to the end yet')
})

test('a covered finding that moves to another place needs a new review', async () => {
  const { first, second } = await twoRevisions()
  const [a] = ((await post(first.id, [{ ...occ(1), path: ['Billing', 'Refunds', 'Create'] }])).json.occurrences as Json[]).map(
    (o) => o.workflowId as string
  )
  await accept([a])
  const same = await post(second.id, [{ ...occ(1), path: ['Billing', 'Refunds', 'Create'] }])
  assert.equal(same.json.occurrences[0].status, 'accepted_risk', 'unchanged scope keeps the exception')
  const third = await call(`/api/collections?project=${projectA}`, 'dev@example.com', {
    method: 'POST',
    body: { rawJson: collection('Billing', 'https://c.example.com'), name: 'Billing', collectionId: first.collectionId },
  })
  const moved = await post(third.json.id, [{ ...occ(1), path: ['Billing', 'Payments', 'Create'] }])
  assert.equal(moved.json.occurrences[0].status, 'open')
  assert.equal(((await call(`/api/projects/${projectA}/exceptions?state=expired`, 'dev@example.com')).json.exceptions as Json[]).length, 1)
  const notices = exceptionNotices(projectA, { id: 'x', subject: 'nobody', groups: [] })
  assert.equal(notices.length, 0)
})

const baselineOf = (n: number[]) => ({
  version: 1,
  tool: 'PostScope',
  createdAt: '2026-01-01T00:00:00.000Z',
  entries: n.map((i) => ({ fingerprint: fp(i), ruleId: RULE })),
})

test('baseline updates are proposals with a server-computed summary, approved by an independent reviewer', async () => {
  await setMembership(
    projectA,
    { type: 'user', subject: 'rev@example.com', actorId: actorId('proxy', 'rev@example.com') },
    'reviewer',
    'test'
  )
  const propose = (body: unknown, as = 'dev@example.com') => call(`/api/projects/${projectA}/baseline`, as, { method: 'POST', body })
  const decide = (id: string, decision: string, as: string, note?: string) =>
    call(`/api/projects/${projectA}/baseline/decision`, as, { method: 'POST', body: { id, decision, note } })

  assert.equal((await propose({ version: 9, entries: [] })).status, 400)
  assert.equal((await propose(baselineOf([1]), 'view@example.com')).status, 403)
  const first = await propose(baselineOf([1, 2]))
  assert.equal(first.status, 201, JSON.stringify(first.json))
  assert.deepEqual(first.json.counts, { added: 2, removed: 0, reappearing: 0, unchanged: 0 })
  assert.equal(
    (await call(`/api/projects/${projectA}/baseline`, 'view@example.com')).json.current,
    null,
    'a proposal alone changes nothing'
  )

  assert.equal((await decide(first.json.id, 'approve', 'dev@example.com')).status, 403, 'a contributor cannot approve')
  const rr = await decide(first.json.id, 'reject', 'rev@example.com')
  assert.equal(rr.status, 400, JSON.stringify(rr.json))
  const approved = await decide(first.json.id, 'approve', 'rev@example.com')
  assert.equal(approved.status, 200, JSON.stringify(approved.json))
  assert.equal((await call(`/api/projects/${projectA}/baseline`, 'view@example.com')).json.current.entries, 2)
  assert.equal((await decide(first.json.id, 'approve', 'rev@example.com')).status, 400, 'already decided')

  // The proposer cannot approve their own update.
  const own = await propose(baselineOf([1, 3]), 'rev@example.com')
  assert.deepEqual(own.json.counts, { added: 1, removed: 1, reappearing: 0, unchanged: 1 })
  assert.equal((await decide(own.json.id, 'approve', 'rev@example.com')).status, 403)
  assert.equal((await decide(own.json.id, 'approve', 'admin@example.com')).status, 200)

  // A removed occurrence that comes back is shown as accepted again.
  const back = await propose(baselineOf([1, 2, 3]))
  assert.equal(back.json.counts.reappearing, 1)
  // A proposal made against an older baseline cannot be approved after another one lands.
  const rival = await propose(baselineOf([1, 3, 5]), 'rev@example.com')
  assert.equal((await decide(rival.json.id, 'approve', 'admin@example.com')).status, 200)
  assert.equal((await decide(back.json.id, 'approve', 'admin@example.com')).status, 409)
  assert.equal((await propose(baselineOf([1, 3, 5]))).status, 400, 'no change, no proposal')

  // A blanket regeneration is a policy decision for an administrator.
  const blanket = await propose(baselineOf(Array.from({ length: 30 }, (_, i) => i + 100)))
  assert.equal(blanket.json.blanket, true)
  assert.match(blanket.json.review.join(' '), /needs a reviewer/)
  assert.equal((await decide(blanket.json.id, 'approve', 'rev@example.com')).status, 403)
  assert.equal((await decide(blanket.json.id, 'approve', 'admin@example.com')).status, 200)
  assert.equal((await call(`/api/projects/${projectA}/baseline`, 'stranger@example.com')).status, 404)
})

test('policy changes are drafted, reviewed by someone else, activated with a recorded review, and can be rolled back', async () => {
  await setMembership(
    projectA,
    { type: 'user', subject: 'rev@example.com', actorId: actorId('proxy', 'rev@example.com') },
    'reviewer',
    'test'
  )
  const draft = (policy: unknown, as = 'dev@example.com') =>
    call(`/api/projects/${projectA}/policy/drafts`, as, { method: 'POST', body: { policy } })
  const decide = (id: string, decision: string, as: string, note?: string) =>
    call(`/api/projects/${projectA}/policy/drafts/decision`, as, { method: 'POST', body: { id, decision, note } })
  const active = async () => (await call(`/api/projects/${projectA}/policy`, 'view@example.com')).json

  const before = await active()
  assert.equal((await draft({ disabledRules: ['NOT_A_RULE'] })).status, 400)
  assert.equal((await draft({ disabledRules: [RULE] }, 'view@example.com')).status, 403)
  const first = await draft({ disabledRules: [RULE] })
  assert.equal(first.status, 201, JSON.stringify(first.json))
  assert.deepEqual(first.json.summary.changes, [`Switches off ${RULE}`])
  assert.deepEqual(first.json.summary.affectedRules, [RULE])
  assert.equal(typeof first.json.summary.sample.collections, 'number')
  assert.equal((await active()).version, before.version, 'a draft changes nothing')

  assert.equal((await decide(first.json.id, 'approve', 'dev@example.com')).status, 403, 'a contributor cannot activate')
  const rr = await decide(first.json.id, 'reject', 'rev@example.com')
  assert.equal(rr.status, 400, JSON.stringify(rr.json))
  const approved = await decide(first.json.id, 'approve', 'rev@example.com')
  assert.equal(approved.status, 200, JSON.stringify(approved.json))
  assert.equal(approved.json.published.version, (before.version ?? 0) + 1)
  assert.equal(approved.json.draft.state, 'approved')
  const entry = (await call(`/api/projects/${projectA}/policy`, 'view@example.com')).json.history[0]
  assert.equal(entry.reviewedBy, actorId('proxy', 'rev@example.com'))
  assert.equal(entry.draftId, first.json.id)
  assert.deepEqual(entry.reviewSummary.affectedRules, [RULE])

  // The author cannot activate their own draft, and a draft made against an older policy cannot be activated.
  const own = await draft({ disabledRules: [RULE, 'GET_WITH_BODY'] }, 'rev@example.com')
  assert.equal((await decide(own.json.id, 'approve', 'rev@example.com')).status, 403)
  const stale = await draft({ severityOverrides: { [RULE]: 'warning' } })
  assert.equal((await decide(own.json.id, 'approve', 'admin@example.com')).status, 200)
  const st = await decide(stale.json.id, 'approve', 'admin@example.com')
  assert.equal(st.status, 409, JSON.stringify(st.json))
  assert.equal((await decide(stale.json.id, 'reject', 'admin@example.com', 'out of date')).status, 200)
  const withdrawn = await draft({ disabledRules: [] })
  assert.equal((await decide(withdrawn.json.id, 'withdraw', 'rev@example.com')).status, 403, 'only the author withdraws')
  assert.equal((await decide(withdrawn.json.id, 'withdraw', 'dev@example.com')).json.draft.state, 'withdrawn')
  assert.equal((await call(`/api/projects/${projectA}/policy/drafts`, 'view@example.com')).json.drafts.length >= 4, true)

  // Rollback republishes an earlier document as a new version.
  const current = await active()
  assert.equal(
    (await call(`/api/projects/${projectA}/policy/rollback`, 'rev@example.com', { method: 'POST', body: { version: before.version } }))
      .status,
    403
  )
  const target = (before.version ?? 0) + 1
  const back = await call(`/api/projects/${projectA}/policy/rollback`, 'admin@example.com', { method: 'POST', body: { version: target } })
  assert.equal(back.status, 200, JSON.stringify(back.json))
  assert.equal(back.json.published.version, current.version + 1)
  assert.deepEqual((await active()).published.policy.disabledRules, [RULE])
  assert.equal(
    (await call(`/api/projects/${projectA}/policy/rollback`, 'admin@example.com', { method: 'POST', body: { version: 999 } })).status,
    404
  )
})

test('a review decision is bound to the exact revision, scan and policy, and a stale approval never passes the gate', async () => {
  await setMembership(
    projectA,
    { type: 'user', subject: 'rev@example.com', actorId: actorId('proxy', 'rev@example.com') },
    'reviewer',
    'test'
  )
  const { first } = await twoRevisions()
  await post(first.id, [occ(1)])
  const reviews = `/api/collections/${first.id}/reviews?project=${projectA}`
  const gate = () => call(`/api/collections/${first.id}/reviews/gate?project=${projectA}`, 'view@example.com')
  const decide = (decision: string, as = 'rev@example.com', note?: string) =>
    call(reviews, as, { method: 'POST', body: { decision, note } })

  assert.equal((await gate()).json.pass, false, 'no decision yet')
  assert.equal((await decide('approve', 'dev@example.com')).status, 403, 'a contributor cannot decide')
  assert.equal((await decide('reject')).status, 400, 'a refusal needs a reason')
  const approved = await decide('approve')
  assert.equal(approved.status, 201, JSON.stringify(approved.json))
  assert.equal(approved.json.snapshot.revision, 2, 'the newest revision of the logical collection')
  assert.match(approved.json.snapshotDigest, /^[0-9a-f]{32}$/)
  const passing = (await gate()).json
  assert.equal(passing.pass, true, JSON.stringify(passing))
  assert.deepEqual((await call(reviews, 'view@example.com')).json.reviews[0].stale, [])

  // A policy change makes the approval stale and the gate refuses it.
  assert.equal(
    (
      await call(`/api/projects/${projectA}/policy`, 'admin@example.com', {
        method: 'PUT',
        body: { policy: { disabledRules: [RULE] } },
        ifMatch: '0',
      })
    ).status,
    200
  )
  const afterPolicy = (await gate()).json
  assert.equal(afterPolicy.pass, false)
  assert.match(afterPolicy.reason, /stale: the project policy changed/)
  const listed = (await call(reviews, 'view@example.com')).json.reviews[0]
  assert.ok(listed.stale.length > 0)
  assert.equal(listed.snapshot.policyDigest, 'none', 'the record itself never changes')

  // A new decision on the new state passes again; a changed scan makes it stale; a later refusal withdraws it.
  assert.equal((await decide('approve')).status, 201)
  assert.equal((await gate()).json.pass, true)
  await post(first.id, [occ(1), occ(2)])
  assert.match((await gate()).json.reason, /the scan results changed/)
  await decide('approve')
  assert.equal((await gate()).json.pass, true)
  assert.equal((await decide('reject', 'admin@example.com', 'regression found')).status, 201)
  assert.equal((await gate()).json.pass, false)
  assert.match((await gate()).json.reason, /refused/)
  assert.equal((await call(reviews, 'view@example.com')).json.reviews.length, 4)

  // A new revision of the collection makes the previous approval stale.
  await decide('approve')
  await call(`/api/collections?project=${projectA}`, 'dev@example.com', {
    method: 'POST',
    body: { rawJson: collection('Billing', 'https://c.example.com'), name: 'Billing', collectionId: first.collectionId },
  })
  assert.match((await gate()).json.reason, /newer revision/)
  assert.equal(
    (await call(`/api/collections/${first.id}/reviews?project=${projectB}`, 'admin@example.com')).status,
    404,
    'another project cannot read them'
  )
})

test('a repair is saved as a new revision with its source, never replaces an older one, and a failed save loses nothing', async () => {
  await setMembership(
    projectA,
    { type: 'user', subject: 'rev@example.com', actorId: actorId('proxy', 'rev@example.com') },
    'reviewer',
    'test'
  )
  const { first, second } = await twoRevisions()
  const revisions = async () =>
    (await call(`/api/collections/${second.id}/revisions?project=${projectA}`, 'view@example.com')).json.revisions as Json[]
  const repair = (body: Json, as = 'dev@example.com') =>
    call(`/api/collections/${second.id}/repairs?project=${projectA}`, as, { method: 'POST', body })
  const planDigest = 'a'.repeat(64)
  const before = await revisions()
  assert.equal(before.length, 2)

  await call(`/api/collections/${second.id}/reviews?project=${projectA}`, 'rev@example.com', {
    method: 'POST',
    body: { decision: 'approve' },
  })

  const saved = await repair({ rawJson: collection('Billing', 'https://{{host}}/fixed'), fromRevision: 2, planDigest })
  assert.equal(saved.status, 201, JSON.stringify(saved.json))
  assert.equal(saved.json.revision, 3)
  assert.equal(saved.json.repairedFrom, 2)
  const after = await revisions()
  assert.equal(after.length, 3)
  assert.deepEqual(after.slice(0, 2), before, 'earlier revisions are untouched')
  assert.deepEqual(after[2].source, { kind: 'repair', repairFrom: 2, repairPlan: planDigest })

  // A repair made from an older revision, an identical one, an invalid one and one from a viewer all change nothing.
  assert.equal((await repair({ rawJson: collection('Billing', 'https://{{host}}/other'), fromRevision: 2 })).status, 409)
  const same = await repair({ rawJson: collection('Billing', 'https://a.example.com'), fromRevision: 3 })
  assert.equal(same.status, 409, 'identical to revision 1')
  assert.equal((await repair({ rawJson: '{not json', fromRevision: 3 })).status >= 400, true)
  assert.equal((await repair({ rawJson: collection('Billing', 'https://x.example.com'), fromRevision: 3, planDigest: 'nope' })).status, 400)
  assert.equal((await repair({ rawJson: collection('Billing', 'https://x.example.com'), fromRevision: 3 }, 'view@example.com')).status, 403)
  assert.equal((await repair({ rawJson: collection('Billing', 'https://x.example.com') })).status, 400)
  assert.equal((await revisions()).length, 3)
  const original = await call(`/api/collections/${first.id}?project=${projectA}`, 'view@example.com')
  assert.equal(original.status, 200)
  assert.match(original.json.rawJson, /a\.example\.com/, 'the original is still readable')

  // The approval of revision 2 is kept as it was and no longer passes the gate for the repaired collection.
  const reviews = (await call(`/api/collections/${second.id}/reviews?project=${projectA}`, 'view@example.com')).json.reviews
  assert.equal(reviews[0].snapshot.revision, 2)
  assert.ok(reviews[0].stale.length > 0)
  assert.equal((await call(`/api/collections/${second.id}/reviews/gate?project=${projectA}`, 'view@example.com')).json.pass, false)
})
