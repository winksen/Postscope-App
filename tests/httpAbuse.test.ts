import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-abuse-'))
fs.writeFileSync(path.join(tmpRoot, 'index.html'), '<!doctype html>')
Object.assign(process.env, {
  LOGGING_MODE: 'hybrid',
  DATA_DIR: path.join(tmpRoot, 'data'),
  MAX_COLLECTION_MB: '1',
  RATE_LIMIT_WRITES_PER_MIN: '5',
  RATE_LIMIT_READS_PER_MIN: '10000',
  LOG_LEVEL: 'info',
})

const { createRequestHandler } = await import('../server/requestPipeline')
const { createLimitedServer, SERVER_LIMITS } = await import('../server/serverLimits')
const { rateLimiter, sweepAuthFailures } = await import('../server/security')

let server: http.Server
let port = 0
const logged: string[] = []
const writers = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)] as const

function send(pathname: string, options: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method: options.method ?? 'GET', headers: options.headers },
      (res) => {
        let text = ''
        res.on('data', (chunk) => (text += chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }))
      }
    )
    req.on('error', reject)
    req.end(options.body)
  })
}

const post = (body: string | Buffer, headers: Record<string, string> = { 'Content-Type': 'application/json' }) =>
  send('/api/collections', { method: 'POST', headers: { ...headers, 'Content-Length': String(Buffer.byteLength(body)) }, body })

/** Writes raw bytes and resolves with what the server sent before it closed the connection. */
const raw = (bytes: string) =>
  new Promise<string>((resolve) => {
    let text = ''
    const socket = net.connect(port, '127.0.0.1', () => socket.write(bytes))
    socket.on('data', (chunk) => (text += chunk))
    socket.on('error', () => resolve(text))
    socket.on('close', () => resolve(text))
  })

before(async () => {
  const handle = createRequestHandler({ mode: 'production', distDir: tmpRoot })
  server = createLimitedServer(handle, { ...SERVER_LIMITS, headersTimeout: 300, requestTimeout: 600, connectionsCheckingInterval: 100 })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})
after(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})
beforeEach(() => {
  rateLimiter.sweep(Date.now() + 3_600_000)
  sweepAuthFailures(Date.now() + 3_600_000)
})

test('oversized, mistyped and undecodable requests are refused and the server stays up', async () => {
  // The server answers 413 and closes; a client still sending may see the reset before the answer.
  const oversized = await post(Buffer.alloc(4_000_000, 'a')).then(
    (response) => String(response.status),
    (error: NodeJS.ErrnoException) => error.code
  )
  assert.ok(['413', 'ECONNRESET', 'EPIPE'].includes(String(oversized)), String(oversized))
  assert.equal((await post('{}', { 'Content-Type': 'text/plain' })).status, 415)
  assert.equal((await post('{"rawJson":')).status, 400)
  assert.equal((await post(Buffer.from([0xff, 0xfe, 0x00]))).status, 400)
  const badId = await send('/api/collections/%ZZ')
  assert.ok(badId.status === 400 || badId.status === 404, String(badId.status))
  assert.match(await raw('GET /\u0001 HTTP/9.9\r\n\r\n'), /^HTTP\/1\.1 400/)
  assert.match(await raw(`GET / HTTP/1.1\r\nHost: a\r\nX-Big: ${'a'.repeat(100_000)}\r\n\r\n`), /^HTTP\/1\.1 (400|431)/)
  assert.equal((await send('/api/health')).status, 200)
})

test('a client that sends headers or a body too slowly is disconnected', async () => {
  const started = Date.now()
  await raw('GET /api/health HTTP/1.1\r\nHost: a\r\n')
  await raw('POST /api/collections HTTP/1.1\r\nHost: a\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{')
  assert.ok(Date.now() - started < 10_000)
  assert.equal((await send('/api/health')).status, 200)
})

test('a forged forwarding header does not reset the write limit when no proxy is trusted', async () => {
  const statuses: number[] = []
  for (let index = 0; index < 8; index += 1)
    statuses.push((await post('{}', { 'Content-Type': 'application/json', 'X-Forwarded-For': `203.0.113.${index}` })).status)
  assert.ok(statuses.includes(429), statuses.join(','))
})

test('a refused sign in reveals and logs no credential or stack trace', async () => {
  process.env.BASIC_AUTH_USER = 'ops'
  process.env.BASIC_AUTH_PASSWORD = 'correct-horse-battery-staple'
  // Recorded and passed on: the test reporter writes through the same streams.
  for (const [index, stream] of [process.stdout, process.stderr].entries())
    stream.write = ((chunk: string | Uint8Array, ...rest: []) => {
      logged.push(String(chunk))
      return writers[index](chunk, ...rest)
    }) as typeof stream.write
  try {
    const attempt = Buffer.from('ops:wrong-secret-canary').toString('base64')
    const refused = await send('/api/collections', { headers: { Authorization: `Basic ${attempt}` } })
    assert.equal(refused.status, 401)
    assert.ok(!/\bat .*\.ts:\d+/.test(refused.body))
  } finally {
    process.stdout.write = writers[0]
    process.stderr.write = writers[1]
    delete process.env.BASIC_AUTH_USER
    delete process.env.BASIC_AUTH_PASSWORD
  }
  const text = logged.join('')
  assert.ok(!text.includes('wrong-secret-canary') && !text.includes(Buffer.from('ops:wrong-secret-canary').toString('base64')))
})
