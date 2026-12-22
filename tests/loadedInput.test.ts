import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { analyzeCollectionText, analyzeInput } from '../src/lib/analyzeCollection'
import { loadedInputBytes, type LoadedInput } from '../src/lib/loadedInput'
import { readBrunoDirectory } from '../server/brunoReader'

const raw = fs.readFileSync('tests/fixtures/corpus/postman.json', 'utf8')
const bruno = (): LoadedInput => ({ format: 'bruno', name: 'corpus', files: readBrunoDirectory('tests/fixtures/corpus/bruno').files })
const SECRET_RULES = ['HARDCODED_API_KEY', 'HARDCODED_AUTH_CREDENTIAL', 'HARDCODED_PASSWORD', 'BASIC_AUTH_PLAINTEXT']

test('postman input gives the same result as before', async () => {
  const before = await analyzeCollectionText(raw)
  const after = await analyzeInput({ format: 'postman', rawJson: raw, environments: [] })
  assert.deepEqual(after.findings, before.findings)
  assert.equal(after.parsed.requests.length, before.parsed.requests.length)
  assert.equal(after.adapter.id, 'postman')
  assert.equal(after.sourceLocations, undefined)
})

test('bruno input runs the Bruno adapter', async () => {
  const postman = await analyzeInput({ format: 'postman', rawJson: raw, environments: [] })
  const result = await analyzeInput(bruno())
  assert.equal(result.adapter.id, 'bruno')
  for (const rule of SECRET_RULES) {
    assert.ok(
      result.findings.some((f) => f.ruleId === rule),
      `${rule} found for Bruno`
    )
    assert.ok(postman.findings.some((f) => f.ruleId === rule))
  }
})

test('bruno findings carry source locations', async () => {
  const result = await analyzeInput(bruno())
  // Findings about the collection as a whole (no request evidence) have no file to point at.
  const withEvidence = result.findings.filter((f) => f.evidence?.some((e) => e.requestId))
  assert.ok(withEvidence.length >= SECRET_RULES.length)
  for (const finding of withEvidence) {
    const location = result.sourceLocations?.[finding.id]
    assert.ok(location, `location for ${finding.id}`)
    assert.ok(location.file.endsWith('.bru'), location.file)
    assert.ok(location.line >= 1)
  }
})

test('loadedInputBytes counts every file', () => {
  assert.equal(
    loadedInputBytes({
      format: 'bruno',
      name: 'x',
      files: [
        { path: 'a.bru', text: 'abc' },
        { path: 'b.bru', text: 'é' },
      ],
    }),
    5
  )
  assert.equal(loadedInputBytes({ format: 'postman', rawJson: '{}', environments: ['abcd', 'é'] }), 8)
})
