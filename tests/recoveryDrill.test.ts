import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runDrill } from '../scripts/recoveryDrill'

test('every recovery exercise succeeds on a small store', async () => {
  const steps = await runDrill(2, 3)
  assert.equal(steps.length, 4)
  for (const step of steps) assert.ok(step.ok, `${step.name}: ${step.note}`)
})
