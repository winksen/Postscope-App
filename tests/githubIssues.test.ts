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
const TOKEN = ['github', 'pat', 'abcdefghijklmnopqrstuvwxyz', '0123456789'].join('_')
const { previewIssues, publishIssues, githubClient, IssueClientError, listIssueLinks } = await import('../server/githubIssues')
const { metadataDatabase } = await import('../server/projectStore')
const { RULE_LIST } = await import('../src/lib/rules')
const { parseMarker, buildIssueDraft } = await import('../src/lib/issueHandoff')
const { containsSecretPattern } = await import('../src/lib/secretPatterns')
type RemoteIssue = { number: number; state: 'open' | 'closed'; body: string | null }

const RULE_A = RULE_LIST[0].id
const RULE_B = RULE_LIST[1].id
const WF_A = 'fo1_' + 'a'.repeat(24)
const WF_B = 'fo1_' + 'b'.repeat(24)
const REPO = 'acme/api-specs'

beforeEach(() => {
  process.env.GITHUB_ISSUE_REPOS = REPO
  process.env.GITHUB_ISSUE_TOKENS = `${project}:${REPO}:${TOKEN}`
  const db = metadataDatabase()
  for (const [wf, rule, fp] of [
    [WF_A, RULE_A, 'f1'],
    [WF_B, RULE_B, 'f2'],
  ])
    db.transaction((tx) =>
      tx.run(
        `INSERT INTO finding_occurrences (workflow_id, project_id, collection_id, fingerprint, rule_id, request_id, location, first_revision, last_revision, present, updated_at)
         VALUES (?, ?, 'col1', ?, ?, 'secret-request-name', 'zz-location-marker', 1, 1, 1, 1)`,
        wf,
        project,
        fp.repeat(32),
        rule
      )
    )
})
after(() => {
  delete process.env.GITHUB_ISSUE_REPOS
  delete process.env.GITHUB_ISSUE_TOKENS
})

/** A small in-memory tracker. `failNext` makes the next call fail as a given error; `loseResponse` creates the issue and then fails. */
function tracker() {
  const issues: Array<RemoteIssue & { title: string }> = []
  const calls: string[] = []
  const state = { failNext: null as null | InstanceType<typeof IssueClientError>, loseResponse: false, hidden: new Set<number>() }
  const client = {
    async listLabeled() {
      calls.push('list')
      if (state.failNext) throw state.failNext
      return issues.filter((issue) => !state.hidden.has(issue.number)).map(({ number, state: s, body }) => ({ number, state: s, body }))
    },
    async create(_repo: string, issue: { title: string; body: string }) {
      calls.push('create')
      if (state.failNext) throw state.failNext
      const made = { number: issues.length + 1, state: 'open' as const, body: issue.body, title: issue.title }
      issues.push(made)
      if (state.loseResponse) {
        state.loseResponse = false
        throw new IssueClientError('unavailable', 'GitHub did not answer in time.')
      }
      return made
    },
    async update(_repo: string, number: number, issue: { title: string; body: string }) {
      calls.push('update')
      if (state.failNext) throw state.failNext
      const found = issues.find((item) => item.number === number)
      if (!found) throw new IssueClientError('not-found', 'gone')
      found.body = issue.body
      found.title = issue.title
      return found
    },
  }
  return { issues, calls, state, client }
}

const occurrenceState = () =>
  JSON.stringify(metadataDatabase().transaction((tx) => tx.all('SELECT * FROM finding_occurrences ORDER BY workflow_id')))
const input = (ids = [WF_A], digest?: string) => ({
  repo: REPO,
  workflowIds: ids,
  previewDigest: digest ?? previewIssues(project, REPO, ids).digest,
})

