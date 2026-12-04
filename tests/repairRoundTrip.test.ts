import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCollection } from '../src/lib/parser'
import { runAudit } from '../src/lib/auditor'
import { applyRepairPlan, createRepairPlan } from '../src/lib/repairEngine'
import { REPAIR_SUPPORT, SUPPORTED_SCHEMAS, verifyRepair } from '../src/lib/repairInvariants'
import { walk, type RawChange } from '../src/lib/repairDiff'
import { applyCheckedRepairs } from '../src/lib/repairConflicts'
import { kitchenSinkCollection } from './fixtures'

/** A fixture with fields the engine must never touch: extensions, ids, a disabled header, examples and odd formatting. */
function withExtensions() {
  const json = kitchenSinkCollection() as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
  json['x-vendor'] = { keep: ['me', { deep: true }], unicode: 'café' }
  json._postman_id = 'abc-123'
  json.event = [{ listen: 'test', script: { exec: ['// keep this', 'pm.test("x", () => {})'], type: 'text/javascript' } }]
  const first = json.item[0].item?.[0] ?? json.item[0]
  if (first.request) {
    first.request.header = [
      ...(first.request.header ?? []),
      { key: 'X-Disabled', value: 'plain-value', disabled: true, description: 'kept' },
    ]
    first['x-item-extension'] = { note: 'unsupported field' }
    first.request['x-request-extension'] = [1, 2, 3]
  }
  return json
}

function plan(json: unknown) {
  const parsed = parseCollection(json)
  return createRepairPlan(json, parsed, runAudit(parsed))
}

test('every repair changes only regions its kind declares, in the kitchen sink fixture', () => {
  const json = kitchenSinkCollection()
  const p = plan(json)
  const selected = p.fixes.filter((fix) => fix.status === 'auto').map((fix) => fix.id)
  const { fixedJson } = applyRepairPlan(json, selected, p)
  const report = verifyRepair(json, fixedJson, p, selected)
  assert.deepEqual(report.violations, [])
  assert.equal(report.unsupportedFormat, undefined)
})

test('unknown extensions, ids, scripts and disabled fields survive untouched', () => {
  const json = withExtensions()
  const before = JSON.stringify(json)
  const p = plan(json)
  const result = applyCheckedRepairs(json, p, p.defaultSelectedFixIds)
  assert.equal(JSON.stringify(json), before, 'the input is never modified')
  assert.deepEqual(result.invariants.violations, [])
  const after = result.fixedJson as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
  assert.deepEqual(after['x-vendor'], json['x-vendor'])
  assert.equal(after._postman_id, 'abc-123')
  assert.deepEqual(after.event, json.event)
  // Everything that changed lies in a declared region: compare the two files field by field.
  const changes: RawChange[] = []
  walk(json, after, '', changes)
  assert.ok(changes.length > 0)
  for (const change of changes) {
    assert.ok(
      !change.pointer.includes('x-') && !change.pointer.startsWith('/event') && !change.pointer.includes('_postman_id'),
      change.pointer
    )
    assert.ok(!/disabled/.test(change.pointer) || /header\/\d+\/disabled$/.test(change.pointer), change.pointer)
  }
})

test('a repair that edits an undeclared field is reported, and an unsupported format is flagged', () => {
  const json = kitchenSinkCollection()
  const p = plan(json)
  const selected = p.fixes.filter((fix) => fix.status === 'auto').map((fix) => fix.id)
  const { fixedJson } = applyRepairPlan(json, selected, p)
  const tampered = JSON.parse(JSON.stringify(fixedJson)) as Record<string, unknown>
  delete tampered.variable
  delete tampered.event
  tampered['x-new'] = true
  const report = verifyRepair(json, tampered, p, selected)
  assert.ok(report.violations.some((line) => /x-new.*was added/.test(line)))
  assert.ok(report.violations.some((line) => /event.*was lost/.test(line)))

  const other = JSON.parse(JSON.stringify(json)) as { info: { schema: string } }
  other.info.schema = 'https://schema.getpostman.com/json/collection/v1.0.0/collection.json'
  assert.equal(verifyRepair(other, fixedJson, p, selected).unsupportedFormat, other.info.schema)
  assert.ok(SUPPORTED_SCHEMAS.length >= 2)
})

test('every fix kind declares where it may write', () => {
  assert.ok(Object.keys(REPAIR_SUPPORT).length > 15)
  assert.deepEqual(REPAIR_SUPPORT.manualReview, [])
})
