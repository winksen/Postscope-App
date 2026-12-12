import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCustomRules, type CustomRuleSet } from '../src/lib/customRules'
import { DeadlineError, runWithDeadline, type TaskWorker } from '../src/lib/deadlineWorker'
import { parseCollection } from '../src/lib/parser'
import { parseExamples, runExamples, runWorkbench, type RuleExample } from '../src/lib/ruleWorkbench'

const set = (): CustomRuleSet => {
  const parsed = parseCustomRules([
    {
      id: 'CUSTOM_HTTPS',
      title: 'HTTPS only',
      description: 'd',
      recommendation: 'r',
      severity: 'warning',
      action: 'report',
      where: { folder: 'Public' },
      check: { selector: 'request.url', op: 'matches', value: '^https://' },
    },
  ])
  assert.ok(parsed.ok)
  return parsed.set
}
const example = (name: string, expect: 'report' | 'pass', url: string, folder = 'Public'): RuleExample => ({
  rule: 'CUSTOM_HTTPS',
  name,
  expect,
  url,
  folder,
})

test('positive and negative examples report missed matches and false positives', () => {
  const results = runExamples(set(), [
    example('plain', 'report', 'http://a.test'),
    example('secure', 'pass', 'https://a.test'),
    example('wrongly expected', 'pass', 'http://a.test'),
    example('outside the folder', 'report', 'http://a.test', 'Internal'),
    { rule: 'CUSTOM_NOPE', name: 'x', expect: 'pass' },
  ])
  assert.deepEqual(
    results.map((result) => result.outcome),
    ['ok', 'ok', 'false-positive', 'missed', 'unknown-rule']
  )
})

test('a preview lists matches and accepted requests, and a rule can be switched off', () => {
  const parsed = parseCollection({
    info: { name: 'c' },
    item: [
      {
        name: 'Public',
        item: [
          { name: 'bad', request: { method: 'GET', url: 'http://a.test' } },
          { name: 'good', request: { method: 'GET', url: 'https://a.test' } },
        ],
      },
    ],
  })
  const [rule] = runWorkbench(set(), [], parsed).rules
  assert.deepEqual(rule.matches, [{ request: 'bad', location: 'request.url matches' }])
  assert.ok(rule.passed.includes('good'))
  assert.deepEqual(rule.missingExamples, ['report', 'pass'])
  const [off] = runWorkbench(set(), [], parsed, ['CUSTOM_HTTPS']).rules
  assert.deepEqual([off.off, off.matched], [true, 0])
})

test('examples are validated before anything runs', () => {
  assert.equal(parseExamples({}).ok, false)
  assert.equal(parseExamples([{ rule: 'X', name: 'n', expect: 'maybe' }]).ok, false)
  assert.equal(parseExamples([{ rule: 'X', name: 'n', expect: 'pass', script: 'x' }]).ok, false)
  assert.equal(parseExamples([{ rule: 'X', name: 'n', expect: 'pass' }]).ok, true)
})

test('a run that does not answer is ended at the deadline', async () => {
  let ended = 0
  const silent = (): TaskWorker => ({ onmessage: null, onerror: null, postMessage: () => {}, terminate: () => void (ended += 1) })
  await assert.rejects(runWithDeadline(silent, {}, 10), DeadlineError)
  assert.equal(ended, 1)
})
