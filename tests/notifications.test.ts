import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-ci-'))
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

const asAdmin = 'admin@example.com'
const { metadataDatabase, removeMembership } = await import('../server/projectStore')
const { RULE_LIST } = await import('../src/lib/rules')
const { emitProjectEvent, getWebhookTypes } = await import('../server/notifications')
const { buildEvent } = await import('../src/lib/integrationEvents')
const { listOutbox } = await import('../server/outboxStore')
const { inQuietPeriod, routeNotice, validatePreferences, buildDigest, dedupeKey, digestDue, DEFAULT_PREFERENCES } =
  await import('../src/lib/notificationRules')
const { recordAudit } = await import('../server/auditLog')

const CRITICAL = RULE_LIST.find((rule) => rule.severity === 'critical')!.id
const MINOR = RULE_LIST.find((rule) => rule.severity !== 'critical')!.id
const WF_MINE = 'fo1_' + 'a'.repeat(24)
const WF_CRIT = 'fo1_' + 'b'.repeat(24)
const WF_MINOR = 'fo1_' + 'c'.repeat(24)

const seed = (workflowId: string, rule: string, owner?: string, revision = 1) =>
  metadataDatabase().transaction((tx) =>
    tx.run(
      `INSERT INTO finding_occurrences (workflow_id, project_id, collection_id, fingerprint, rule_id, request_id, location, first_revision, last_revision, present, updated_at, owner_type, owner_ref)
       VALUES (?, ?, 'col1', ?, ?, 'r', 'l', ?, ?, 1, 1, ?, ?)`,
      workflowId,
      project,
      workflowId.slice(4).repeat(3).slice(0, 64).padEnd(64, '0'),
      rule,
      revision,
      revision,
      owner ? 'user' : null,
      owner ?? null
    )
  )
beforeEach(() => {
  seed(WF_MINE, MINOR, 'dev@example.com')
  seed(WF_CRIT, CRITICAL)
})

const feed = (who: string) => call(`/api/projects/${project}/notification-feed`, who, { method: 'POST', body: {} })
const prefs = (who: string, body: unknown) => call(`/api/projects/${project}/notification-preferences`, who, { method: 'PUT', body })
const digest = (who: string, body: unknown = {}) => call(`/api/projects/${project}/notification-digest`, who, { method: 'POST', body })

test('rules: preferences are validated, quiet hours can cross midnight, and routing follows the choices', () => {
  assert.equal(validatePreferences({}).ok, true)
  for (const bad of [
    null,
    [],
    { digest: 'hourly' },
    { categories: { nope: true } },
    { categories: { new_critical: 'yes' } },
    { extra: 1 },
    { quiet: { start: '25:00', end: '07:00' } },
    { quiet: { start: '22:00', end: '22:00' } },
    { quiet: { start: '22:00', end: '07:00', utcOffsetMinutes: 5000 } },
  ])
    assert.equal(validatePreferences(bad).ok, false, JSON.stringify(bad))
  const quiet = { ...DEFAULT_PREFERENCES, quiet: { start: '22:00', end: '07:00', utcOffsetMinutes: 0 } }
  const at = (hh: number, mm = 0) => Date.UTC(2026, 4, 1, hh, mm)
  assert.equal(inQuietPeriod(quiet, at(23)), true)
  assert.equal(inQuietPeriod(quiet, at(3)), true)
  assert.equal(inQuietPeriod(quiet, at(7)), false)
  assert.equal(inQuietPeriod(quiet, at(12)), false)
  assert.equal(
    inQuietPeriod({ ...quiet, quiet: { start: '22:00', end: '07:00', utcOffsetMinutes: 120 } }, at(21)),
    true,
    'the offset moves the window'
  )
  assert.equal(inQuietPeriod({ ...quiet, quiet: { start: '09:00', end: '17:00', utcOffsetMinutes: 0 } }, at(12)), true)
  assert.deepEqual(routeNotice(DEFAULT_PREFERENCES, { category: 'new_critical' }, at(12)), {
    route: 'skip',
    reason: 'the category is turned off',
  })
  assert.deepEqual(routeNotice(DEFAULT_PREFERENCES, { category: 'owner_mention' }, at(12)), { route: 'now' })
  assert.equal(routeNotice(quiet, { category: 'owner_mention' }, at(23)).route, 'digest')
  assert.equal(routeNotice({ ...DEFAULT_PREFERENCES, digest: 'daily' }, { category: 'owner_mention' }, at(12)).route, 'digest')
  assert.equal(
    dedupeKey({ category: 'owner_mention', subject: 'a', state: 's' }),
    dedupeKey({ category: 'owner_mention', subject: 'a', state: 's' })
  )
  assert.notEqual(
    dedupeKey({ category: 'owner_mention', subject: 'a', state: 's' }),
    dedupeKey({ category: 'owner_mention', subject: 'a', state: 't' })
  )
  assert.equal(digestDue('daily', null, 1), true)
  assert.equal(digestDue('daily', 0, 86_399_999), false)
  assert.equal(digestDue('weekly', 0, 86_400_000), false)
  assert.equal(digestDue('off', null, 1), false)
  assert.equal(buildDigest('p', []), null)
})

