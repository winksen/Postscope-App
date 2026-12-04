import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCollection } from '../src/lib/parser'
import { runAudit } from '../src/lib/auditor'
import { applyRepairPlan, createRepairPlan, type RepairFix, type RepairPlan } from '../src/lib/repairEngine'
import {
  RepairConflictError,
  applyCheckedRepairs,
  detectRepairConflicts,
  effectiveSelection,
  orderedPlan,
  unresolvedConflicts,
} from '../src/lib/repairConflicts'
import { kitchenSinkCollection } from './fixtures'

function setup() {
  const json = kitchenSinkCollection()
  const parsed = parseCollection(json)
  return { json, plan: createRepairPlan(json, parsed, runAudit(parsed)) }
}

/** A copy of a fix with another id, so two fixes edit the same fields. */
function duplicate(plan: RepairPlan, fix: RepairFix, patch: Partial<RepairFix> = {}): { plan: RepairPlan; copy: RepairFix } {
  const copy: RepairFix = { ...fix, id: `${fix.id}-copy`, title: `${fix.title} (second)`, ...patch }
  return { plan: { ...plan, fixes: [...plan.fixes, copy] }, copy }
}

test('the default plan has no conflicts and is deterministic', () => {
  const { json, plan } = setup()
  assert.deepEqual(detectRepairConflicts(json, plan, plan.defaultSelectedFixIds), [])
  const a = applyCheckedRepairs(json, plan, plan.defaultSelectedFixIds)
  const b = applyCheckedRepairs(json, plan, [...plan.defaultSelectedFixIds].reverse())
  assert.deepEqual(a.fixedJson, b.fixedJson)
})

test('two fixes that edit the same fields conflict, and applying needs an explicit choice', () => {
  const { json, plan: base } = setup()
  const target = base.fixes.find(
    (fix) => fix.status === 'auto' && fix.kind === 'hardcodedBaseUrl' && (fix.originVariables ?? []).length > 0
  )!
  assert.ok(target, 'the fixture has a base URL fix')
  // The same hosts replaced by differently named variables: whichever runs first decides the result.
  const { plan, copy } = duplicate(base, target, {
    originVariables: target.originVariables!.map((origin) => ({ ...origin, variable: `${origin.variable}Other` })),
  })
  const selected = [target.id, copy.id]
  const conflicts = detectRepairConflicts(json, plan, selected)
  assert.equal(conflicts.length, 1)
  assert.equal(conflicts[0].kind, 'overlap')
  assert.deepEqual(conflicts[0].fixIds, [copy.id, target.id].sort())
  assert.throws(() => applyCheckedRepairs(json, plan, selected), RepairConflictError)
  assert.equal(unresolvedConflicts(conflicts, new Map()).length, 1)
  assert.equal(unresolvedConflicts(conflicts, new Map([[conflicts[0].id, 'not-a-fix']])).length, 1)

  const resolutions = new Map([[conflicts[0].id, target.id]])
  assert.deepEqual(effectiveSelection(selected, conflicts, resolutions), [target.id])
  const result = applyCheckedRepairs(json, plan, selected, { resolutions })
  assert.deepEqual(result.selection, [target.id])
  assert.deepEqual(result.fixedJson, applyRepairPlan(json, [target.id], base).fixedJson)
})

test('credential fixes that exclude each other and variables created with different values are reported', () => {
  const { json, plan: base } = setup()
  const header = base.fixes.find((fix) => fix.status === 'auto' && fix.kind === 'hardcodedAuthToken')
  const basic = base.fixes.find((fix) => fix.status === 'auto' && fix.kind === 'basicAuthCredentials')
  assert.ok(header && basic)
  const sameRequest = { ...basic, affectedRequests: header.affectedRequests }
  const plan = { ...base, fixes: base.fixes.map((fix) => (fix.id === basic.id ? sameRequest : fix)) }
  assert.ok(detectRepairConflicts(json, plan, [header.id, basic.id]).some((conflict) => conflict.kind === 'auth'))

  const withVar = base.fixes.find((fix) => (fix.variablesToEnsure ?? []).length > 0 && fix.status === 'auto')!
  const key = withVar.variablesToEnsure![0].key
  const { plan: planB, copy } = duplicate(base, withVar, { variablesToEnsure: [{ key, value: 'different' }] })
  assert.ok(detectRepairConflicts(json, planB, [withVar.id, copy.id]).some((conflict) => conflict.kind === 'variable'))
})

test('prerequisite order is fixed and unrelated fixes stay selectable', () => {
  const { plan } = setup()
  const order = orderedPlan(plan).fixes.map((fix) => fix.kind)
  const at = (kind: string) => order.indexOf(kind as never)
  if (at('insecureHttp') >= 0 && at('hardcodedBaseUrl') >= 0) assert.ok(at('insecureHttp') < at('hardcodedBaseUrl'))
  assert.deepEqual(
    orderedPlan(plan).fixes.map((fix) => fix.id),
    orderedPlan(plan).fixes.map((fix) => fix.id)
  )
  assert.equal(orderedPlan(plan).fixes.length, plan.fixes.length)
})
