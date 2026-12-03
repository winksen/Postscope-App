import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { environmentExport, kitchenSinkCollection } from './fixtures'
import { RULE_LIST } from '../src/lib/rules'

/**
 * Milestone C acceptance: the first complete secure team workflow, end to end against a real request handler:
 * sign-in, project isolation, two revisions, policy enforcement, environment selection, backup and restore.
 * docs/TEAM_FOUNDATION_ACCEPTANCE.md lists the same steps for a person following the documentation.
 */
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-acceptance-'))
const distDir = path.join(tmpRoot, 'dist')
const dataDir = path.join(tmpRoot, 'data')
fs.mkdirSync(distDir, { recursive: true })
fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>PostScope</title>')
Object.assign(process.env, {
  LOGGING_MODE: 'hybrid',
  DATA_DIR: dataDir,
  TRUST_PROXY: 'true',
  TRUSTED_USER_HEADER: 'X-Auth-Request-Email',
  TRUSTED_PROXY_PEERS: '127.0.0.1, ::1',
  TEAM_ADMINS: 'admin@example.com',
  RATE_LIMIT_WRITES_PER_MIN: '1000',
  RATE_LIMIT_READS_PER_MIN: '10000',
  LOG_LEVEL: 'error',
})

const { createRequestHandler } = await import('../server/requestPipeline')
const { resetProjectStore } = await import('../server/projectStore')
const { resetLibraryCache } = await import('../server/libraryStore')
const { flushAuditLog } = await import('../server/auditLog')
const { createBackup, verifyBackup, restoreBackup } = await import('../server/backup')

let server: http.Server
let port = 0
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

