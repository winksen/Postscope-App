import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'

test('each objective cites evidence that exists, and unmeasured targets say so', () => {
  const guide = readFileSync('docs/SERVICE_OBJECTIVES.md', 'utf8')
  const rows = guide
    .split('## Objectives')[1]
    .split('Excluded')[0]
    .split('\n')
    .filter((line) => line.startsWith('| '))
    .slice(1)
  assert.equal(rows.length, 4)
  for (const row of rows) {
    const cells = row.split('|').map((cell) => cell.trim())
    const evidence = cells[4].replace(/`/g, '')
    assert.ok(existsSync(`docs/${evidence}`), evidence)
  }
  assert.match(guide, /Availability.*\*\*Not measured\*\*/)
  assert.match(guide, /not contractual commitments/)
})
