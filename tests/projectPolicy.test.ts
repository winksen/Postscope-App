import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { kitchenSinkCollection } from './fixtures'
import { parseCollection } from '../src/lib/parser'
import { findingImpact, summarizePolicyChange } from '../src/lib/policyDiff'
import { RULE_LIST } from '../src/lib/rules'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-policy-api-'))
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
const { resetLibraryCache } = await import('../server/libraryStore')
const { rateLimiter } = await import('../server/security')
const { flushAuditLog } = await import('../server/auditLog')

let server: http.Server
let port = 0
let projectId = ''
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
const policyUrl = () => `/api/projects/${projectId}/policy`
const [first, second] = RULE_LIST.filter((rule) => rule.severity === 'warning').map((rule) => rule.id)

before(async () => {
  const handle = createRequestHandler({ mode: 'production', distDir })
  server = http.createServer((req, res) => void handle(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await flushAuditLog()
  resetProjectStore()
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})
beforeEach(async () => {
  resetProjectStore()
  fs.rmSync(path.join(tmpRoot, 'data'), { recursive: true, force: true })
  resetLibraryCache()
  rateLimiter.sweep(Date.now() + 3_600_000)
  projectId = (await call('/api/projects', 'admin@example.com', { method: 'POST', body: { name: 'Alpha' } })).json.id
  await setMembership(projectId, { type: 'user', subject: 'dev@example.com' }, 'contributor', 'test')
  await setMembership(projectId, { type: 'user', subject: 'view@example.com' }, 'viewer', 'test')
})

test('administrators publish a versioned policy, everyone in the project can read it, others cannot', async () => {
  const empty = await call(policyUrl(), 'dev@example.com')
  assert.equal(empty.status, 200)
  assert.equal(empty.json.published, null)
  assert.equal(empty.etag, '"0"')

  const policy = { disabledRules: [first], severityOverrides: { [second]: 'critical' }, rulePacks: { enabled: ['iam-am'] } }
  const saved = await call(policyUrl(), 'admin@example.com', { method: 'PUT', body: { policy }, ifMatch: '0' })
  assert.equal(saved.status, 200)
  assert.equal(saved.json.version, 1)
  assert.equal(saved.json.published.policy.policyVersion, 1, 'stored in the current policy format')
  assert.match(saved.json.published.digest, /^[0-9a-f]{16}$/)

  for (const as of ['dev@example.com', 'view@example.com']) {
    const read = await call(policyUrl(), as)
    assert.equal(read.status, 200)
    assert.deepEqual(read.json.published.policy.disabledRules, [first])
    assert.equal(read.json.history.length, 1)
  }
  assert.equal((await call(policyUrl(), 'stranger@example.com')).status, 404)
  for (const as of ['dev@example.com', 'view@example.com'])
    assert.equal((await call(policyUrl(), as, { method: 'PUT', body: { policy: {} } })).status, 403, `${as} cannot publish`)
  assert.equal((await call(policyUrl(), 'admin@example.com', { method: 'DELETE' })).status, 405)
})

test('an invalid policy never saves and every reason is listed', async () => {
  const bad = await call(policyUrl(), 'admin@example.com', {
    method: 'PUT',
    body: { policy: { disabledRules: ['NOT_A_RULE', first], severityOverrides: { [second]: 'urgent' }, strict: true } },
  })
  assert.equal(bad.status, 400)
  assert.equal(bad.json.code, 'invalid_policy')
  assert.ok(bad.json.errors.length >= 3)
  assert.match(bad.json.errors.join(' '), /NOT_A_RULE/)
  assert.match(bad.json.errors.join(' '), /unknown key "strict"/)
  assert.equal((await call(policyUrl(), 'admin@example.com', { method: 'PUT', body: { policy: { policyVersion: 9 } } })).status, 400)
  assert.equal((await call(policyUrl(), 'admin@example.com', { method: 'PUT', body: {} })).status, 400)
  assert.equal((await call(policyUrl(), 'admin@example.com')).json.version, 0, 'nothing was stored')
})

test('two authors starting from the same version get one success and one conflict', async () => {
  const one = await call(policyUrl(), 'admin@example.com', { method: 'PUT', body: { policy: { disabledRules: [first] } }, ifMatch: '0' })
  assert.equal(one.status, 200)
  const stale = await call(policyUrl(), 'admin@example.com', { method: 'PUT', body: { policy: { disabledRules: [second] } }, ifMatch: '0' })
  assert.equal(stale.status, 409)
  assert.equal(stale.json.code, 'conflict')
  assert.equal(stale.json.current.token, '1')
  assert.equal((await call(policyUrl(), 'admin@example.com', { method: 'PUT', body: { policy: {} }, ifMatch: 'x y' })).status, 400)
  const retry = await call(policyUrl(), 'admin@example.com', {
    method: 'PUT',
    body: { policy: { disabledRules: [first, second] } },
    ifMatch: '1',
  })
  assert.equal(retry.json.version, 2)
  const history = (await call(policyUrl(), 'admin@example.com')).json.history
  assert.deepEqual(
    history.map((entry: { version: number }) => entry.version),
    [2, 1]
  )
  assert.equal(history[0].updatedBy.startsWith('act_'), true, 'who published, as the opaque actor id')
})

test('an unversioned .postscope.json can be published and is migrated', async () => {
  const saved = await call(policyUrl(), 'admin@example.com', { method: 'PUT', body: { policy: { disabledRules: [first.toLowerCase()] } } })
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.json.published.policy.disabledRules, [first])
})

test('the change summary and the finding impact describe what a policy does', () => {
  const before = { disabledRules: [first], severityOverrides: { [second]: 'info' as const } }
  const after = { disabledRules: [], severityOverrides: { [second]: 'critical' as const }, rulePacks: { enabled: ['iam-am' as const] } }
  const lines = summarizePolicyChange(before, after)
  assert.ok(lines.includes(`Switches ${first} back on`))
  assert.ok(lines.includes(`${second}: severity info to critical`))
  assert.ok(lines.includes('Pack iam-am: auto to on'))
  assert.deepEqual(summarizePolicyChange(after, after), [])
  assert.deepEqual(summarizePolicyChange(null, {}), [])

  const parsed = parseCollection(kitchenSinkCollection())
  const impact = findingImpact(parsed, { disabledRules: [first] }, {})
  assert.ok(
    impact.appear.some((item) => item.ruleId === first),
    'switching the rule back on adds its finding'
  )
  assert.deepEqual(impact.disappear, [])
  const reversed = findingImpact(parsed, {}, { disabledRules: [first] })
  assert.ok(reversed.disappear.some((item) => item.ruleId === first))
  const raised = findingImpact(parsed, {}, { severityOverrides: { [first]: 'critical' } })
  assert.deepEqual(raised.changed, [{ ruleId: first, from: 'warning', to: 'critical' }])
})