function call(pathname: string, as: string | null, options: { method?: string; body?: unknown; ifMatch?: string } = {}) {
  return new Promise<{ status: number; json: Json }>((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
    const headers: Record<string, string> = {}
    if (as) headers['X-Auth-Request-Email'] = as
    if (payload) headers['Content-Type'] = 'application/json'
    if (options.ifMatch !== undefined) headers['If-Match'] = options.ifMatch
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: options.method ?? 'GET', headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json: Json = null
        try {
          json = text ? JSON.parse(text) : null
        } catch {
          json = text
        }
        resolve({ status: res.statusCode ?? 0, json })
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
  await flushAuditLog()
  resetProjectStore()
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

const warning = RULE_LIST.filter((rule) => rule.severity === 'warning').map((rule) => rule.id)

test('the first complete secure team workflow', async () => {
  // 1. Sign-in: a request without an identity is refused; an administrator creates two projects.
  assert.ok([401, 403].includes((await call('/api/projects', null)).status), 'no identity, no access')
  const alpha = (await call('/api/projects', 'admin@example.com', { method: 'POST', body: { name: 'Alpha' } })).json.id as string
  const beta = (await call('/api/projects', 'admin@example.com', { method: 'POST', body: { name: 'Beta' } })).json.id as string
  for (const [project, subject, role] of [
    [alpha, 'dev@example.com', 'contributor'],
    [alpha, 'view@example.com', 'viewer'],
    [beta, 'other@example.com', 'contributor'],
  ]) {
    const added = await call(`/api/projects/${project}/members`, 'admin@example.com', { method: 'PUT', body: { subject, role } })
    assert.equal(added.status, 200, JSON.stringify(added.json))
  }

  // 2. Two revisions of one collection in Alpha.
  const rawJson = (host: string) =>
    JSON.stringify({
      ...kitchenSinkCollection(),
      info: { name: 'Billing', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
      variable: [{ key: 'host', value: host }],
    })
  const first = await call(`/api/collections?project=${alpha}`, 'dev@example.com', {
    method: 'POST',
    body: { rawJson: rawJson('a.example.com'), name: 'Billing' },
  })
  assert.equal(first.status, 201)
  const second = await call(`/api/collections?project=${alpha}`, 'dev@example.com', {
    method: 'POST',
    body: { rawJson: rawJson('b.example.com'), name: 'Billing', collectionId: first.json.collectionId },
  })
  assert.equal(second.json.revision, 2)
  const history = await call(`/api/collections/${second.json.id}/revisions?project=${alpha}`, 'dev@example.com')
  assert.equal(history.json.revisions.length, 2)

  // 3. Project isolation: Beta members and strangers see nothing of Alpha, and a viewer cannot change it.
  assert.equal((await call(`/api/collections?project=${alpha}`, 'other@example.com')).status, 404)
  assert.equal((await call(`/api/collections/${first.json.id}?project=${beta}`, 'other@example.com')).status, 404)
  assert.equal((await call(`/api/collections?project=${alpha}`, 'stranger@example.com')).status, 404)
  assert.equal(
    (
      await call(`/api/collections?project=${alpha}`, 'view@example.com', {
        method: 'POST',
        body: { rawJson: rawJson('c.example.com'), name: 'x' },
      })
    ).status,
    403
  )

  // 4. Policy: only an administrator publishes it, members read it, a conflicting edit is refused.
  const policy = { disabledRules: [warning[0]] }
  const published = await call(`/api/projects/${alpha}/policy`, 'admin@example.com', { method: 'PUT', body: { policy }, ifMatch: '0' })
  assert.equal(published.status, 200)
  assert.equal((await call(`/api/projects/${alpha}/policy`, 'dev@example.com', { method: 'PUT', body: { policy: {} } })).status, 403)
  assert.equal((await call(`/api/projects/${alpha}/policy`, 'dev@example.com')).json.published.policy.disabledRules[0], warning[0])
  assert.equal(
    (await call(`/api/projects/${alpha}/policy`, 'admin@example.com', { method: 'PUT', body: { policy: {} }, ifMatch: '0' })).status,
    409
  )

  // 5. Enforcement and environment selection in the command line: a governed CI run passes, a local override or a
  //    missing environment never turns into a silent pass.
  const work = path.join(tmpRoot, 'scan')
  fs.mkdirSync(work)
  const file = path.join(work, 'billing.postman_collection.json')
  fs.writeFileSync(file, rawJson('a.example.com'))
  fs.writeFileSync(path.join(work, 'staging.postman_environment.json'), JSON.stringify(environmentExport('Staging')))
  const deployment = path.join(work, 'deployment.json')
  fs.writeFileSync(deployment, JSON.stringify({ minimums: { requiredRules: [warning[1]] } }))
  const scan = (args: string[], ci = true) =>
    spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        'cli/postscope.ts',
        file,
        '--fail-on',
        'none',
        '--no-config',
        '-e',
        path.join(work, 'staging.postman_environment.json'),
        ...args,
      ],
      { encoding: 'utf8', cwd: process.cwd(), env: { ...process.env, CI: ci ? 'true' : '' } }
    )
  const governed = scan(['--deployment-policy', deployment, '--require-governed', '--use-environment', 'Staging'])
  assert.equal(governed.status, 0, governed.stderr)
  assert.equal(scan(['--deployment-policy', deployment, '--require-governed'], false).status, 1, 'a local run is not trusted')
  const missing = scan(['--deployment-policy', deployment, '--require-governed', '--use-environment', 'QA'])
  assert.equal(missing.status, 1, 'an unknown environment blocks the gate')
  assert.match(missing.stderr, /Unresolved input: environment "QA"/)

  // 6. Backup and restore: the backup verifies, restores into a new folder and carries the same counts; a second
  //    restore into the same folder is refused.
  await flushAuditLog()
  const backupDir = path.join(tmpRoot, 'backup')
  const manifest = await createBackup({ dataDir, outDir: backupDir })
  assert.ok(manifest.counts.projects >= 2)
  const verified = await verifyBackup(backupDir)
  assert.equal(verified.ok, true, JSON.stringify(verified))
  const restored = path.join(tmpRoot, 'restored')
  const report = await restoreBackup({ backupDir, targetDir: restored })
  assert.equal(report.counts.projects, manifest.counts.projects)
  await assert.rejects(restoreBackup({ backupDir, targetDir: restored }))
  resetLibraryCache()
})
