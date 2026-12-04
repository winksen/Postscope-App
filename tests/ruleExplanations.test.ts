import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RULE_LIST } from '../src/lib/rules'
import { confidenceLine, explainRule } from '../src/lib/ruleExplanations'

test('every rule has an explanation with its basis, confidence, limits and remediation', () => {
  for (const rule of RULE_LIST) {
    const explanation = explainRule(rule.id)
    assert.equal(explanation.ruleId, rule.id)
    for (const key of ['why', 'applicability', 'limits', 'remediation'] as const)
      assert.ok(explanation[key].length > 20, `${rule.id} ${key}`)
    assert.ok(['literal', 'structure', 'pattern', 'absence'].includes(explanation.basis))
    assert.ok(['high', 'medium', 'low'].includes(explanation.confidence))
  }
})

test('a rule about something missing from the export is low confidence and never claims the control is absent', () => {
  for (const id of [
    'MISSING_AUTH',
    'OAUTH_PKCE_MISSING',
    'TOKEN_REVOCATION_NOT_COVERED',
    'LEAVER_SESSION_NOT_REVOKED',
    'PAM_CHECKOUT_WITHOUT_CHECKIN',
  ] as const) {
    const explanation = explainRule(id)
    assert.equal(explanation.basis, 'absence', id)
    assert.equal(explanation.confidence, 'low', id)
    assert.match(explanation.limits, /not the running service/)
    assert.match(explanation.limits, /not evidence that the control is missing/)
    assert.doesNotMatch(`${explanation.why} ${explanation.limits}`, /\b(proves?|proof that|confirms?) (the )?(service|production)/i)
  }
  assert.equal(explainRule('HARDCODED_PASSWORD').basis, 'literal')
  assert.equal(explainRule('HARDCODED_PASSWORD').confidence, 'high')
  assert.match(confidenceLine('MISSING_AUTH'), /^Confidence low: based on something missing from the export\.$/)
  assert.equal(explainRule('HIGH_ENTROPY_LITERAL').basis, 'pattern')
})

test('identity pack rules say when they apply', () => {
  assert.match(explainRule('JML_LEAVER_NOT_COVERED').applicability, /identity signals/)
  assert.equal(explainRule('GET_WITH_BODY').applicability, 'Applies to every collection.')
})
