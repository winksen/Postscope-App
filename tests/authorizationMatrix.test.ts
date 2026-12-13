import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-matrix-'))
fs.writeFileSync(path.join(tmpRoot, 'index.html'), '<!doctype html>')
Object.assign(process.env, {
  LOGGING_MODE: 'hybrid',
  DATA_DIR: path.join(tmpRoot, 'data'),
  TRUST_PROXY: 'true',
  TRUSTED_USER_HEADER: 'X-Auth-Request-Email',
  TRUSTED_PROXY_PEERS: '127.0.0.1, ::1',
  TEAM_ADMINS: 'admin@example.com',
  RATE_LIMIT_WRITES_PER_MIN: '100000',
  RATE_LIMIT_READS_PER_MIN: '100000',
  LOG_LEVEL: 'error',
})

const { createRequestHandler } = await import('../server/requestPipeline')
const { resetProjectStore, setMembership } = await import('../server/projectStore')
const { actorId } = await import('../server/identity')
const { PROJECT_PATTERN_DIGEST, ROUTES } = await import('../server/routeCatalog')
const { can } = await import('../server/permissions')

const ROLES = ['viewer', 'contributor', 'reviewer', 'admin'] as const
const RECORD = '00000000-0000-4000-8000-000000000000'
let server: http.Server
let port = 0
let projectId = ''

const call = (method: string, pathname: string, as: string) =>
  new Promise<number>((resolve, reject) => {
    const headers: Record<string, string> = { 'X-Auth-Request-Email': as }
    const body = method === 'GET' ? undefined : '{}'
    if (body) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': String(body.length) })
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode ?? 0))
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })

const urlOf = (template: string) => {
  const filled = template.replace(':project', projectId).replace(':record', RECORD).replace(':destination', 'ops')
  return filled.startsWith('/api/collections') ? `${filled}?project=${projectId}` : filled
}

before(async () => {
  const handle = createRequestHandler({ mode: 'production', distDir: tmpRoot })
  server = http.createServer((req, res) => void handle(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
  const created = await new Promise<string>((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/projects',
        method: 'POST',
        headers: { 'X-Auth-Request-Email': 'admin@example.com', 'Content-Type': 'application/json' },
      },
      (res) => {
        let text = ''
        res.on('data', (chunk) => (text += chunk))
        res.on('end', () => resolve(JSON.parse(text).id))
      }
    )
    req.end('{"name":"Matrix"}')
  })
  projectId = created
  for (const role of ROLES) {
    const subject = `${role}@example.com`
    await setMembership(projectId, { type: 'user', actorId: actorId('proxy', subject), subject }, role, 'test')
  }
})

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  resetProjectStore()
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

const projectRoutes = ROUTES.filter((entry) => entry.path.includes(':project') || entry.path.startsWith('/api/collections'))

test('a person who is not a member is refused on every project route', async () => {
  for (const { method, path: template } of projectRoutes) {
    const status = await call(method, urlOf(template), 'outsider@example.com')
    assert.equal(status, 404, `${method} ${template} answered ${status} to an outsider`)
  }
})

test('every role without the action of a route is refused', async () => {
  for (const { method, path: template, access } of projectRoutes) {
    for (const role of ROLES) {
      if (can(role, access as never)) continue
      const status = await call(method, urlOf(template), `${role}@example.com`)
      // A review link answers 404 to everyone who may not open it, so it reveals nothing.
      assert.ok(status === 403 || status === 404, `${method} ${template} answered ${status} to a ${role}`)
    }
  }
})

test('the catalogue lists every path the server handles', () => {
  const source = (file: string) => fs.readFileSync(new URL(`../server/${file}`, import.meta.url), 'utf8')
  const listed = ROUTES.map((entry) => entry.path)
  const pattern = /\\\/api\\\/projects\(\?:.*\$\//.exec(source('projectApi.ts'))?.[0]
  assert.ok(pattern, 'the project route pattern was not found')
  assert.equal(
    createHash('sha256').update(pattern).digest('hex').slice(0, 16),
    PROJECT_PATTERN_DIGEST,
    'project routes changed: update ROUTES in server/routeCatalog.ts and its digest'
  )
  const matcher = new RegExp(pattern.slice(0, -1).replace(/^\\/, '^\\'))
  // Every segment named in the pattern has an entry, and every entry is matched by the pattern.
  const segments = pattern.replace(/\[[^\]]*\]/g, '').match(/[a-z]+(?:-[a-z]+)*/g) ?? []
  for (const word of new Set(segments.filter((entry) => !['api', 'projects'].includes(entry))))
    assert.ok(
      listed.some((entry) => entry.includes(word)) || word === 'notification',
      `project route segment "${word}" is not in the catalogue`
    )
  for (const entry of ROUTES.filter((route) => route.path.startsWith('/api/projects')))
    assert.ok(matcher.test(entry.path.replace(':project', 'prj_x').replace(':record', 'r').replace(':destination', 'ops')), entry.path)
  for (const file of ['apiHandlers.ts', 'projectApi.ts', 'ingestApi.ts'])
    for (const [, literal] of source(file).matchAll(/pathname\s*(?:===|!==)\s*'(\/api\/[^']+)'/g))
      assert.ok(listed.includes(literal), `${file}: ${literal} is not in the catalogue`)
})
