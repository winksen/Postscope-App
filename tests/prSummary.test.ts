import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { safeText, summarizeReport } from '../src/lib/prSummary'
import { buildJsonReport } from '../src/lib/reportExport'
import { parseCollection } from '../src/lib/parser'
import { runAudit } from '../src/lib/auditor'
import { calculateScore } from '../src/lib/scorer'
import { FAKE, kitchenSinkCollection } from './fixtures'

function report(): string {
  const parsed = parseCollection(kitchenSinkCollection())
  const findings = runAudit(parsed)
  return buildJsonReport({ parsed, findings, score: calculateScore(parsed, findings), appVersion: '0.5.6' })
}

test('a report becomes a bounded summary with counts, rules and the provenance digests', () => {
  const result = summarizeReport(report())
  assert.ok(result.ok)
  if (!result.ok) return
  assert.match(result.markdown, /^## PostScope summary/)
  assert.match(result.markdown, /Score \d+\/100\. \d+ critical/)
  assert.match(result.markdown, /\| critical \| HARDCODED/)
  assert.match(result.markdown, /not scanned again here, and the pull request code was not run/)
  for (const secret of Object.values(FAKE)) assert.ok(!result.markdown.includes(secret))
  assert.ok(result.markdown.split('\n').length < 60)
})

test('the limit on listed rules is honored and the remainder is counted', () => {
  const result = summarizeReport(report(), { maxFindings: 2 })
  assert.ok(result.ok)
  if (result.ok) assert.match(result.markdown, /\d+ more rule\(s\) are in the uploaded report/)
})

test('text from the artifact cannot add a link, a mention, a heading, markup or control characters', () => {
  const hostile = '[click](https://evil.example) @everyone <img src=x onerror=alert(1)> # heading `code` ‮\u0007 ![i](x)'
  const text = safeText(hostile)
  assert.ok(!/\]\(/.test(text), 'no link syntax')
  assert.ok(!text.includes('@everyone'))
  assert.ok(!text.includes('<'), 'angle brackets become entities')
  assert.ok(![...text].some((char) => char === String.fromCharCode(7) || char === String.fromCharCode(0x202e)))
  assert.ok(!text.includes('://'))
  assert.equal(safeText('x'.repeat(500)).length, 120)
})

test('an artifact that is not a PostScope report, is oversize or is damaged is refused, not summarized', () => {
  for (const bad of [
    '{',
    '[]',
    '{}',
    '{"reportVersion":1}',
    JSON.stringify({ reportVersion: 2, tool: { name: 'Other' }, score: { total: 1 }, findings: [] }),
    JSON.stringify({ reportVersion: 2, tool: { name: 'PostScope' }, score: { total: 999 }, findings: [] }),
  ])
    assert.equal(summarizeReport(bad).ok, false, bad)
  assert.equal(summarizeReport(' '.repeat(5_000_001)).ok, false)
})

test('fields the artifact adds are ignored, unknown rules are dropped and a forged severity is bounded to the known levels', () => {
  const forged = JSON.stringify({
    reportVersion: 2,
    tool: { name: 'PostScope' },
    score: { total: 100, extra: '<script>' },
    findings: [
      { ruleId: 'NOT_A_RULE', severity: 'critical', occurrences: [1] },
      { ruleId: 'HARDCODED_PASSWORD', severity: 'bogus', title: '<b>x</b>', occurrences: [{}, {}] },
    ],
    provenance: { policy: { digest: '<img>' }, input: { sha256: 'nothex' } },
  })
  const result = summarizeReport(forged)
  assert.ok(result.ok)
  if (!result.ok) return
  assert.ok(!result.markdown.includes('NOT\\_A\\_RULE') && !result.markdown.includes('NOT_A_RULE'))
  assert.ok(!result.markdown.includes('<'))
  assert.match(result.markdown, /\| critical \| HARDCODED\\_PASSWORD \| 2 \|/)
  assert.match(result.markdown, /Input unknown, policy unknown/)
})

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-summary-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))
const cli = (...args: string[]) => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'cli/postscope.ts', ...args], { encoding: 'utf8' })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

test('postscope summarize writes the summary and refuses bad input with exit 2', () => {
  const file = path.join(tmp, 'r.json')
  fs.writeFileSync(file, report())
  const out = path.join(tmp, 'summary.md')
  assert.equal(cli('summarize', file, '--output', out).code, 0)
  assert.match(fs.readFileSync(out, 'utf8'), /PostScope summary/)
  assert.match(cli('summarize', file).stdout, /PostScope summary/)
  fs.writeFileSync(path.join(tmp, 'bad.json'), '{"not":"a report"}')
  assert.equal(cli('summarize', path.join(tmp, 'bad.json')).code, 2)
  assert.equal(cli('summarize', path.join(tmp, 'missing.json')).code, 2)
  assert.equal(cli('summarize').code, 2)
  assert.equal(cli('summarize', file, '--max-findings', '99').code, 2)
})

// The two workflow templates carry the security model, so they are checked as text.
const read = (name: string) => fs.readFileSync(path.join('examples/ci', name), 'utf8')
const runBlocks = (text: string) => [...text.matchAll(/run: \|\n((?: {10}.*\n?)+)/g)].map((match) => match[1])

test('the untrusted scan workflow has no write permission, no secrets and no privileged trigger', () => {
  const scan = read('github-pr-scan.yml')
  assert.match(scan, /^on:\n {2}pull_request:/m)
  assert.ok(!/pull_request_target/.test(scan) && !/workflow_run/.test(scan))
  assert.match(scan, /^permissions:\n {2}contents: read\n/m)
  assert.ok(!/secrets\./.test(scan), 'no secret is passed to code from a pull request')
  assert.ok(!/(pull-requests|security-events|contents): write/.test(scan))
  assert.match(scan, /persist-credentials: false/)
  assert.match(scan, /uses: actions\/upload-artifact@v4[\s\S]*if-no-files-found/, 'reports are kept without SARIF upload')
  assert.match(scan, /profile: external/)
})

test('the trusted comment workflow never checks out or runs the pull request and never puts event text in a script', () => {
  const comment = read('github-pr-comment.yml')
  assert.match(comment, /workflow_run:/)
  assert.ok(!/pull_request_target/.test(comment))
  assert.match(comment, /pull-requests: write/)
  assert.ok(!/head_sha|head_branch|head_repository|pull_request\.head/.test(comment), 'the pull request ref is never named')
  const checkouts = [...comment.matchAll(/uses: actions\/checkout@v4\n((?: {8}.*\n)+)/g)].map((match) => match[1])
  assert.ok(checkouts.length > 0)
  for (const block of checkouts)
    assert.match(block, /repository: winksen\/Postscope-App/, 'only the pinned PostScope release is checked out')
  for (const block of runBlocks(comment)) assert.ok(!block.includes('${{'), 'no expression is expanded inside a script')
  assert.match(comment, /\*\[!0-9\]\*/, 'the pull request number is checked to be digits')
})
