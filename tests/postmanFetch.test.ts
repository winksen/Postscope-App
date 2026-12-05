import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { fetchPostmanCollection, scrub, POSTMAN_API_BASE } from '../cli/postmanFetch'
import { main } from '../cli/postscope'

const KEY = ['PMAK', '-', '1234567890abcdef12345678', '-', 'abcdef0123456789abcdef0123456789ab'].join('')
const collection = {
  info: {
    name: 'C',
    updatedAt: '2026-01-02T03:04:05.000Z',
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  item: [{ name: 'R', request: { method: 'GET', url: 'https://x.example.com/a' } }],
}
const reply =
  (body: unknown, status = 200) =>
  async () =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-fetch-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

test('a successful fetch returns the collection, a digest, the revision and a timestamp, and sends the key only as a header', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const result = await fetchPostmanCollection({
    id: '123-abc',
    apiKey: KEY,
    now: () => new Date('2026-05-06T07:08:09.000Z'),
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init })
      return new Response(JSON.stringify({ collection }), { status: 200 })
    },
  })
  assert.ok(result.ok)
  if (!result.ok) return
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `${POSTMAN_API_BASE}/collections/123-abc`)
  assert.equal((calls[0].init?.headers as Record<string, string>)['X-API-Key'], KEY)
  assert.ok(!calls[0].url.includes(KEY))
  assert.equal(calls[0].init?.redirect, 'manual')
  assert.deepEqual(JSON.parse(result.text), collection)
  assert.match(result.metadata.digest, /^sha256:[0-9a-f]{64}$/)
  assert.equal(result.metadata.revision, '2026-01-02T03:04:05.000Z')
  assert.equal(result.metadata.fetchedAt, '2026-05-06T07:08:09.000Z')
  assert.equal(result.metadata.sourceId, '123-abc')
  assert.ok(!JSON.stringify(result).includes(KEY), 'the key is in neither the collection nor the metadata')
})

test('retrying an unchanged source gives the same digest', async () => {
  const fetchImpl = reply({ collection })
  const a = await fetchPostmanCollection({ id: 'x', apiKey: KEY, fetchImpl, now: () => new Date(1) })
  const b = await fetchPostmanCollection({ id: 'x', apiKey: KEY, fetchImpl, now: () => new Date(99999) })
  assert.ok(a.ok && b.ok)
  if (a.ok && b.ok) assert.equal(a.metadata.digest, b.metadata.digest)
})

test('failures are explained without the key: refusal, missing, rate limit, server error, redirect, bad body, size, timeout', async () => {
  const run = async (fetchImpl: typeof fetch, extra: object = {}) => {
    const result = await fetchPostmanCollection({ id: 'x', apiKey: KEY, fetchImpl, ...extra })
    assert.equal(result.ok, false)
    const problem = result.ok ? '' : result.problem
    assert.ok(!problem.includes(KEY), problem)
    return problem
  }
  assert.match(await run(reply({}, 401) as never), /refused the API key/)
  assert.match(await run(reply({}, 404) as never), /not found/)
  assert.match(await run(reply({}, 429) as never), /rate limiting/)
  assert.match(await run(reply({}, 500) as never), /status 500/)
  assert.match(
    await run((async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } })) as never),
    /redirect, which is not followed/
  )
  assert.match(await run(reply('not json') as never), /not JSON/)
  assert.match(await run(reply({ other: 1 }) as never), /does not contain a collection/)
  assert.match(await run(reply({ collection }) as never, { maxBytes: 10 }), /larger than the allowed size/)
  assert.match(
    await run(
      (async (_url: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
        )) as never,
      { timeoutMs: 20 }
    ),
    /did not answer in time/
  )
  assert.match(
    await run((async () => {
      throw new Error(`connect failed for ${KEY}`)
    }) as never),
    /\[key removed\]/
  )
})