test('an owner mention is shown once, and an unchanged scan produces no repeated alert', async () => {
  const first = await feed('dev@example.com')
  assert.equal(first.status, 200)
  assert.deepEqual(
    first.json.shown.map((n: { category: string }) => n.category),
    ['owner_mention']
  )
  assert.match(first.json.shown[0].summary, /assigned to you/)
  const second = await feed('dev@example.com')
  assert.deepEqual(second.json.shown, [], 'the same facts say nothing again')
  // A scan that changes nothing rewrites the occurrence with the same state.
  metadataDatabase().transaction((tx) =>
    tx.run('UPDATE finding_occurrences SET updated_at = 99, last_revision = 2 WHERE workflow_id = ?', WF_MINE)
  )
  assert.deepEqual((await feed('dev@example.com')).json.shown, [])
  // A real change (the finding goes to someone else, then back to a new owner) is a new notice.
  seed(WF_MINOR, MINOR, 'dev@example.com')
  assert.equal((await feed('dev@example.com')).json.shown.length, 1)
})

test('new critical findings are for reviewers and administrators who asked for them, and are not repeated', async () => {
  assert.deepEqual((await feed(asAdmin)).json.shown, [], 'off by default')
  assert.equal((await prefs(asAdmin, { categories: { new_critical: true } })).status, 200)
  const shown = (await feed(asAdmin)).json.shown
  assert.deepEqual(
    shown.map((n: { category: string }) => n.category),
    ['new_critical']
  )
  assert.ok(!JSON.stringify(shown).includes('col1'), 'no collection name or location values')
  assert.deepEqual((await feed(asAdmin)).json.shown, [])
  await prefs('view@example.com', { categories: { new_critical: true } })
  assert.deepEqual((await feed('view@example.com')).json.shown, [], 'a viewer is not told about critical findings')
  assert.equal((await feed('stranger@example.com')).status, 404)
})

test('a category that is turned off is dropped and not remembered, so turning it on later tells them', async () => {
  await prefs('dev@example.com', { categories: { owner_mention: false } })
  assert.deepEqual((await feed('dev@example.com')).json.shown, [])
  await prefs('dev@example.com', { categories: { owner_mention: true } })
  assert.equal((await feed('dev@example.com')).json.shown.length, 1)
})

