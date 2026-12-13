import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-metrics-'))
fs.writeFileSync(path.join(tmpRoot, 'index.html'), '<!doctype html>')
Object.assign(process.env, { LOGGING_MODE: 'hybrid', DATA_DIR: path.join(tmpRoot, 'data'), LOG_LEVEL: 'error', METRICS_TOKEN: '' })

const { createRequestHandler } = await import('../server/requestPipeline')
const { resetMetrics } = await import('../server/metrics')

const TOKEN = 'metrics-token-for-tests-only'
let server: http.Server
let base = ''

before(async () => {
  const handle = createRequestHandler({ mode: 'production', distDir: tmpRoot })
  server = http.createServer((req, res) => void handle(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
after(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

const scrape = (token?: string) => fetch(`${base}/api/metrics`, token ? { headers: { Authorization: `Bearer ${token}` } } : {})

test('metrics are absent until a long enough token is set, then need it', async () => {
  assert.equal((await scrape(TOKEN)).status, 404)
  process.env.METRICS_TOKEN = 'short'
  assert.equal((await scrape('short')).status, 404)
  process.env.METRICS_TOKEN = TOKEN
  assert.equal((await scrape()).status, 401)
  assert.equal((await scrape('metrics-token-for-tests-wrong')).status, 401)
  assert.equal((await scrape(TOKEN)).status, 200)
})

test('names and identifiers never reach the output and the series count stays fixed', async () => {
  process.env.METRICS_TOKEN = TOKEN
  resetMetrics()
  const series = async () => (await (await scrape(TOKEN)).text()).split('\n').filter((line) => line && !line.startsWith('#'))
  const call = async (suffix: string) => {
    await (await fetch(`${base}/api/projects/prj_canary${suffix}/members?note=secret-canary`)).text()
    await (await fetch(`${base}/api/collections/name-canary-${suffix}`)).text()
    await (await fetch(`${base}/page-canary-${suffix}`)).text()
  }
  await call('1')
  await series()
  const first = await series()
  for (let index = 2; index < 30; index += 1) await call(String(index))
  const later = await series()
  assert.ok(!later.join('\n').includes('canary'))
  // New status classes may add a series; new ids must not.
  assert.equal(later.length, first.length)
  for (const name of ['postscope_requests_total', 'postscope_data_bytes', 'postscope_volume_free_bytes'])
    assert.ok(
      later.some((line) => line.startsWith(name)),
      name
    )
})