test('the issue text comes from the rule catalog and the occurrence reference only', () => {
  const preview = previewIssues(project, REPO, [WF_A, WF_B])
  assert.equal(preview.items.length, 2)
  for (const item of preview.items) {
    assert.equal(item.plan, 'create')
    for (const leaked of ['secret-request-name', 'zz-location-marker', 'col1', 'f1f1', 'f2f2'])
      assert.ok(!item.body.includes(leaked) && !item.title.includes(leaked), `${leaked} is not in the issue`)
    assert.ok(!containsSecretPattern(item.body))
    assert.deepEqual(parseMarker(item.body), { projectId: project, workflowId: item.workflowId })
    assert.match(item.body, /holds no request data, evidence or secrets/)
  }
  assert.equal(buildIssueDraft({ projectId: project, workflowId: WF_A, ruleId: 'NOT_A_RULE' }).ok, false)
})

test('the repository must be on the operator allowlist and the project must have a credential for it', async () => {
  assert.throws(() => previewIssues(project, 'acme/other', [WF_A]), /allowlist/)
  assert.throws(() => previewIssues(project, 'not a repo', [WF_A]), /owner\/name/)
  process.env.GITHUB_ISSUE_REPOS = `${REPO},acme/other`
  assert.throws(() => previewIssues(project, 'acme/other', [WF_A]), /No credential/)
  process.env.GITHUB_ISSUE_TOKENS = ''
  assert.throws(() => previewIssues(project, REPO, [WF_A]), /No credential/)
  process.env.GITHUB_ISSUE_TOKENS = `${project}:${REPO}:${TOKEN}`
  assert.throws(() => previewIssues(project, REPO, []), /at least one/)
  assert.throws(
    () =>
      previewIssues(
        project,
        REPO,
        Array.from({ length: 26 }, (_, i) => `fo1_${String(i).padStart(24, '0')}`)
      ),
    /at most 25/
  )
})

test('publishing is refused unless it matches the preview', async () => {
  const t = tracker()
  await assert.rejects(
    publishIssues(project, { repo: REPO, workflowIds: [WF_A], previewDigest: 'wrong' }, 'usr', { client: t.client }),
    /Preview again/
  )
  const digest = previewIssues(project, REPO, [WF_A]).digest
  await assert.rejects(
    publishIssues(project, { repo: REPO, workflowIds: [WF_A, WF_B], previewDigest: digest }, 'usr', { client: t.client }),
    /Preview again/
  )
  assert.equal(t.calls.length, 0, 'nothing was sent')
})

test('repeated publication updates one issue and creates no second one', async () => {
  const t = tracker()
  const first = await publishIssues(project, input(), 'usr', { client: t.client })
  assert.deepEqual(
    first.outcomes.map((o) => o.action),
    ['created']
  )
  const second = await publishIssues(project, input(), 'usr', { client: t.client })
  assert.deepEqual(
    second.outcomes.map((o) => o.action),
    ['unchanged']
  )
  assert.equal(t.issues.length, 1)
  assert.equal(previewIssues(project, REPO, [WF_A]).items[0].plan, 'unchanged')
  // A changed body (the catalog text moved on) is an update of the same issue.
  metadataDatabase().transaction((tx) => tx.run("UPDATE issue_links SET body_digest = 'old' WHERE workflow_id = ?", WF_A))
  assert.equal(previewIssues(project, REPO, [WF_A]).items[0].plan, 'update')
  const third = await publishIssues(project, input(), 'usr', { client: t.client })
  assert.deepEqual(
    third.outcomes.map((o) => o.action),
    ['updated']
  )
  assert.equal(t.issues.length, 1)
  const both = await publishIssues(project, input([WF_A, WF_B]), 'usr', { client: t.client })
  assert.deepEqual(
    both.outcomes.map((o) => o.action),
    ['unchanged', 'created']
  )
  assert.equal(t.issues.length, 2)
})

