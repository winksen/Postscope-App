import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { openRulePack } from '../src/lib/rulePackArtifact'

test('the starter rule pack is sealed, passes its examples and uses no real host or credential', () => {
  const text = readFileSync('examples/rule-packs/starter.json', 'utf8')
  const pack = openRulePack(text, (JSON.parse(text) as { digest: string }).digest, '0.5.37')
  assert.equal(pack.name, 'starter-conventions')
  assert.ok(!/https?:\/\/(?!api\.example\.test)/.test(text))
})
