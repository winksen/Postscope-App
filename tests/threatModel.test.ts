import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'

const rows = readFileSync(new URL('../docs/THREAT_MODEL.md', import.meta.url), 'utf8')
  .split(/\r?\n/)
  .filter((line) => /^\| T\d+ \|/.test(line))
  .map((line) => {
    const [id, boundary, owner, misuse, control, tests, impact, status] = line
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim())
    return { id, boundary, owner, misuse, control, tests, impact, status }
  })

test('every boundary has an owner, a misuse case and tests that exist', () => {
  assert.ok(rows.length >= 10)
  for (const row of rows) {
    assert.ok(row.owner && row.misuse && row.control, row.id)
    const files = [...row.tests.matchAll(/`([^`]+\.test\.ts)`/g)].map((match) => match[1])
    assert.ok(files.length > 0, `${row.id} names no test`)
    for (const file of files) assert.ok(existsSync(new URL(file, import.meta.url)), `${row.id}: ${file}`)
  }
})

test('no high impact threat is left open', () => {
  assert.deepEqual(
    rows.filter((row) => row.impact === 'high' && row.status === 'open').map((row) => row.id),
    []
  )
})