test('a lost response after the issue was created does not produce a duplicate on the next run', async () => {
  const t = tracker()
  t.state.loseResponse = true
  const first = await publishIssues(project, input(), 'usr', { client: t.client })
  assert.equal(first.stopped?.kind, 'unavailable')
  assert.equal(t.issues.length, 1, 'the issue exists remotely')
  assert.equal(listIssueLinks(project).length, 0, 'but no link was recorded')
  const second = await publishIssues(project, input(), 'usr', { client: t.client })
  assert.deepEqual(
    second.outcomes.map((o) => o.action),
    ['adopted'],
    'found again by its marker'
  )
  assert.equal(t.issues.length, 1, 'still one issue')
  assert.equal(listIssueLinks(project).length, 1)
})

test('a rate limit or an outage stops the run, says so, and neither duplicates nor changes the findings', async () => {
  const t = tracker()
  const before = occurrenceState()
  t.state.failNext = new IssueClientError('rate-limit', 'GitHub is rate limiting this credential.', 60)
  const limited = await publishIssues(project, input([WF_A, WF_B]), 'usr', { client: t.client })
  assert.deepEqual(limited.stopped, { kind: 'rate-limit', reason: 'GitHub is rate limiting this credential.', retryAfterSeconds: 60 })
  assert.equal(t.issues.length, 0)
  t.state.failNext = new IssueClientError('unavailable', 'GitHub failed (503).')
  assert.equal((await publishIssues(project, input([WF_A, WF_B]), 'usr', { client: t.client })).stopped?.kind, 'unavailable')
  t.state.failNext = null
  const ok = await publishIssues(project, input([WF_A, WF_B]), 'usr', { client: t.client })
  assert.equal(ok.stopped, undefined)
  assert.equal(t.issues.length, 2)
  assert.equal(occurrenceState(), before, 'no finding changed')
})

test('denied permissions are reported and leave the local finding as it was', async () => {
  const t = tracker()
  const before = occurrenceState()
  t.state.failNext = new IssueClientError('denied', 'GitHub refused the credential or it lacks the Issues permission for this repository.')
  const result = await publishIssues(project, input(), 'usr', { client: t.client })
  assert.equal(result.stopped?.kind, 'denied')
  assert.match(result.stopped?.reason ?? '', /Issues permission/)
  assert.equal(occurrenceState(), before)
  assert.equal(listIssueLinks(project).length, 0)
})

test('an issue closed on GitHub is left closed, is not reopened or recreated, and the finding is unchanged', async () => {
  const t = tracker()
  await publishIssues(project, input(), 'usr', { client: t.client })
  t.issues[0].state = 'closed'
  const before = occurrenceState()
  assert.equal(previewIssues(project, REPO, [WF_A]).items[0].plan, 'unchanged', 'the preview does not know yet')
  const result = await publishIssues(project, input(), 'usr', { client: t.client })
  assert.deepEqual(
    result.outcomes.map((o) => o.action),
    ['closed-remotely']
  )
  assert.match(result.outcomes[0].reason ?? '', /finding here is unchanged/)
  assert.equal(t.issues.length, 1)
  assert.equal(t.issues[0].state, 'closed')
  assert.ok(!t.calls.slice(2).includes('create') && !t.calls.slice(2).includes('update'))
  assert.equal(occurrenceState(), before)
  assert.equal(previewIssues(project, REPO, [WF_A]).items[0].plan, 'closed-remotely')
  assert.equal(listIssueLinks(project)[0].remoteState, 'closed')
})

test('an issue that was deleted on GitHub is reported and the link and the finding are kept', async () => {
  const t = tracker()
  await publishIssues(project, input(), 'usr', { client: t.client })
  t.state.hidden.add(1)
  metadataDatabase().transaction((tx) => tx.run("UPDATE issue_links SET body_digest = 'old'"))
  t.issues.length = 0
  const before = occurrenceState()
  const result = await publishIssues(project, input(), 'usr', { client: t.client })
  assert.deepEqual(
    result.outcomes.map((o) => o.action),
    ['failed']
  )
  assert.match(result.outcomes[0].reason ?? '', /no longer exists/)
  assert.equal(occurrenceState(), before)
  assert.equal(listIssueLinks(project).length, 1)
})

