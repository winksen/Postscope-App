import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
// @ts-expect-error plain ES module without type declarations
import { CORPUS } from '../scripts/benchCorpus.mjs'
import { parseCollection } from '../src/lib/parser'
import { runAuditDetailed } from '../src/lib/auditor'
import { attachEnvironments } from '../src/lib/environment'

type Case = {
  id: string
  packs: string[]
  build: (scale?: number) => { text: string; environments: string[] }
}
const cases = CORPUS as Case[]

test('the corpus has the intended cases', () => {
  assert.deepEqual(
    cases.map((c) => c.id),
    ['small', 'requests-6000', 'iam-heavy', 'deep-folders', 'long-bodies', 'many-environments']
  )
})

test('every case is deterministic', () => {
  for (const c of cases) {
    const first = c.build(0.05)
    const second = c.build(0.05)
    assert.equal(first.text, second.text, c.id)
    assert.deepEqual(first.environments, second.environments, c.id)
  }
})

test('every case switches on exactly the packs it stands for', () => {
  for (const c of cases) {
    const { text, environments } = c.build(0.05)
    const parsed = attachEnvironments(parseCollection(JSON.parse(text)), environments)
    const audited = runAuditDetailed(parsed)
    assert.deepEqual([...audited.packs].sort(), [...c.packs].sort(), c.id)
  }
})

test('the corpus source holds no realistic provider token in one piece', () => {
  assert.doesNotMatch(fs.readFileSync('scripts/benchCorpus.mjs', 'utf8'), /ghp_[A-Za-z0-9]{20,}/)
})