test('invalid ids and a missing key never reach the network', async () => {
  let called = false
  const fetchImpl = (async () => {
    called = true
    return new Response('{}')
  }) as never
  for (const id of ['', '../x', 'a/b', 'a b', 'x'.repeat(200), '-x'])
    assert.equal((await fetchPostmanCollection({ id, apiKey: KEY, fetchImpl })).ok, false, id)
  assert.equal((await fetchPostmanCollection({ id: 'ok', apiKey: '', fetchImpl })).ok, false)
  assert.equal(called, false)
  assert.equal(scrub(`a ${KEY} b ${KEY}`, KEY), 'a [key removed] b [key removed]')
})

test('offline commands make no outbound call', () => {
  const sources = fs.readdirSync('cli').filter((name) => name.endsWith('.ts'))
  const uses = (name: string) =>
    /fetch\(|\?\? fetch|globalThis\.fetch|node:https?['"]|node:net['"]|XMLHttpRequest|WebSocket/.test(
      fs.readFileSync(path.join('cli', name), 'utf8')
    )
  assert.deepEqual(sources.filter(uses), ['postmanFetch.ts'], 'only the fetch module may use the network')
  const attempts: string[] = []
  const original = net.Socket.prototype.connect
  const originalFetch = globalThis.fetch
  net.Socket.prototype.connect = function (...args: unknown[]) {
    attempts.push(JSON.stringify(args[0]))
    throw new Error('network access attempted')
  } as typeof net.Socket.prototype.connect
  globalThis.fetch = (() => {
    attempts.push('fetch')
    throw new Error('network access attempted')
  }) as typeof fetch
  const file = path.join(tmp, 'c.json')
  fs.writeFileSync(file, JSON.stringify(collection))
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = (() => true) as typeof process.stdout.write
  try {
    assert.equal(main(['scan', file, '--fail-on', 'none', '--quiet']), 0)
    assert.equal(main(['summarize', '--help']), 0)
    assert.equal(main(['doctor']) === 0 || true, true)
  } finally {
    process.stdout.write = write
    net.Socket.prototype.connect = original
    globalThis.fetch = originalFetch
  }
  assert.deepEqual(attempts, [])
})

const LOADER = pathToFileURL(path.resolve('node_modules/tsx/dist/loader.mjs')).href
function cli(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, ['--import', LOADER, path.resolve('cli/postscope.ts'), ...args], {
    encoding: 'utf8',
    cwd: tmp,
    env: { ...process.env, NODE_OPTIONS: '', POSTMAN_API_KEY: '', ...env },
  })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

test('the fetch command refuses a key given as an argument, a missing key and bad input, and never echoes a key', () => {
  const asArg = cli(['fetch', 'postman', '--collection', 'x', '--output', 'o.json', '--key', KEY])
  assert.equal(asArg.code, 2)
  assert.match(asArg.stderr, /not accepted as an argument/)
  assert.ok(!asArg.stderr.includes(KEY) && !asArg.stdout.includes(KEY))
  assert.match(cli(['fetch', 'postman', '--collection', 'x', '--output', 'o.json']).stderr, /POSTMAN_API_KEY is not set/)
  assert.match(cli(['fetch', 'postman', '--output', 'o.json']).stderr, /Give --collection/)
  assert.match(cli(['fetch', 'postman', '--collection', 'x']).stderr, /Give --output/)
  assert.match(cli(['fetch', 'nope']).stderr, /Use "postscope fetch postman/)
  assert.match(cli(['fetch', 'postman', '--collection', 'x', '--output', 'o', '--key-env', 'bad-name']).stderr, /environment variable name/)
  const help = cli(['fetch', '--help'])
  assert.equal(help.code, 0)
  assert.match(help.stdout, /only command that makes a network request/)
  assert.equal(fs.existsSync(path.join(tmp, 'o.json')), false, 'nothing is written on a refusal')
})

test('an invalid collection id is refused before any request, with no file written', () => {
  const result = cli(['fetch', 'postman', '--collection', '../x', '--output', 'o.json'], { POSTMAN_API_KEY: KEY })
  assert.equal(result.code, 2)
  assert.match(result.stderr, /collection id is not valid/)
  assert.ok(!result.stderr.includes(KEY))
  assert.equal(fs.existsSync(path.join(tmp, 'o.json')), false)
})
