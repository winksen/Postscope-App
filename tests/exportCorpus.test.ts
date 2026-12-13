import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runAudit } from '../src/lib/auditor'
import { buildComparisonMarkdown } from '../src/lib/compareReport'
import { compareCollections } from '../src/lib/compare'
import { buildJunitReport } from '../src/lib/junitReport'
import { parseCollection } from '../src/lib/parser'
import { buildJsonReport, buildMarkdownReport, buildReport, buildSarifReport, type ReportContext } from '../src/lib/reportExport'
import { applyReportProfile } from '../src/lib/reportPrivacy'
import { calculateScore } from '../src/lib/scorer'
import { FAKE } from './fixtures'

const BIDI = /[‪-‮⁦-⁩]/
const PAYLOADS = [
  '<script>alert(1)</script>',
  '"><img src=x onerror=alert(2)>',
  '[click](javascript:alert(3))',
  "=cmd|' /C calc'!A0",
  '@SUM(1+1)',
  'safe‮txt.exe⁦',
  '</testcase><testcase name="forged">',
]
const CANARIES = [FAKE.bearer, FAKE.password, FAKE.apiKey, FAKE.clientSecret, FAKE.refreshToken, FAKE.githubToken]

/** Every name, folder, description and many values carry a payload; every secret slot carries a canary. */
function hostile() {
  const item = PAYLOADS.map((payload, index) => ({
    name: payload,
    item: [
      {
        name: `${payload} ${index}`,
        event: [{ listen: 'test', script: { exec: [`pm.environment.set("accessToken", "${FAKE.refreshToken}")`] } }],
        request: {
          method: 'POST',
          description: payload,
          url: `http://login.example.test/oauth2/token?client_secret=${FAKE.clientSecret}&name=${encodeURIComponent(payload)}`,
          auth: { type: 'bearer', bearer: [{ key: 'token', value: FAKE.bearer }] },
          header: [
            { key: 'X-Api-Key', value: FAKE.apiKey },
            { key: 'X-Note', value: payload },
          ],
          body: {
            mode: 'urlencoded',
            urlencoded: [
              { key: 'grant_type', value: 'password' },
              { key: 'password', value: FAKE.password },
              { key: 'client_secret', value: FAKE.githubToken },
            ],
          },
        },
      },
    ],
  }))
  return { info: { name: PAYLOADS[0] }, item }
}

function context(extra: Partial<ReportContext> = {}): ReportContext {
  const json = hostile()
  const parsed = parseCollection(json)
  const findings = runAudit(parsed)
  return { parsed, findings, score: calculateScore(parsed, findings), appVersion: 't', sourceText: JSON.stringify(json), ...extra }
}

function exportsOf(ctx: ReportContext): Record<string, string> {
  const side = { parsed: ctx.parsed, findings: ctx.findings, score: ctx.score }
  return {
    // HTML, CSV and JUnit as the app and the CLI produce them, with the sharing profile applied.
    html: buildReport('html', ctx),
    markdown: buildMarkdownReport(ctx),
    sarif: buildSarifReport(ctx),
    json: buildJsonReport(ctx),
    junit: applyReportProfile('markdown', buildJunitReport([ctx]), ctx),
    csv: buildReport('identity-csv', ctx),
    comparison: buildComparisonMarkdown(compareCollections(side, side)),
  }
}

test('no export carries a secret canary', () => {
  for (const [format, text] of Object.entries(exportsOf(context())))
    for (const canary of CANARIES) assert.ok(!text.includes(canary), `${format} contains ${canary.slice(0, 8)}`)
})

test('markup, links and formulas stay text', () => {
  const output = exportsOf(context())
  assert.ok(!/<script>alert|<img src=x/.test(output.html), 'html')
  assert.ok(!/(?<!\\)<script>|(?<!\\)\]\(javascript:/.test(output.markdown), 'markdown')
  assert.ok(!/<testcase name="forged">|<script>/.test(output.junit), 'junit')
  for (const line of output.csv.split('\r\n').join('\n').split('\n')) assert.ok(!/(^|,)"?[=+@]/.test(line), `csv: ${line}`)
})

test('bidirectional control characters do not reach documents people read', () => {
  const output = exportsOf(context())
  for (const format of ['html', 'markdown', 'junit', 'csv', 'comparison']) assert.ok(!BIDI.test(output[format]), format)
})

test('the external profile removes configured identifiers from every report', () => {
  const ctx = context({ privacy: { profile: 'external', internalIdentifiers: ['login.example.test'] } })
  for (const format of ['html', 'markdown', 'sarif', 'json', 'junit'] as const)
    assert.ok(!exportsOf(ctx)[format].includes('login.example.test'), format)
})
