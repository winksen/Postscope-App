import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkEndpoint, fetchPostmanCollection, isPrivateAddress, MAX_REDIRECTS, readKeyFile } from '../cli/postmanFetch'

const KEY = ['PMAK', '-', 'abcdef0123456789abcdef01', '-', '0123456789abcdef0123456789abcdef01'].join('')
const collection = { info: { name: 'C' }, item: [] }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-fetchh-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const redirectTo = (location: string) => new Response(null, { status: 302, headers: { location } })

test('redirects to loopback, private, metadata and unapproved hosts are refused, with no second request made', async () => {
  const targets = [
    'http://127.0.0.1/x',
    'https://127.0.0.1/x',
    'https://localhost/x',
    'https://[::1]/x',
    'https://169.254.169.254/latest/meta-data/',
    'https://10.0.0.5/x',
    'https://192.168.1.1/x',
    'https://172.16.0.9/x',
    'https://metadata.google.internal/x',
    'https://evil.example.com/collections/x',
    'https://api.getpostman.com.evil.example.com/x',
    'https://user:pass@api.getpostman.com/x',
    'https://api.getpostman.com:8443/x',
    'http://api.getpostman.com/x',
    'ftp://api.getpostman.com/x',
    '//evil.example.com/x',
  ]
  for (const target of targets) {
    const urls: string[] = []
    const result = await fetchPostmanCollection({
      id: 'x',
      apiKey: KEY,
      fetchImpl: (async (url: unknown) => {
        urls.push(String(url))
        return redirectTo(target)
      }) as never,
    })
    assert.equal(result.ok, false, target)
    assert.match(result.ok ? '' : result.problem, /refused/, target)
    assert.equal(urls.length, 1, `${target}: only the first request was made`)
    assert.ok(!(result.ok ? '' : result.problem).includes(KEY))
  }
})

test('a redirect to an approved host is followed, without the key when the host differs, and the number of hops is bounded', async () => {
  const seen: Array<{ url: string; key?: string }> = []
  const result = await fetchPostmanCollection({
    id: 'x',
    apiKey: KEY,
    fetchImpl: (async (url: unknown, init?: RequestInit) => {
      seen.push({ url: String(url), key: (init?.headers as Record<string, string>)['X-API-Key'] })
      return seen.length === 1 ? redirectTo('https://api.eu.postman.com/collections/x') : new Response(JSON.stringify({ collection }))
    }) as never,
  })
  assert.ok(result.ok)
  assert.deepEqual(
    seen.map((s) => [new URL(s.url).hostname, s.key === KEY]),
    [
      ['api.getpostman.com', true],
      ['api.eu.postman.com', false],
    ]
  )
  let calls = 0
  const loop = await fetchPostmanCollection({
    id: 'x',
    apiKey: KEY,
    fetchImpl: (async () => {
      calls += 1
      return redirectTo('https://api.getpostman.com/collections/x')
    }) as never,
  })
  assert.equal(loop.ok, false)
  assert.equal(calls, MAX_REDIRECTS + 1)
  assert.match(loop.ok ? '' : loop.problem, /too many times/)
  assert.match(
    (
      (await fetchPostmanCollection({ id: 'x', apiKey: KEY, fetchImpl: (async () => new Response(null, { status: 302 })) as never })) as {
        problem: string
      }
    ).problem,
    /no destination/
  )
})

test('the endpoint comes only from the two approved regions', async () => {
  const urls: string[] = []
  const fetchImpl = (async (url: unknown) => {
    urls.push(String(url))
    return new Response(JSON.stringify({ collection }))
  }) as never
  await fetchPostmanCollection({ id: 'x', apiKey: KEY, fetchImpl })
  await fetchPostmanCollection({ id: 'x', apiKey: KEY, fetchImpl, region: 'eu' })
  assert.deepEqual(urls, ['https://api.getpostman.com/collections/x', 'https://api.eu.postman.com/collections/x'])
  const bad = await fetchPostmanCollection({ id: 'x', apiKey: KEY, fetchImpl, region: 'evil.example.com' })
  assert.equal(bad.ok, false)
  assert.equal(urls.length, 2)
})

