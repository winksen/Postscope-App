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
const TOKEN = ['glpat', 'abcdefghijklmnopqrstuvwxyz', '0123456789'].join('-')
const { gitlabClient, gitlabProvider, previewGitLabIssues, publishGitLabIssues, splitRepository } = await import('../server/gitlabIssues')
const { IssueClientError, listIssueLinks } = await import('../server/issuePublisher')
const { metadataDatabase } = await import('../server/projectStore')
const { RULE_LIST } = await import('../src/lib/rules')
const { pinnedRequest, OutboundRefused } = await import('../server/pinnedHttp')
type Request = Parameters<typeof pinnedRequest>[1] & { address: string; hostname: string }

const WF_A = 'fo1_' + 'a'.repeat(24)
const HOST = 'gitlab.corp.example'
const PATH = 'platform/api-specs'
const REPO = `${HOST}/${PATH}`
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }]

beforeEach(() => {
  process.env.GITLAB_ISSUE_TARGETS = JSON.stringify([{ project, host: HOST, path: PATH, token: TOKEN }])
  metadataDatabase().transaction((tx) =>
    tx.run(
      `INSERT INTO finding_occurrences (workflow_id, project_id, collection_id, fingerprint, rule_id, request_id, location, first_revision, last_revision, present, updated_at)
       VALUES (?, ?, 'col1', ?, ?, 'secret-request-name', 'zz-location-marker', 1, 1, 1, 1)`,
      WF_A,
      project,
      'f1'.repeat(32),
      RULE_LIST[0].id
    )
  )
})
after(() => {
  delete process.env.GITLAB_ISSUE_TARGETS
  delete process.env.WEBHOOK_INTERNAL_HOSTS
})

/** A stand-in for a GitLab instance behind the pinned transport. `lose` makes the next create succeed remotely and then fail on the wire. */
function gitlab() {
  const issues: Array<{ iid: number; state: 'opened' | 'closed'; description: string; title: string }> = []
  const seen: Request[] = []
  const behaviour = { status: 0, headers: {} as Record<string, string>, lose: false }
  const transport = async (request: Request & { path: string }) => {
    seen.push(request)
    if (behaviour.status)
      return { status: behaviour.status, headers: behaviour.headers, text: JSON.stringify({ message: `token ${TOKEN} rejected` }) }
    const body = request.body ? JSON.parse(request.body) : {}
    const reply = (status: number, json: unknown) => ({ status, headers: {} as Record<string, string>, text: JSON.stringify(json) })
    if (request.method === 'GET')
      return reply(
        200,
        issues.map(({ iid, state, description }) => ({ iid, state, description }))
      )
    if (request.method === 'POST') {
      const made = { iid: issues.length + 1, state: 'opened' as const, description: body.description, title: body.title }
      issues.push(made)
      if (behaviour.lose) {
        behaviour.lose = false
        throw new Error('socket hang up')
      }
      return reply(201, made)
    }
    const found = issues.find((issue) => request.path.endsWith(`/issues/${issue.iid}`))
    if (!found) return reply(404, {})
    found.description = body.description
    return reply(200, found)
  }
  return {
    issues,
    seen,
    behaviour,
    client: gitlabClient({ host: HOST, token: TOKEN }, { lookup: publicLookup, transport: transport as never }),
  }
}
const input = (digest?: string) => ({
  repo: REPO,
  workflowIds: [WF_A],
  previewDigest: digest ?? previewGitLabIssues(project, REPO, [WF_A]).digest,
})
const occurrenceState = () => JSON.stringify(metadataDatabase().transaction((tx) => tx.all('SELECT * FROM finding_occurrences')))

