import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hotspots, profileCase, STAGES, type Timings } from '../scripts/profile'
import { cleanCollection } from './fixtures'

test('every stage is timed, cold and warm', () => {
  const { cold, warm } = profileCase(JSON.stringify(cleanCollection()), 1)
  for (const stage of STAGES) assert.ok(cold[stage] >= 0 && warm[stage] >= 0, stage)
})

test('hotspots are the largest stages that cover the share', () => {
  const warm = Object.fromEntries(STAGES.map((stage) => [stage, 1])) as Timings
  warm.audit = 80
  assert.deepEqual(hotspots(warm), ['audit'])
})
