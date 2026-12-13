import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Finding } from '../src/lib/auditor'
import { parseCollection } from '../src/lib/parser'
import { buildSarifReport, MAX_SARIF_RESULT_BYTES } from '../src/lib/reportExport'
import { calculateScore } from '../src/lib/scorer'
import { cleanCollection } from './fixtures'

test('an oversized SARIF report is cut with a notice that results were left out', () => {
  const parsed = parseCollection(cleanCollection())
  const finding: Finding = {
    id: 'MISSING_AUTH',
    ruleId: 'MISSING_AUTH',
    severity: 'warning',
    category: 'auth' as Finding['category'],
    title: 'No auth',
    description: '',
    recommendation: 'x'.repeat(20_000),
    affected: Array.from({ length: 1000 }, (_, index) => `request-${index}`),
  }
  const text = buildSarifReport({ parsed, findings: [finding], score: calculateScore(parsed, [finding]), appVersion: 't' })
  const run = JSON.parse(text).runs[0]
  assert.ok(run.results.length < 1000)
  assert.ok(JSON.stringify(run.results).length < MAX_SARIF_RESULT_BYTES + 50_000)
  assert.match(run.invocations[0].toolExecutionNotifications[0].message.text, /more result\(s\) were not written/)
})
