import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-errors-'))
fs.writeFileSync(path.join(tmpRoot, 'index.html'), '<!doctype html>')
Object.assign(process.env, { LOGGING_MODE: 'hybrid', DATA_DIR: path.join(tmpRoot, 'data'), LOG_LEVEL: 'info', ACCESS_LOG: 'false' })

const { createRequestHandler } = await import('../server/requestPipeline')
const { errorFields } = await import('../server/logger')
const { withReference } = await import('../src/lib/errorReference')
const { FAKE } = await import('./fixtures')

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

test('a failed upload is traced by its id, and neither side repeats the content', async () => {
  const logged: string[] = []
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: []) => {
    logged.push(String(chunk))
    return write(chunk, ...rest)
  }) as typeof process.stdout.write
  let body: { error: string; code: string; requestId: string }
  try {
    const response = await fetch(`${base}/api/collections`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: `{"rawJson": "${FAKE.clientSecret}`,
    })
    assert.equal(response.status, 400)
    body = (await response.json()) as typeof body
    assert.equal(body.requestId, undefined)
    body.requestId = response.headers.get('x-request-id') as string
    await new Promise((resolve) => setTimeout(resolve, 100))
  } finally {
    process.stdout.write = write
  }
  assert.equal(body.code, 'invalid_request')
  const log = logged.join('')
  assert.ok(log.includes(body.requestId), 'the log carries the reference')
  assert.ok(!log.includes(FAKE.clientSecret) && !JSON.stringify(body).includes(FAKE.clientSecret))
})

test('logged errors carry no parsed input and no recognizable secret', () => {
  let parseError: unknown
  try {
    JSON.parse(`{"a": ${FAKE.password}`)
  } catch (error) {
    parseError = error
  }
  assert.ok(!JSON.stringify(errorFields(parseError)).includes('S3cure'))
  assert.ok(!JSON.stringify(errorFields(new Error(`upstream said ${FAKE.githubToken}`))).includes(FAKE.githubToken))
})

test('the reference is shown for failures an operator has to look up', () => {
  assert.equal(withReference('Unexpected server error.', 500, 'abc'), 'Unexpected server error. (reference abc)')
  assert.equal(withReference('Name is required.', 400, 'abc'), 'Name is required.')
})
