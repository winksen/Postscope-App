import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

/** A tiny in-memory Storage so the walkthrough can be exercised outside a browser. */
function memoryStorage(): Storage {
  const data = new Map<string, string>()
  return {
    get length() {
      return data.size
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => void data.delete(key),
    setItem: (key: string, value: string) => void data.set(key, String(value)),
  }
}
const browser = globalThis as unknown as { window?: unknown }
const fresh = async () => {
  browser.window = { localStorage: memoryStorage(), sessionStorage: memoryStorage() }
  return import('../src/lib/walkthrough')
}

beforeEach(() => {
  delete browser.window
})

test('the walkthrough exists only for built-in samples and a real import clears it', async () => {
  const w = await fresh()
  assert.equal(w.walkthroughView(w.readWalkthrough(), w.isSampleSession()).visible, false)
  w.markSampleLoaded('security-issues')
  assert.equal(w.isSampleSession(), true)
  assert.equal(w.walkthroughView(w.readWalkthrough(), w.isSampleSession()).visible, true)
  w.clearSampleMarker()
  assert.equal(w.isSampleSession(), false)
  assert.equal(w.walkthroughView(w.readWalkthrough(), w.isSampleSession()).visible, false)
})

test('events outside a sample session are ignored, so real work never advances the tour', async () => {
  const w = await fresh()
  w.recordWalkthroughEvent('evidence')
  assert.deepEqual(w.readWalkthrough().done, [])
})

test('steps complete in order from import to the repaired copy, with one current step', async () => {
  const w = await fresh()
  w.markSampleLoaded('default')
  let view = w.walkthroughView(w.readWalkthrough(), true)
  assert.deepEqual(
    view.steps.map((step) => [step.id, step.done, step.current]),
    [
      ['privacy', true, false],
      ['evidence', false, true],
      ['manual', false, false],
      ['download', false, false],
    ]
  )
  w.recordWalkthroughEvent('evidence')
  w.recordWalkthroughEvent('evidence')
  w.recordWalkthroughEvent('manual')
  view = w.walkthroughView(w.readWalkthrough(), true)
  assert.equal(view.doneCount, 3)
  assert.equal(view.steps.find((step) => step.current)?.id, 'download')
  assert.equal(view.completed, false)
  w.recordWalkthroughEvent('download')
  view = w.walkthroughView(w.readWalkthrough(), true)
  assert.equal(view.completed, true)
  assert.equal(
    view.steps.find((step) => step.current),
    undefined
  )
})

test('sanitizing a collection does not complete the manual step: only an explicit confirmation does', async () => {
  const w = await fresh()
  w.markSampleLoaded('secrets-auth')
  w.recordWalkthroughEvent('download')
  const manual = w.walkthroughView(w.readWalkthrough(), true).steps.find((step) => step.id === 'manual')
  assert.equal(manual?.done, false)
  assert.match(manual?.body ?? '', /do not revoke it/)
})

test('dismissing hides it for good, restarting brings it back, and bad stored state is ignored', async () => {
  const w = await fresh()
  w.markSampleLoaded('default')
  w.dismissWalkthrough()
  assert.equal(w.walkthroughView(w.readWalkthrough(), true).visible, false)
  w.recordWalkthroughEvent('evidence')
  assert.deepEqual(w.readWalkthrough().done, [], 'a dismissed tour records nothing')
  w.restartWalkthrough()
  assert.equal(w.walkthroughView(w.readWalkthrough(), true).visible, true)
  ;(browser.window as { localStorage: Storage }).localStorage.setItem(
    'postscope.walkthrough',
    '{"dismissed":"yes","done":["evidence","nope",7]}'
  )
  assert.deepEqual(w.readWalkthrough(), { dismissed: false, done: ['evidence'] })
})

test('steps never ask for or display credential values', async () => {
  const w = await fresh()
  for (const step of w.WALKTHROUGH_STEPS) assert.doesNotMatch(`${step.title} ${step.body}`, /paste|enter your (token|password|secret)/i)
})
