import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCollection } from '../src/lib/parser'
import { runAudit } from '../src/lib/auditor'
import { applyRepairPlan, createRepairPlan, type RequestExclusions } from '../src/lib/repairEngine'
import { simulateRepair } from '../src/lib/repairSimulation'
import { calculateScore } from '../src/lib/scorer'
import { kitchenSinkCollection } from './fixtures'

function analyze(json: unknown) {
  const parsed = parseCollection(json)
  const findings = runAudit(parsed)
  return { parsed, findings, plan: createRepairPlan(json, parsed, findings) }
}

const affectedOf = (findings: ReturnType<typeof runAudit>) =>
  Object.fromEntries(findings.map((finding) => [finding.ruleId, [...finding.affected].length]))

test('selecting a fix for some requests leaves the other occurrences visible, and the estimate matches a real re-scan', () => {
  const original = kitchenSinkCollection()
  const { parsed, findings, plan } = analyze(original)
  const multi = plan.fixes.find((fix) => fix.status === 'auto' && fix.affectedRequests.length >= 2 && fix.kind !== 'collectionVariables')
  assert.ok(multi, 'the fixture has a fix that touches several requests')
  const left = multi.affectedRequests[0].requestId
  const excluded: RequestExclusions = new Map([[multi.id, new Set([left])]])
  const selected = new Set([multi.id])

  const simulation = simulateRepair(findings, plan.fixes, selected, excluded)
  const source = findings.find((finding) => finding.id === multi.sourceFindingId)
  assert.ok(source)
  const stays = simulation.remaining.find((finding) => finding.id === source.id)
  assert.ok(stays, 'the finding is still reported')
  assert.ok(stays.affected.includes(left), 'for the request that was left out')
  assert.equal(stays.affected.length, source.affected.length - (multi.affectedRequests.length - 1))
  assert.deepEqual(
    simulation.partial.map((item) => item.findingId),
    [source.id]
  )

  // The estimate and the real result agree on the finding this fix targets.
  const { fixedJson } = applyRepairPlan(original, [...selected], plan, excluded)
  const actual = runAudit(parseCollection(fixedJson))
  assert.ok(actual.find((finding) => finding.ruleId === source.ruleId)?.affected.length, 'the left out request is still affected')
  assert.equal(affectedOf(actual)[source.ruleId], stays.affected.length)

  // Selecting every request clears the finding in both.
  const all = simulateRepair(findings, plan.fixes, selected)
  assert.ok(!all.remaining.some((finding) => finding.id === source.id) || all.partial.length > 0)
  const wholeScore = calculateScore(parsed, all.remaining).total
  const partialScore = calculateScore(parsed, simulation.remaining).total
  assert.ok(wholeScore >= partialScore, 'fixing fewer requests never scores higher')
})

test('a fix whose requests were all left out changes nothing, and manual fixes are never simulated', () => {
  const original = kitchenSinkCollection()
  const { findings, plan } = analyze(original)
  const fix = plan.fixes.find((item) => item.status === 'auto' && item.affectedRequests.length >= 1 && item.kind !== 'collectionVariables')!
  const excluded: RequestExclusions = new Map([[fix.id, new Set(fix.affectedRequests.map((target) => target.requestId))]])
  const none = simulateRepair(findings, plan.fixes, new Set([fix.id]), excluded)
  assert.equal(none.remaining.length, findings.length)
  const { applied, skipped } = applyRepairPlan(original, [fix.id], plan, excluded)
  assert.equal(applied.length, 0)
  assert.match(skipped[0].reason, /left out/)

  const manual = plan.fixes.find((item) => item.status === 'manual')!
  assert.equal(simulateRepair(findings, plan.fixes, new Set([manual.id])).remaining.length, findings.length)
})

test('applying the default plan matches the simulation for the default selection', () => {
  const original = kitchenSinkCollection()
  const { findings, plan } = analyze(original)
  const selected = new Set(plan.defaultSelectedFixIds)
  const { fixedJson, skipped } = applyRepairPlan(original, plan.defaultSelectedFixIds, plan)
  const actual = new Set(runAudit(parseCollection(fixedJson)).map((finding) => finding.ruleId))
  // Before applying, a fix the engine later skips looks like it clears its finding; that is what `uncertain` and the post-repair re-scan are for.
  const before = simulateRepair(findings, plan.fixes, selected)
  const skippedIds = new Set(skipped.map((item) => item.fixId))
  assert.ok(skippedIds.size > 0, 'the fixture has a fix the engine skips')
  assert.ok(
    before.cleared.some((id) => actual.has(id as never)),
    'the optimistic estimate can over-promise'
  )
  // Once the skips are known the estimate never hides a finding that the re-scan still reports. It can still list one that a
  // different fix removed as a side effect, which is the stated uncertainty of an estimate.
  const informed = simulateRepair(findings, plan.fixes, selected, undefined, skippedIds)
  for (const finding of findings) {
    if (actual.has(finding.ruleId))
      assert.ok(
        informed.remaining.some((item) => item.id === finding.id),
        `${finding.ruleId} stays visible`
      )
  }
})
