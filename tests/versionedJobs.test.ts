import { test } from 'node:test'
import assert from 'node:assert/strict'
import { StaleJobError, createVersionedJobs, isStaleJob } from '../src/lib/versionedJobs'
import { computeRepairPreview } from '../src/lib/repairPreview'
import { parseCollection } from '../src/lib/parser'
import { runAudit } from '../src/lib/auditor'
import { kitchenSinkCollection } from './fixtures'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

test('only the newest job delivers a result; an older one that finishes later is discarded', async () => {
  const gates = new Map<string, ReturnType<typeof deferred<string>>>()
  const jobs = createVersionedJobs<string, string>((input) => {
    const gate = deferred<string>()
    gates.set(input, gate)
    return gate.promise
  })
  const first = jobs.submit('old')
  const second = jobs.submit('new')
  gates.get('new')!.resolve('new plan')
  gates.get('old')!.resolve('old plan')
  assert.equal(await second, 'new plan')
  await assert.rejects(first, (error) => isStaleJob(error))
  assert.equal(jobs.version, 2)
})

test('a cancelled job is aborted and cannot deliver, and an error from a stale job is reported as stale', async () => {
  let aborted = false
  const gate = deferred<string>()
  const jobs = createVersionedJobs<string, string>((_input, signal) => {
    signal.addEventListener('abort', () => (aborted = true))
    return gate.promise
  })
  const running = jobs.submit('x')
  jobs.cancel()
  gate.resolve('late')
  await assert.rejects(running, StaleJobError)
  assert.equal(aborted, true)

  const failing = createVersionedJobs<string, string>(async (input) => {
    if (input === 'a') throw new Error('boom')
    return input
  })
  const a = failing.submit('a')
  const b = failing.submit('b')
  await assert.rejects(a, (error) => isStaleJob(error))
  assert.equal(await b, 'b')
  await assert.rejects(failing.submit('a'), /boom/)
})

test('the worker computes the same plan as the main thread', () => {
  const json = kitchenSinkCollection()
  const parsed = parseCollection(json)
  const findings = runAudit(parsed)
  const a = computeRepairPreview({ raw: JSON.stringify(json), findings, parsed })
  const b = computeRepairPreview({ raw: JSON.stringify(json), findings })
  assert.deepEqual(a.plan.defaultSelectedFixIds, b.plan.defaultSelectedFixIds)
  assert.equal(a.plan.fixes.length, b.plan.fixes.length)
})
