import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-bundle-canary-'))
Object.assign(process.env, {
  LOGGING_MODE: 'hybrid',
  DATA_DIR: path.join(tmpRoot, 'data'),
  LOG_LEVEL: 'error',
  BASIC_AUTH_USER: 'canary-user',
  BASIC_AUTH_PASSWORD: 'canary-password-0123456789',
  ALLOWED_ORIGINS: 'https://canary-origin.example.test',
  TRUSTED_USER_HEADER: 'X-Canary-User',
  TRUSTED_PROXY_PEERS: '10.99.88.77',
  INTERNAL_IDENTIFIERS: 'canary-project-code',
  METRICS_TOKEN: 'canary-metrics-token-value',
})

const { buildSupportBundle } = await import('../server/supportBundle')

after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }))

const id = '11111111-2222-4333-8444-555555555555'
const logFile = path.join(tmpRoot, 'server.log')
fs.writeFileSync(
  logFile,
  [
    JSON.stringify({
      time: '2026-12-13T10:00:00.000Z',
      level: 'error',
      message: 'Request failed',
      requestId: id,
      error: 'canary-detail',
      path: '/x/canary',
    }),
    JSON.stringify({ time: '2026-12-13T10:00:01.000Z', level: 'error', message: 'canary free text' }),
    'plain canary line',
  ].join('\n')
)

test('the bundle carries diagnostics and none of the seeded secrets or identifiers', async () => {
  const files = await buildSupportBundle({ logFile })
  const all = files.map((file) => file.content).join('\n')
  assert.ok(!/canary|10\.99\.88\.77/i.test(all), all.match(/.{0,60}(canary|10\.99\.88\.77).{0,20}/i)?.[0])
  assert.ok(all.includes(id), 'the reference of the failure is kept')
  assert.deepEqual(
    files.map((file) => file.name),
    ['versions.json', 'config.json', 'readiness.json', 'storage.json', 'metrics.txt', 'errors.json']
  )
})

test('a file can be left out and a misspelled name is refused', async () => {
  const files = await buildSupportBundle({ exclude: ['errors.json', 'metrics.txt'] })
  assert.equal(files.length, 4)
  await assert.rejects(buildSupportBundle({ exclude: ['error.json'] }), /unknown bundle file/)
})
