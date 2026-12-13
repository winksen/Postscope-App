import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCollection } from '../src/lib/parser'
import { findingImpact } from '../src/lib/policyDiff'
import { kitchenSinkCollection } from './fixtures'

test('a policy preview leaves the collection it was given unchanged and copies no request', () => {
  const parsed = parseCollection(kitchenSinkCollection())
  const before = JSON.stringify(parsed)
  const requests = parsed.requests
  const impact = findingImpact(parsed, {}, { disabledRules: ['HARDCODED_TOKEN'] })
  assert.ok(impact.disappear.some((entry) => entry.ruleId === 'HARDCODED_TOKEN'))
  assert.equal(JSON.stringify(parsed), before)
  assert.equal(parsed.requests, requests)
})