test('address classification', () => {
  for (const host of [
    '127.0.0.1',
    '127.9.9.9',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.1',
    '192.168.0.1',
    '169.254.169.254',
    '0.0.0.0',
    '100.64.0.1',
    '[::1]',
    '::1',
    'fd00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    'localhost',
    'a.localhost',
    'x.internal',
    'printer.local',
  ])
    assert.equal(isPrivateAddress(host), true, host)
  for (const host of ['8.8.8.8', '172.32.0.1', '172.15.0.1', 'api.getpostman.com']) assert.equal(isPrivateAddress(host), false, host)
  assert.equal(checkEndpoint('https://api.getpostman.com/collections/x').ok, true)
  assert.equal(checkEndpoint('not a url').ok, false)
})

test('a response is cut off at the size cap, even when it declares no length', async () => {
  const big = JSON.stringify({ collection: { info: {}, item: [], pad: 'x'.repeat(5000) } })
  const stream = () =>
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big.slice(0, 2000)))
        controller.enqueue(new TextEncoder().encode(big.slice(2000)))
        controller.close()
      },
    })
  const result = await fetchPostmanCollection({
    id: 'x',
    apiKey: KEY,
    maxBytes: 3000,
    fetchImpl: (async () => new Response(stream())) as never,
  })
  assert.equal(result.ok, false)
  assert.match(result.ok ? '' : result.problem, /larger than the allowed size/)
  const declared = await fetchPostmanCollection({
    id: 'x',
    apiKey: KEY,
    maxBytes: 100,
    fetchImpl: (async () => new Response('{}', { headers: { 'content-length': '999999' } })) as never,
  })
  assert.match(declared.ok ? '' : declared.problem, /larger than the allowed size/)
})

test('debug output names hosts and statuses and never the key or the collection id', async () => {
  const lines: string[] = []
  await fetchPostmanCollection({
    id: 'secret-collection-id',
    apiKey: KEY,
    debug: (line) => lines.push(line),
    fetchImpl: (async () => new Response(JSON.stringify({ collection }))) as never,
  })
  assert.deepEqual(lines, ['GET api.getpostman.com/collections/[id]', 'status 200'])
  const failing: string[] = []
  await fetchPostmanCollection({
    id: 'x',
    apiKey: KEY,
    debug: (line) => failing.push(line),
    fetchImpl: (async () => {
      throw new Error(`boom ${KEY}`)
    }) as never,
  })
  assert.ok(failing.every((line) => !line.includes(KEY)))
})

test('a key file must be a plain, small file with only the key, and not readable by others', () => {
  const good = path.join(tmp, 'key')
  fs.writeFileSync(good, `${KEY}\n`, { mode: 0o600 })
  assert.deepEqual(readKeyFile(good), { ok: true, key: KEY })
  assert.equal(readKeyFile(path.join(tmp, 'missing')).ok, false)
  assert.equal(readKeyFile(tmp).ok, false)
  const two = path.join(tmp, 'two')
  fs.writeFileSync(two, 'a b', { mode: 0o600 })
  assert.match((readKeyFile(two) as { problem: string }).problem, /only the key/)
  const big = path.join(tmp, 'big')
  fs.writeFileSync(big, 'x'.repeat(5000), { mode: 0o600 })
  assert.match((readKeyFile(big) as { problem: string }).problem, /too large/)
  const empty = path.join(tmp, 'empty')
  fs.writeFileSync(empty, '\n', { mode: 0o600 })
  assert.equal(readKeyFile(empty).ok, false)
  if (process.platform !== 'win32') {
    const open = path.join(tmp, 'open')
    fs.writeFileSync(open, KEY, { mode: 0o644 })
    fs.chmodSync(open, 0o644)
    assert.match((readKeyFile(open) as { problem: string }).problem, /other users/)
  }
  try {
    const link = path.join(tmp, 'link')
    fs.symlinkSync(good, link)
    assert.match((readKeyFile(link) as { problem: string }).problem, /must not be a link/)
  } catch {
    /* links are not available for this account */
  }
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

test('the CLI refuses an unknown region and a bad key file before any request, and prints no key', () => {
  const region = cli(['fetch', 'postman', '--collection', 'x', '--output', 'o.json', '--region', 'evil.example.com'], {
    POSTMAN_API_KEY: KEY,
  })
  assert.equal(region.code, 2)
  assert.match(region.stderr, /region must be us or eu/)
  const missing = cli(['fetch', 'postman', '--collection', 'x', '--output', 'o.json', '--key-file', path.join(tmp, 'nope')])
  assert.equal(missing.code, 2)
  assert.match(missing.stderr, /key file cannot be read/)
  for (const out of [region, missing]) assert.ok(!out.stderr.includes(KEY) && !out.stdout.includes(KEY))
  assert.match(cli(['fetch', '--help']).stdout, /--key-file/)
})