test('expiring exceptions and failed deliveries reach the right person', async () => {
  const expires = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)
  const actor = (await import('../server/identity')).actorId('proxy', 'dev@example.com')
  metadataDatabase().transaction((tx) =>
    tx.run(
      "INSERT INTO finding_exceptions (id, project_id, state, justification, expires, attachments, requested_by, requested_at) VALUES ('ex1', ?, 'approved', 'j', ?, '[]', ?, 1)",
      project,
      expires,
      actor
    )
  )
  const mine = (await feed('dev@example.com')).json.shown.map((n: { category: string }) => n.category)
  assert.ok(mine.includes('expiring_exception'))
  assert.deepEqual((await feed('dev@example.com')).json.shown, [])
  metadataDatabase().transaction((tx) =>
    tx.run(
      `INSERT INTO outbox (id, project_id, destination, event_id, event_type, payload, state, attempts, next_attempt_at, created_at, updated_at)
       VALUES ('o1', ?, 'hook-a', ?, 'finding.opened', '{}', 'dead', 8, 0, 1, 5)`,
      project,
      'evt_' + '1'.repeat(32)
    )
  )
  const admin = (await feed(asAdmin)).json.shown.map((n: { category: string }) => n.category)
  assert.ok(admin.includes('delivery_failure'))
  assert.ok(
    !(await feed('dev@example.com')).json.shown.some((n: { category: string }) => n.category === 'delivery_failure'),
    'only administrators hear about delivery failures'
  )
})

test('a daily digest holds notices and delivers them once, for this project only, and an empty digest is not sent', async () => {
  await prefs('dev@example.com', { digest: 'daily', categories: { owner_mention: true } })
  const live = await feed('dev@example.com')
  assert.deepEqual(live.json.shown, [], 'nothing is shown as it happens')
  assert.equal(live.json.held, 1)
  const sent = await digest('dev@example.com')
  assert.equal(sent.json.digest.total, 1)
  assert.equal(sent.json.digest.projectId, project)
  assert.equal(sent.json.digest.counts.owner_mention, 1)
  assert.equal((await digest('dev@example.com')).json.digest, null, 'delivered once')
  assert.equal((await digest('dev@example.com', { onlyIfDue: true })).json.digest, null)
  seed(WF_MINOR, MINOR, 'dev@example.com')
  await feed('dev@example.com')
  assert.equal((await digest('dev@example.com', { onlyIfDue: true })).json.digest, null, 'not due again within the period')
  assert.equal((await digest('dev@example.com')).json.digest.total, 1, 'on request it is built')
  // Another project does not leak in.
  const other = (await call('/api/projects', asAdmin, { method: 'POST', body: { name: 'Beta' } })).json.id
  const otherDigest = await call(`/api/projects/${other}/notification-digest`, 'dev@example.com', { method: 'POST', body: {} })
  assert.equal(otherDigest.status, 404)
})

test('quiet hours hold a notice and release it when they end, when no digest is wanted', async () => {
  const now = new Date()
  const hh = (n: number) => String((((now.getUTCHours() + n) % 24) + 24) % 24).padStart(2, '0') + ':00'
  await prefs('dev@example.com', { quiet: { start: hh(-1), end: hh(2), utcOffsetMinutes: 0 } })
  const during = await feed('dev@example.com')
  assert.deepEqual(during.json.shown, [])
  assert.equal(during.json.held, 1)
  await prefs('dev@example.com', { quiet: { start: hh(3), end: hh(5), utcOffsetMinutes: 0 } })
  const after = await feed('dev@example.com')
  assert.equal(after.json.shown.length, 1, 'released after the quiet period')
  assert.equal(after.json.held, 0)
})

test('a revoked member receives nothing more and their held notices are removed', async () => {
  await prefs('dev@example.com', { digest: 'daily' })
  assert.equal((await feed('dev@example.com')).json.held, 1)
  await removeMembership(project, { type: 'user', subject: 'dev@example.com' })
  assert.equal((await feed('dev@example.com')).status, 404)
  assert.equal((await digest('dev@example.com')).status, 404)
  const { digestFor, evaluate } = await import('../server/notifications')
  const { actorId } = await import('../server/identity')
  const gone = { id: actorId('proxy', 'dev@example.com'), source: 'proxy', subject: 'dev@example.com', groups: [] } as never
  assert.deepEqual(await evaluate(project, gone), { shown: [], held: 0 })
  assert.equal(await digestFor(project, gone), null)
  assert.equal(
    metadataDatabase().transaction((tx) =>
      tx.all('SELECT * FROM notification_ledger WHERE actor_id = ?', actorId('proxy', 'dev@example.com'))
    ).length,
    0
  )
})

