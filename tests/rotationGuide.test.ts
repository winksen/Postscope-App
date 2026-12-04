import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isCredentialRule, providerFor, rotationGuidance, validateRotationInput } from '../src/lib/rotationGuide'
import { RULE_LIST } from '../src/lib/rules'

test('credential findings get guidance that says redaction does not revoke', () => {
  const guide = rotationGuidance('KNOWN_SECRET_PATTERN', 'header "Authorization" (GitHub token)')
  assert.ok(guide)
  assert.equal(guide.redactionDoesNotRevoke, true)
  assert.equal(guide.provider.id, 'github')
  assert.match(guide.steps[0], /does not revoke it/)
  assert.ok(guide.steps.some((step) => /Scan again/.test(step)))
  assert.match(guide.provider.console, /^https:\/\//)
})

test('providers are recognized from the pattern label, and everything else gets generic steps', () => {
  assert.equal(providerFor('body (AWS access key ID)').id, 'aws')
  assert.equal(providerFor('body (Stripe live key)').id, 'stripe')
  assert.equal(providerFor('body (Okta API token)').id, 'generic')
  assert.equal(providerFor(undefined).id, 'generic')
  assert.equal(providerFor('body (Okta API token)').console, '')
})

test('only credential rules have guidance, and every one of them exists', () => {
  assert.equal(rotationGuidance('INSECURE_HTTP'), null)
  assert.equal(rotationGuidance('NOT_A_RULE'), null)
  assert.ok(isCredentialRule('HARDCODED_PASSWORD'))
  const ids = new Set(RULE_LIST.map((rule) => rule.id))
  for (const id of ['HARDCODED_PASSWORD', 'HARDCODED_TOKEN', 'SECRET_IN_SCRIPT', 'KNOWN_SECRET_PATTERN', 'BASIC_AUTH_PLAINTEXT'])
    assert.ok(ids.has(id as never))
})

test('a rotation record names where it is documented and can never hold a credential', () => {
  assert.deepEqual(validateRotationInput({ state: 'acknowledged' }), { state: 'acknowledged' })
  assert.deepEqual(validateRotationInput({ state: 'rotated', reference: 'CHG-4521', note: 'Key replaced and old key deleted' }), {
    state: 'rotated',
    note: 'Key replaced and old key deleted',
    reference: 'CHG-4521',
  })
  assert.ok('problem' in validateRotationInput({ state: 'rotated' }), 'a rotation needs a reference or a note')
  assert.ok('problem' in validateRotationInput({ state: 'fixed' }))
  assert.ok('problem' in validateRotationInput({ state: 'rotated', note: 'new key is ' + ['ghp', 'a'.repeat(36)].join('_') }))
  assert.ok('problem' in validateRotationInput({ state: 'rotated', reference: 'A'.repeat(44) }), 'a long opaque string is refused')
  assert.ok('problem' in validateRotationInput({ state: 'rotated', note: 'x'.repeat(501) }))
})
