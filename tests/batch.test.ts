import { test } from 'node:test'
import assert from 'node:assert/strict'
import { batchExitCode, runBatch, type RunFile } from '../cli/batch'

const fake: RunFile = (file, _args, signal) =>
  new Promise((resolve) => {
    if (file === 'hang') signal.addEventListener('abort', () => resolve({ code: null, output: '' }))
    else setTimeout(() => resolve({ code: file === 'bad' ? 1 : 0, output: `${file}\n` }), file === 'slow' ? 40 : 1)
    // Keeps the loop alive while a signal timer is the only other work.
    if (file === 'hang') setTimeout(() => {}, 200)
  })

test('output order and exit code are the same for any number of workers', async () => {
  const files = ['slow', 'ok', 'bad', 'ok2']
  const one = await runBatch(files, { concurrency: 1, timeoutMs: 5000, scanArgs: [] }, fake)
  const four = await runBatch(files, { concurrency: 4, timeoutMs: 5000, scanArgs: [] }, fake)
  assert.deepEqual(one, four)
  assert.equal(batchExitCode(four), 1)
})

test('a file that hangs times out and the others still finish', async () => {
  const outcomes = await runBatch(['hang', 'ok'], { concurrency: 2, timeoutMs: 30, scanArgs: [] }, fake)
  assert.deepEqual(
    outcomes.map((outcome) => outcome.status),
    ['timeout', 'passed']
  )
  assert.equal(batchExitCode(outcomes), 2)
})

test('cancelling marks the files that did not run', async () => {
  const cancel = new AbortController()
  cancel.abort()
  const outcomes = await runBatch(['ok'], { concurrency: 1, timeoutMs: 1000, scanArgs: [] }, fake, cancel.signal)
  assert.equal(outcomes[0].status, 'cancelled')
})
