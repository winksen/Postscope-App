import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { BrunoInputFile } from '../src/lib/bruno/collection'
import { planBrunoRepairs, type BrunoLocation } from '../src/lib/bruno/evidence'
import { buildBrunoDownloads, downloadNames } from '../src/lib/bruno/repairDownloads'

const charge = [
  'meta {',
  '  name: Charge',
  '}',
  '',
  'headers {',
  '  X-Api-Key: corpus-api-key-0123456789abcdef',
  '}',
  '',
  'auth:bearer {',
  '  token: corpus-live-bearer-9f8e7d6c5b4a',
  '}',
  '',
].join('\n')
const refund = ['meta {', '  name: Refund', '}', '', 'auth:basic {', '  username: svc', '  password: hunter2-secret-value', '}', ''].join(
  '\n'
)

const files: BrunoInputFile[] = [
  { path: 'bruno.json', text: '{"version":"1","name":"E"}' },
  { path: 'billing/charge.bru', text: charge },
  { path: 'billing/refund.bru', text: refund },
]
const at = (file: string, line: number): BrunoLocation => ({ findingId: 'f', file, line, precision: 'entry', location: 'x' })
const plan = () => planBrunoRepairs(files, [at('billing/charge.bru', 6), at('billing/charge.bru', 10), at('billing/refund.bru', 7)])

test('applies selected edits per file', () => {
  const p = plan()
  assert.equal(p.safe.length, 3)
  const result = buildBrunoDownloads(files, p, p.safe)
  assert.equal(result.failed.length, 0)
  assert.equal(result.changed.length, 2)
  const byPath = new Map(result.changed.map((file) => [file.path, file.text]))
  const changedLines = (before: string, after: string) =>
    before.split('\n').flatMap((row, i) => (row === after.split('\n')[i] ? [] : [i + 1]))
  assert.deepEqual(changedLines(charge, byPath.get('billing/charge.bru')!), [6, 10])
  assert.deepEqual(changedLines(refund, byPath.get('billing/refund.bru')!), [7])
  assert.match(byPath.get('billing/charge.bru')!, /X-Api-Key: \{\{xApiKey\}\}/)
})

test('only the selected edits are applied', () => {
  const p = plan()
  const result = buildBrunoDownloads(files, p, [p.safe[2]])
  assert.deepEqual(
    result.changed.map((file) => file.path),
    ['billing/refund.bru']
  )
})

test('a stale edit fails with its reason and changes nothing', () => {
  const p = plan()
  const changed = files.map((file) =>
    file.path === 'billing/refund.bru' ? { ...file, text: file.text.replace('password:', 'secret:') } : file
  )
  const result = buildBrunoDownloads(changed, p, p.safe)
  assert.equal(result.failed.length, 1)
  assert.equal(result.failed[0].edit.file, 'billing/refund.bru')
  assert.ok(result.failed[0].reason.length > 0)
  assert.deepEqual(
    result.changed.map((file) => file.path),
    ['billing/charge.bru']
  )
})

test('an edit that is not in the plan is refused', () => {
  const p = plan()
  const result = buildBrunoDownloads(files, { ...p, safe: [p.safe[0]] }, [p.safe[1]])
  assert.equal(result.changed.length, 0)
  assert.equal(result.failed.length, 1)
})

test('one failed edit leaves its whole file unchanged and reports every edit of it', () => {
  const p = plan()
  const changed = files.map((file) =>
    file.path === 'billing/charge.bru' ? { ...file, text: file.text.replace('token:', 'secret:') } : file
  )
  const result = buildBrunoDownloads(changed, p, p.safe)
  assert.deepEqual(
    result.changed.map((file) => file.path),
    ['billing/refund.bru']
  )
  const failed = result.failed.filter((item) => item.edit.file === 'billing/charge.bru')
  assert.equal(failed.length, 2)
  assert.ok(failed.some((item) => /not the expected entry/.test(item.reason)))
  assert.ok(failed.some((item) => /left unchanged/.test(item.reason)))
})

test('CRLF files keep their line endings and change only the edited lines', () => {
  const crlf = charge.replace(/\n/g, '\r\n')
  const input = [files[0], { path: 'billing/charge.bru', text: crlf }]
  const p = planBrunoRepairs(input, [at('billing/charge.bru', 6), at('billing/charge.bru', 10)])
  assert.equal(p.safe.length, 2)
  const result = buildBrunoDownloads(input, p, p.safe)
  assert.equal(result.failed.length, 0)
  const text = result.changed[0].text
  assert.equal(text.split('\r\n').length, crlf.split('\r\n').length)
  assert.equal(text.replace(/\r\n/g, '').includes('\n'), false)
  assert.match(text, /X-Api-Key: \{\{xApiKey\}\}\r\n/)
  assert.match(text, /token: \{\{token\}\}\r\n/)
})

test('download names stay plain unless two changed files share a base name', () => {
  assert.deepEqual([...downloadNames(['a/charge.bru', 'b/refund.bru']).values()], ['charge.bru', 'refund.bru'])
  assert.deepEqual(
    [...downloadNames(['billing/folder.bru', 'users/folder.bru', 'get.bru']).values()],
    ['billing__folder.bru', 'users__folder.bru', 'get.bru']
  )
})
