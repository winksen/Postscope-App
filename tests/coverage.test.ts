import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildCoverage, coverageLines, noFindingsText } from '../src/lib/coverage'

const base = { requests: 4, audit: {}, packs: ['core'], active: 0, suppressed: 0 }

test('nothing found and nothing left out is a clean result', () => {
  const coverage = buildCoverage(base)
  assert.equal(coverage.verdict, 'clean')
  assert.equal(noFindingsText({ coverage }), 'No findings.')
  assert.deepEqual(coverage.packs.off, [])
  assert.ok(coverage.packs.notApplicable.length > 0, 'auto packs without identity signals are listed as not applicable')
})

test('disabled rules, switched off packs, suppressions, baselines and unresolved inputs make a clean result partial', () => {
  const cases = [
    { ...base, audit: { disabledRules: ['MISSING_AUTH'] } },
    { ...base, audit: { rulePacks: { disabled: ['iam-am', 'iam-iga', 'iam-pam', 'iam-platform'] } } },
    { ...base, suppressed: 3 },
    { ...base, baselined: 2 },
    { ...base, unresolved: ['environment Staging'] },
    { ...base, requests: 0 },
  ] as Parameters<typeof buildCoverage>[0][]
  for (const input of cases) {
    const coverage = buildCoverage(input)
    assert.equal(coverage.verdict, 'clean_with_gaps', JSON.stringify(input))
    assert.match(noFindingsText({ coverage }), /not a fully checked clean result/)
    assert.match(coverageLines(coverage).join('\n'), /Not checked or not shown/)
  }
})

test('a result with findings reports its gaps without calling itself clean', () => {
  const coverage = buildCoverage({ ...base, active: 2, suppressed: 1 })
  assert.equal(coverage.verdict, 'findings')
  assert.equal(coverage.gaps.length, 1)
  assert.equal(noFindingsText({ coverage }), 'No findings.')
})

test('clean with adapter gaps reads as partial', () => {
  const coverage = buildCoverage({ ...base, adapterGaps: ['Bruno collection: auth is only partly analyzed (x)'] })
  assert.equal(coverage.verdict, 'clean_with_gaps')
  assert.equal(coverage.analysis, 'partial')
  assert.equal(noFindingsText({ coverage }), 'No findings in what was analyzed.')
})
