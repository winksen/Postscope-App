import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { assessSource, parseSourceRecord, reconcileFetch, type SourceRecord } from '../src/lib/sourceProvenance'
import { fetchPostmanCollection } from '../cli/postmanFetch'

const sha = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`
const record = (over: Partial<SourceRecord> = {}): SourceRecord => ({
  source: 'postman-api',
  sourceId: '123-abc',
  digest: sha('response'),
  fileDigest: sha('file'),
  revision: '2026-01-01T00:00:00.000Z',
  fetchedAt: '2026-05-01T00:00:00.000Z',
  bytes: 10,
  ...over,
})
const at = (iso: string) => new Date(iso)

test('a file that matches the download and was checked recently is the current source', () => {
  const result = assessSource(record(), sha('file'), at('2026-05-01T10:00:00.000Z'))
  assert.equal(result.state, 'current')
  assert.equal(result.isDownloadedInput, true)
  assert.match(result.lines.join('\n'), /Source: Postman API collection 123-abc/)
  assert.match(result.lines.join('\n'), /Revision: 2026-01-01/)
})

test('an old check is stale and says what to do, and the limit is configurable', () => {
  const stale = assessSource(record(), sha('file'), at('2026-05-03T00:00:00.000Z'))
  assert.equal(stale.state, 'stale')
  assert.equal(stale.ageHours, 48)
  assert.match(stale.lines.join('\n'), /Fetch it again before relying on this scan/)
  assert.equal(assessSource(record(), sha('file'), at('2026-05-03T00:00:00.000Z'), 72).state, 'current')
})

test('an edited copy is a locally modified copy, never described as the source', () => {
  const result = assessSource(record(), sha('edited'), at('2026-05-01T01:00:00.000Z'))
  assert.equal(result.state, 'locally-modified')
  assert.equal(result.isDownloadedInput, false)
  assert.match(result.lines.join('\n'), /locally modified copy and is not the source/)
})

test('a record without a file digest cannot prove the file is unchanged', () => {
  const result = assessSource(record({ fileDigest: undefined }), sha('file'), at('2026-05-01T01:00:00.000Z'))
  assert.equal(result.state, 'unverified')
  assert.equal(result.isDownloadedInput, false)
})

test('a retry or a scheduled re-check of unchanged content keeps the revision and only moves the check time', () => {
  const first = record()
  const retry = record({ fetchedAt: '2026-05-02T00:00:00.000Z' })
  const result = reconcileFetch(first, retry)
  assert.equal(result.revision, 'same')
  assert.equal(result.record.fetchedAt, first.fetchedAt)
  assert.equal(result.record.lastCheckedAt, retry.fetchedAt)
  assert.equal(result.record.digest, first.digest)
  const aged = assessSource(result.record, sha('file'), at('2026-05-02T05:00:00.000Z'))
  assert.equal(aged.state, 'current', 'the age counts from the last check')
  assert.match(aged.lines[1], /last checked 2026-05-02/)
})

test('changed content is a new revision, a first fetch is first, and another source never reconciles', () => {
  assert.equal(reconcileFetch(record(), record({ digest: sha('other'), fetchedAt: '2026-05-02T00:00:00.000Z' })).revision, 'new')
  assert.equal(reconcileFetch(null, record()).revision, 'first')
  assert.equal(reconcileFetch(record(), record({ sourceId: 'other' })).revision, 'first')
})

test('records are validated when read', () => {
  assert.ok(parseSourceRecord(JSON.parse(JSON.stringify(record()))))
  for (const bad of [
    null,
    3,
    {},
    { ...record(), source: 'x' },
    { ...record(), digest: 'md5:abc' },
    { ...record(), fetchedAt: 'not a date' },
    { ...record(), sourceId: '' },
  ])
    assert.equal(parseSourceRecord(bad), null)
  assert.equal(parseSourceRecord({ ...record(), lastCheckedAt: 'nonsense' })?.lastCheckedAt, undefined)
})

test('a real fetch result gives a record whose file digest matches the written text', async () => {
  const collection = { info: { name: 'C' }, item: [] }
  const result = await fetchPostmanCollection({
    id: 'x',
    apiKey: 'k'.repeat(20),
    fetchImpl: (async () => new Response(JSON.stringify({ collection }))) as never,
  })
  assert.ok(result.ok)
  if (!result.ok) return
  const parsed = parseSourceRecord(result.metadata)
  assert.ok(parsed)
  assert.equal(parsed?.fileDigest, sha(result.text))
  assert.equal(assessSource(parsed as SourceRecord, sha(result.text), new Date(result.metadata.fetchedAt)).state, 'current')
})

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-prov-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))
const LOADER = pathToFileURL(path.resolve('node_modules/tsx/dist/loader.mjs')).href
function cli(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, ['--import', LOADER, path.resolve('cli/postscope.ts'), ...args], {
    encoding: 'utf8',
    cwd: tmp,
    env: { ...process.env, NODE_OPTIONS: '', POSTMAN_API_KEY: '', ...env },
  })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

test('fetch status works offline: current, locally modified, stale and unknown', () => {
  const file = path.join(tmp, 'api.json')
  const text = '{"info":{"name":"C"},"item":[]}'
  fs.writeFileSync(file, text)
  const now = new Date().toISOString()
  const write = (over: Partial<SourceRecord>) =>
    fs.writeFileSync(`${file}.fetch.json`, JSON.stringify(record({ fileDigest: sha(text), fetchedAt: now, ...over })))
  write({})
  const current = cli(['fetch', 'status', file])
  assert.equal(current.code, 0, current.stderr)
  assert.match(current.stdout, /Status: current/)
  fs.writeFileSync(file, `${text} `)
  const modified = cli(['fetch', 'status', file])
  assert.equal(modified.code, 1)
  assert.match(modified.stdout, /Status: locally-modified/)
  fs.writeFileSync(file, text)
  write({ fetchedAt: '2020-01-01T00:00:00.000Z' })
  assert.match(cli(['fetch', 'status', file]).stdout, /Status: stale/)
  assert.equal(cli(['fetch', 'status', file, '--max-age-hours', '99999999']).code, 0)
  fs.rmSync(`${file}.fetch.json`)
  const unknown = cli(['fetch', 'status', file])
  assert.equal(unknown.code, 1)
  assert.match(unknown.stdout, /No fetch record/)
})

test('a fetch is refused before any request when the output was edited after download or has no record', () => {
  const key = ['k', 'e', 'y'].join('').repeat(8)
  const file = path.join(tmp, 'guard.json')
  fs.writeFileSync(file, 'hand written')
  const noRecord = cli(['fetch', 'postman', '--collection', 'x', '--output', file], { POSTMAN_API_KEY: key })
  assert.equal(noRecord.code, 2)
  assert.match(noRecord.stderr, /already exists and has no fetch record/)
  fs.writeFileSync(`${file}.fetch.json`, JSON.stringify(record({ fileDigest: sha('what was downloaded') })))
  const edited = cli(['fetch', 'postman', '--collection', 'x', '--output', file], { POSTMAN_API_KEY: key })
  assert.equal(edited.code, 2)
  assert.match(edited.stderr, /was changed after it was downloaded/)
  assert.equal(fs.readFileSync(file, 'utf8'), 'hand written', 'the edited file is untouched')
  assert.ok(!edited.stderr.includes(key))
})