test('a GitLab project is written host/group/project and must be configured for this PostScope project', () => {
  assert.deepEqual(splitRepository('gitlab.com/group/sub/project'), { host: 'gitlab.com', path: 'group/sub/project' })
  assert.equal(splitRepository('project'), null)
  assert.equal(splitRepository('gitlab.com/onlyone'), null)
  assert.throws(() => previewGitLabIssues(project, 'nonsense', [WF_A]), /host\/group\/project/)
  assert.throws(() => previewGitLabIssues(project, `${HOST}/other/project`, [WF_A]), /not configured/)
  assert.throws(() => previewGitLabIssues(project, `other.example/${PATH}`, [WF_A]), /not configured/)
  process.env.GITLAB_ISSUE_TARGETS = JSON.stringify([{ project: 'prj_ffffffffffffffff', host: HOST, path: PATH, token: TOKEN }])
  assert.throws(() => previewGitLabIssues(project, REPO, [WF_A]), /not configured/, 'a target belongs to one project')
  process.env.GITLAB_ISSUE_TARGETS = 'not json'
  assert.throws(() => previewGitLabIssues(project, REPO, [WF_A]), /not configured/)
  process.env.GITLAB_ISSUE_TARGETS = JSON.stringify([
    { project, path: 'a/b', token: 'short' },
    { project, path: 'a/b', token: TOKEN },
  ])
  assert.equal(
    previewGitLabIssues(project, 'gitlab.com/a/b', [WF_A]).provider,
    'gitlab',
    'the host defaults to gitlab.com and a short token is ignored'
  )
})

test('the same redacted issue text is used, with GitLab addressing', async () => {
  const g = gitlab()
  const preview = previewGitLabIssues(project, REPO, [WF_A])
  assert.equal(preview.items[0].plan, 'create')
  for (const leaked of ['secret-request-name', 'zz-location-marker', 'col1']) assert.ok(!preview.items[0].body.includes(leaked))
  const result = await publishGitLabIssues(project, input(), 'usr', { client: g.client })
  assert.deepEqual(
    result.outcomes.map((o) => o.action),
    ['created']
  )
  const [list, create] = g.seen
  assert.equal(list.method, 'GET')
  assert.match(list.url, /^https:\/\/gitlab\.corp\.example\/api\/v4\/projects\/platform%2Fapi-specs\/issues\?labels=postscope&state=all/)
  assert.equal(create.headers['PRIVATE-TOKEN'], TOKEN)
  assert.equal(JSON.parse(create.body ?? '{}').labels, 'postscope')
  assert.equal(listIssueLinks(project)[0].provider, 'gitlab')
  const again = await publishGitLabIssues(project, input(), 'usr', { client: g.client })
  assert.deepEqual(
    again.outcomes.map((o) => o.action),
    ['unchanged']
  )
  assert.equal(g.issues.length, 1)
})

test('a network failure after the issue was created, then a retry, produces no duplicate', async () => {
  const g = gitlab()
  g.behaviour.lose = true
  const first = await publishGitLabIssues(project, input(), 'usr', { client: g.client })
  assert.equal(first.stopped?.kind, 'unavailable')
  assert.equal(g.issues.length, 1)
  const retry = await publishGitLabIssues(project, input(), 'usr', { client: g.client })
  assert.deepEqual(
    retry.outcomes.map((o) => o.action),
    ['adopted']
  )
  assert.equal(g.issues.length, 1, 'still one issue')
})

test('rate limits, denial and outages are told apart, with the retry time, and never leak the token or touch the finding', async () => {
  const before = occurrenceState()
  const run = async (status: number, headers: Record<string, string> = {}) => {
    const g = gitlab()
    g.behaviour.status = status
    g.behaviour.headers = headers
    const result = await publishGitLabIssues(project, input(), 'usr', { client: g.client })
    assert.ok(!JSON.stringify(result).includes(TOKEN))
    assert.equal(g.issues.length, 0)
    return result.stopped
  }
  assert.deepEqual(await run(429, { 'retry-after': '45' }), {
    kind: 'rate-limit',
    reason: 'GitLab is rate limiting this credential.',
    retryAfterSeconds: 45,
  })
  assert.equal((await run(429))?.retryAfterSeconds, undefined)
  assert.equal((await run(401))?.kind, 'denied')
  assert.equal((await run(403))?.kind, 'denied')
  assert.equal((await run(404))?.kind, 'not-found')
  assert.equal((await run(400))?.kind, 'invalid')
  assert.equal((await run(502))?.kind, 'unavailable')
  assert.equal((await run(302, { location: 'https://evil.example.com' }))?.kind, 'invalid')
  assert.equal(occurrenceState(), before)
  assert.equal(listIssueLinks(project).length, 0)
})