test('the GitHub client talks only to the API host, never follows redirects and never leaks the token', async () => {
  const seen: Array<{ url: string; init: RequestInit }> = []
  const respond =
    (status: number, body: unknown, headers: Record<string, string> = {}) =>
    async (url: unknown, init?: RequestInit) => {
      seen.push({ url: String(url), init: init as RequestInit })
      return new Response(JSON.stringify(body), { status, headers })
    }
  const client = githubClient(
    TOKEN,
    respond(200, [
      { number: 3, state: 'open', body: 'x' },
      { number: 4, state: 'open', body: 'pr', pull_request: {} },
    ]) as never
  )
  assert.deepEqual(await client.listLabeled(REPO), [{ number: 3, state: 'open', body: 'x' }], 'pull requests are not issues')
  assert.match(seen[0].url, /^https:\/\/api\.github\.com\/repos\/acme\/api-specs\/issues\?labels=postscope&state=all/)
  assert.equal(seen[0].init.redirect, 'manual')
  assert.equal((seen[0].init.headers as Record<string, string>).Authorization, `Bearer ${TOKEN}`)
  const kind = async (status: number, headers: Record<string, string> = {}) => {
    try {
      await githubClient(TOKEN, respond(status, { message: `bad credentials ${TOKEN}` }, headers) as never).create(REPO, {
        title: 't',
        body: 'b',
        labels: [],
      })
      return 'ok'
    } catch (error) {
      assert.ok(!String((error as Error).message).includes(TOKEN))
      return (error as InstanceType<typeof IssueClientError>).kind
    }
  }
  assert.equal(await kind(401), 'denied')
  assert.equal(await kind(403), 'denied')
  assert.equal(await kind(403, { 'x-ratelimit-remaining': '0' }), 'rate-limit')
  assert.equal(await kind(403, { 'retry-after': '30' }), 'rate-limit')
  assert.equal(await kind(429), 'rate-limit')
  assert.equal(await kind(404), 'not-found')
  assert.equal(await kind(422), 'invalid')
  assert.equal(await kind(302, { location: 'https://evil.example.com' }), 'invalid')
  assert.equal(await kind(503), 'unavailable')
  const down = githubClient(TOKEN, (async () => {
    throw new Error(`connect ${TOKEN}`)
  }) as never)
  await assert.rejects(down.listLabeled(REPO), (error: Error) => !error.message.includes(TOKEN))
})

test('the API: only administrators preview and publish, and a mismatch is a conflict', async () => {
  const body = { repo: REPO, workflowIds: [WF_A] }
  for (const who of ['dev@example.com', 'rev@example.com', 'view@example.com']) {
    assert.equal((await call(`/api/projects/${project}/issues/preview`, who, { method: 'POST', body })).status, 403, who)
    assert.equal((await call(`/api/projects/${project}/issues`, who)).status, 403, who)
  }
  const preview = await call(`/api/projects/${project}/issues/preview`, asAdmin, { method: 'POST', body })
  assert.equal(preview.status, 200)
  assert.equal(preview.json.preview.items[0].plan, 'create')
  assert.ok(!JSON.stringify(preview.json).includes(TOKEN))
  const stale = await call(`/api/projects/${project}/issues/publish`, asAdmin, { method: 'POST', body: { ...body, previewDigest: 'nope' } })
  assert.equal(stale.status, 409)
  assert.equal(
    (await call(`/api/projects/${project}/issues/preview`, asAdmin, { method: 'POST', body: { repo: 'acme/other', workflowIds: [WF_A] } }))
      .status,
    400
  )
  assert.deepEqual((await call(`/api/projects/${project}/issues`, asAdmin)).json.links, [])
})
