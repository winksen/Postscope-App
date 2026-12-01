// Runs every tests/*.test.ts file with Node's built-in test runner through tsx.
// Listing files here (instead of a glob argument) keeps `npm test` working on Node 22 and 24.
// Concurrency is bounded and each test and the whole run have time limits, so a hung subprocess fails with a message
// instead of freezing the run. Limits can be raised with TEST_TIMEOUT_MS (per test) and TEST_RUN_TIMEOUT_MS (whole run).
import { readdirSync } from 'node:fs'
import os from 'node:os'
import { runBounded, childEnv, diagnostics } from './runBounded.mjs'

const files = readdirSync('tests')
  .filter((file) => file.endsWith('.test.ts'))
  .sort()
  .map((file) => `tests/${file}`)

const testTimeout = Number(process.env.TEST_TIMEOUT_MS ?? 120_000)
const runTimeout = Number(process.env.TEST_RUN_TIMEOUT_MS ?? 20 * 60_000)
const concurrency = Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2)))

const args = [
  '--import',
  'tsx',
  '--test',
  `--test-concurrency=${concurrency}`,
  `--test-timeout=${testTimeout}`,
  ...process.argv.slice(2),
  ...files,
]
// The tests build their own child environments; the runner itself keeps the full environment so tsx and Node find their settings.
const result = await runBounded(process.execPath, args, { timeoutMs: runTimeout, env: { ...childEnv(), ...process.env }, stdio: 'inherit' })
if (result.timedOut) {
  console.error(`\nThe test run was stopped after ${runTimeout} ms.\n${diagnostics(process.execPath, args.slice(0, 4), runTimeout)}`)
  process.exit(124)
}
if (result.status !== 0 && result.status !== null)
  console.error(`\nTests failed on ${process.platform} ${process.arch} with Node ${process.version} (${concurrency} test files at a time).`)
process.exit(result.status ?? 1)