test('self-managed hosts obey the outbound policy: private answers, rebinding, addresses and other hosts are refused', async () => {
  const seen: unknown[] = []
  const transport = (async (request: unknown) => (seen.push(request), { status: 200, headers: {}, text: '[]' })) as never
  const target = { host: HOST, internal: false }
  const request = { url: `https://${HOST}/api/v4/x`, method: 'GET' as const, headers: {} }
  for (const address of ['10.0.0.5', '127.0.0.1', '169.254.169.254', '::1'])
    await assert.rejects(
      pinnedRequest(target, request, { lookup: async () => [{ address, family: address.includes(':') ? 6 : 4 }], transport }),
      OutboundRefused,
      address
    )
  await assert.rejects(
    pinnedRequest(target, request, {
      lookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ],
      transport,
    }),
    OutboundRefused,
    'mixed answers'
  )
  await assert.rejects(
    pinnedRequest(target, { ...request, url: 'https://other.example/api/v4/x' }, { lookup: publicLookup, transport }),
    /configured host/
  )
  await assert.rejects(
    pinnedRequest(target, { ...request, url: 'http://gitlab.corp.example/x' }, { lookup: publicLookup, transport }),
    /https/
  )
  await assert.rejects(
    pinnedRequest(target, { ...request, url: 'https://user:pw@gitlab.corp.example/x' }, { lookup: publicLookup, transport }),
    /credentials/
  )
  await assert.rejects(
    pinnedRequest({ host: '10.0.0.5', internal: false }, { ...request, url: 'https://10.0.0.5/x' }, { lookup: publicLookup, transport }),
    OutboundRefused
  )
  assert.equal(seen.length, 0, 'nothing was sent in any refused case')
  let lookups = 0
  const flip = async () => (lookups++ === 0 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }])
  await pinnedRequest(target, request, { lookup: flip, transport })
  assert.equal(lookups, 1)
  assert.equal((seen[0] as { address: string }).address, '93.184.216.34', 'the connection goes to the address that was checked')
})

test('through the client a refusal is reported as not sent, and an internal host is allowed only when the operator names it', async () => {
  const inner = gitlab()
  const privateLookup = async () => [{ address: '10.0.0.7', family: 4 }]
  const sent: unknown[] = []
  const transport = (async (request: unknown) => (sent.push(request), { status: 200, headers: {}, text: '[]' })) as never
  const refused = gitlabClient({ host: HOST, token: TOKEN }, { lookup: privateLookup, transport })
  await assert.rejects(
    refused.listLabeled(REPO),
    (error: Error) => error instanceof IssueClientError && /Not sent: .*private or loopback/.test(error.message)
  )
  assert.equal(sent.length, 0)
  process.env.WEBHOOK_INTERNAL_HOSTS = HOST
  const allowed = gitlabClient({ host: HOST, token: TOKEN }, { lookup: privateLookup, transport })
  assert.deepEqual(await allowed.listLabeled(REPO), [])
  assert.equal(sent.length, 1)
  void inner
})

test('a failing socket is reported as unavailable without the token', async () => {
  const client = gitlabClient(
    { host: HOST, token: TOKEN },
    {
      lookup: publicLookup,
      transport: (async () => {
        throw new Error(`connect ${TOKEN}`)
      }) as never,
    }
  )
  await assert.rejects(
    client.listLabeled(REPO),
    (error: Error) => error instanceof IssueClientError && error.kind === 'unavailable' && !error.message.includes(TOKEN)
  )
})

test('the API: provider selection, administrators only, and an unknown provider is refused', async () => {
  const body = { provider: 'gitlab', repo: REPO, workflowIds: [WF_A] }
  assert.equal((await call(`/api/projects/${project}/issues/preview`, 'dev@example.com', { method: 'POST', body })).status, 403)
  const preview = await call(`/api/projects/${project}/issues/preview`, asAdmin, { method: 'POST', body })
  assert.equal(preview.status, 200)
  assert.equal(preview.json.preview.provider, 'gitlab')
  assert.ok(!JSON.stringify(preview.json).includes(TOKEN))
  assert.equal(
    (await call(`/api/projects/${project}/issues/preview`, asAdmin, { method: 'POST', body: { ...body, provider: 'jira' } })).status,
    400
  )
  assert.equal(
    (await call(`/api/projects/${project}/issues/preview`, asAdmin, { method: 'POST', body: { ...body, provider: 'github' } })).status,
    400,
    'a gitlab path is not a github repository'
  )
  assert.equal(
    (await call(`/api/projects/${project}/issues/publish`, asAdmin, { method: 'POST', body: { ...body, previewDigest: 'stale' } })).status,
    409
  )
  void gitlabProvider
})