test('preferences are personal, validated, and do not suppress audit evidence', async () => {
  assert.equal((await prefs('dev@example.com', { digest: 'hourly' })).status, 400)
  assert.equal(
    (await prefs('dev@example.com', { categories: { owner_mention: false, expiring_exception: false, delivery_failure: false } })).status,
    200
  )
  assert.equal(
    (await call(`/api/projects/${project}/notification-preferences`, 'rev@example.com')).json.preferences.categories.owner_mention,
    true,
    'someone else is unaffected'
  )
  const before = metadataDatabase().transaction((tx) => tx.all('SELECT * FROM finding_occurrences ORDER BY workflow_id'))
  await feed('dev@example.com')
  assert.deepEqual(
    metadataDatabase().transaction((tx) => tx.all('SELECT * FROM finding_occurrences ORDER BY workflow_id')),
    before,
    'findings are untouched'
  )
  // The audit trail is written by the changes themselves and is unaffected by anyone's settings.
  await recordAudit({ action: 'policy.set', id: project, target: 'x', actor: 'a', user: 'u', ip: '127.0.0.1' })
  const { auditLogPath, flushAuditLog } = await import('../server/auditLog')
  await flushAuditLog()
  assert.match(fs.readFileSync(auditLogPath(), 'utf8'), /policy\.set/)
  const unfiltered = await call(`/api/projects/${project}/notifications`, 'dev@example.com')
  assert.equal(unfiltered.status, 200, 'the unfiltered notice list is still there')
})

test('webhook routing: administrators pick event types, fan-out respects them, and a repeated event is queued once', async () => {
  const db = metadataDatabase()
  db.transaction((tx) => {
    for (const id of ['hook-a', 'hook-b'])
      tx.run(
        "INSERT INTO integration_destinations (project_id, id, name, url, created_by, created_at, updated_by, updated_at) VALUES (?, ?, 'n', 'https://hooks.example.com/x', 'u', 1, 'u', 1)",
        project,
        id
      )
  })
  const event = (type: 'finding.opened' | 'finding.resolved', key: string) => {
    const built = buildEvent({
      type,
      occurredAt: new Date(),
      projectId: project,
      actor: { kind: 'system', id: 'postscope' },
      subject: { kind: 'finding', ruleId: 'r1', severity: 'critical', occurrence: 'a'.repeat(64) },
      sourceKey: key,
    })
    assert.ok(built.ok)
    return built.ok ? built.event : (undefined as never)
  }
  assert.deepEqual(getWebhookTypes(project), [])
  assert.equal(
    db.transaction((tx) => emitProjectEvent(tx, event('finding.opened', 'c1'))),
    2,
    'no filter: every destination'
  )
  assert.equal(
    db.transaction((tx) => emitProjectEvent(tx, event('finding.opened', 'c1'))),
    0,
    'an unchanged scan queues nothing new'
  )
  for (const who of ['dev@example.com', 'rev@example.com'])
    assert.equal((await call(`/api/projects/${project}/notification-webhooks`, who, { method: 'PUT', body: { types: [] } })).status, 403)
  assert.equal(
    (
      await call(`/api/projects/${project}/notification-webhooks`, asAdmin, {
        method: 'PUT',
        body: { types: ['finding.resolved', 'bogus'] },
      })
    ).status,
    400
  )
  const set = await call(`/api/projects/${project}/notification-webhooks`, asAdmin, {
    method: 'PUT',
    body: { types: ['finding.resolved'] },
  })
  assert.deepEqual(set.json.types, ['finding.resolved'])
  assert.equal(
    db.transaction((tx) => emitProjectEvent(tx, event('finding.opened', 'c2'))),
    0,
    'filtered out'
  )
  assert.equal(
    db.transaction((tx) => emitProjectEvent(tx, event('finding.resolved', 'c3'))),
    2
  )
  assert.equal(listOutbox(db, project).length, 4)
})
