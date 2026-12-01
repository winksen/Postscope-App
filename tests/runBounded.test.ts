import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error plain ES module without type declarations
import { runBounded, childEnv } from '../scripts/runBounded.mjs'

test('a hung subprocess is stopped, reported with diagnostics, and does not hold the run', async () => {
  const started = Date.now()
  const result = await runBounded(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 700 })
  assert.equal(result.timedOut, true)
  assert.equal(result.status, null)
  assert.match(result.stderr, /Timed out after 700 ms/)
  assert.match(result.stderr, new RegExp(process.platform))
  assert.ok(Date.now() - started < 15_000)
})

test('a normal subprocess returns its output and exit code', async () => {
  const ok = await runBounded(process.execPath, ['-e', 'console.log("hi")'], { timeoutMs: 20_000 })
  assert.equal(ok.status, 0)
  assert.equal(ok.stdout.trim(), 'hi')
  const failed = await runBounded(process.execPath, ['-e', 'process.exit(3)'], { timeoutMs: 20_000 })
  assert.equal(failed.status, 3)
  assert.equal(failed.timedOut, false)
})

test('the child environment keeps what Windows needs and drops unrelated variables', () => {
  const base = { PATH: '/bin', SystemRoot: 'C:\\Windows', TEMP: 'C:\\t', SECRET_TOKEN: 'nope', LIBRARY_ENCRYPTION_KEY: 'nope' }
  const env = childEnv({ PORT: '0' }, base)
  assert.equal(env.PATH, '/bin')
  assert.equal(env.SystemRoot, 'C:\\Windows')
  assert.equal(env.TEMP, 'C:\\t')
  assert.equal(env.PORT, '0')
  assert.equal(env.SECRET_TOKEN, undefined)
  assert.equal(env.LIBRARY_ENCRYPTION_KEY, undefined)
})
