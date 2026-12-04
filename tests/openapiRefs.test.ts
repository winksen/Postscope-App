import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { REF_LIMITS, resolveOpenApiRefs } from '../server/openapiRefs'

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-refs-'))
after(() => fs.rmSync(base, { recursive: true, force: true }))

let counter = 0
/** A fresh project folder (the approved root) next to a folder that is outside it. */
function project(files: Record<string, string>) {
  const dir = path.join(base, `p${(counter += 1)}`)
  const root = path.join(dir, 'root')
  fs.mkdirSync(root, { recursive: true })
  fs.mkdirSync(path.join(dir, 'outside'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'outside', 'secret.yaml'), 'secret: true\n')
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
  return { dir, root, entry: path.join(root, 'openapi.yaml') }
}
const codes = (result: ReturnType<typeof resolveOpenApiRefs>) => result.diagnostics.map((d) => d.code)

test('internal and relative file references are resolved and nothing is reported', () => {
  const { root, entry } = project({
    'openapi.yaml':
      'openapi: "3.0.3"\npaths:\n  /a:\n    get:\n      parameters:\n        - $ref: "#/components/parameters/Limit"\n        - $ref: "./shared/params.yaml#/Trace"\ncomponents:\n  parameters:\n    Limit: {name: limit, in: query}\n',
    'shared/params.yaml': 'Trace:\n  name: trace\n  in: header\n  schema:\n    $ref: "./types.yaml#/Id"\n',
    'shared/types.yaml': 'Id:\n  type: string\n',
  })
  const result = resolveOpenApiRefs(entry, root)
  assert.deepEqual(result.diagnostics, [])
  assert.equal(result.complete, true)
  assert.deepEqual(result.files, ['openapi.yaml', 'shared/params.yaml', 'shared/types.yaml'])
  const parameters = (result.document as { paths: Record<string, { get: { parameters: unknown[] } }> }).paths['/a'].get.parameters
  assert.deepEqual(parameters, [
    { name: 'limit', in: 'query' },
    { name: 'trace', in: 'header', schema: { type: 'string' } },
  ])
})

test('network references are reported and never fetched', async () => {
  const attempts: string[] = []
  const original = net.Socket.prototype.connect
  net.Socket.prototype.connect = function (...args: unknown[]) {
    attempts.push(JSON.stringify(args[0]))
    throw new Error('network access attempted')
  } as typeof net.Socket.prototype.connect
  const originalFetch = globalThis.fetch
  globalThis.fetch = (() => {
    attempts.push('fetch')
    throw new Error('network access attempted')
  }) as typeof fetch
  try {
    const { root, entry } = project({
      'openapi.yaml':
        'a:\n  $ref: "https://evil.example/x.yaml#/a"\nb:\n  $ref: "//evil.example/x.yaml"\nc:\n  $ref: "file:///etc/passwd"\nd:\n  $ref: "ftp://evil.example/x"\n',
    })
    const result = resolveOpenApiRefs(entry, root)
    assert.deepEqual(codes(result), ['network', 'network', 'network', 'network'])
    assert.deepEqual(attempts, [])
    assert.equal(result.complete, false)
  } finally {
    net.Socket.prototype.connect = original
    globalThis.fetch = originalFetch
  }
})

test('traversal and absolute paths outside the root are refused and not read', () => {
  const { root, entry } = project({
    'openapi.yaml':
      'a:\n  $ref: "../outside/secret.yaml#/secret"\nb:\n  $ref: "sub/../../outside/secret.yaml"\nc:\n  $ref: "/etc/passwd"\nd:\n  $ref: "C:/Windows/win.ini"\ne:\n  $ref: "..%2Foutside%2Fsecret.yaml"\n',
  })
  const result = resolveOpenApiRefs(entry, root)
  assert.deepEqual(codes(result), ['outside-root', 'outside-root', 'outside-root', 'outside-root', 'outside-root'])
  assert.deepEqual(result.files, ['openapi.yaml'], 'the outside file was never read')
  assert.equal((result.document as { a: unknown }).a !== undefined && JSON.stringify(result.document).includes('"secret":true'), false)
})

test('a symlink that points outside the root is refused', (t) => {
  const { dir, root, entry } = project({
    'openapi.yaml': 'a:\n  $ref: "./link.yaml#/secret"\nb:\n  $ref: "./linkdir/secret.yaml#/secret"\n',
  })
  // A directory junction needs no privilege on Windows; a file symlink does.
  let made = 0
  const tryLink = (target: string, link: string, type?: 'junction') => {
    try {
      fs.symlinkSync(target, link, type)
      made += 1
    } catch {
      /* not available for this account */
    }
  }
  tryLink(path.join(dir, 'outside'), path.join(root, 'linkdir'), 'junction')
  tryLink(path.join(dir, 'outside', 'secret.yaml'), path.join(root, 'link.yaml'))
  if (!made) {
    t.skip('this account cannot create links')
    return
  }
  const result = resolveOpenApiRefs(entry, root)
  assert.equal(result.diagnostics.length, 2)
  assert.ok(result.diagnostics.every((d) => d.code === 'outside-root' || (made === 1 && d.code === 'missing')))
  assert.deepEqual(result.files, ['openapi.yaml'])
})

test('a symlink that stays inside the root is allowed', (t) => {
  const { root, entry } = project({ 'openapi.yaml': 'a:\n  $ref: "./alias.yaml#/v"\n', 'real.yaml': 'v: 1\n' })
  try {
    fs.symlinkSync(path.join(root, 'real.yaml'), path.join(root, 'alias.yaml'))
  } catch {
    t.skip('this account cannot create symbolic links')
    return
  }
  const result = resolveOpenApiRefs(entry, root)
  assert.deepEqual(result.diagnostics, [])
  assert.deepEqual((result.document as { a: unknown }).a, 1)
})

test('missing files and missing pointers stay in the result as references with a diagnostic', () => {
  const { root, entry } = project({
    'openapi.yaml': 'a:\n  $ref: "./nope.yaml#/x"\nb:\n  $ref: "#/missing/path"\n',
    'other.yaml': 'x: 1\n',
  })
  const result = resolveOpenApiRefs(entry, root)
  assert.deepEqual(codes(result), ['missing', 'pointer'])
  assert.deepEqual((result.document as { a: unknown }).a, { $ref: './nope.yaml#/x' }, 'the reference is kept, not dropped')
  assert.equal(result.complete, false)
  assert.match(result.diagnostics[0].at, /^openapi\.yaml#\/a$/)
})

test('cyclic references are cut and reported, including across files', () => {
  const { root, entry } = project({
    'openapi.yaml': 'node:\n  $ref: "#/loop"\nloop:\n  a:\n    $ref: "#/loop"\nacross:\n  $ref: "./b.yaml#/b"\n',
    'b.yaml': 'b:\n  next:\n    $ref: "./c.yaml#/c"\n',
    'c.yaml': 'c:\n  back:\n    $ref: "./b.yaml#/b"\n',
  })
  const result = resolveOpenApiRefs(entry, root)
  assert.ok(result.diagnostics.length >= 2)
  assert.ok(
    result.diagnostics.every((d) => d.code === 'cycle'),
    codes(result).join()
  )
  assert.equal(result.complete, false)
})

test('reference chains deeper than the limit stop with a diagnostic', () => {
  const lines = ['n0: {v: 1}']
  for (let i = 1; i <= REF_LIMITS.depth + 5; i += 1) lines.push(`n${i}:\n  $ref: "#/n${i - 1}"`)
  lines.push(`top:\n  $ref: "#/n${REF_LIMITS.depth + 5}"`)
  const { root, entry } = project({ 'openapi.yaml': lines.join('\n') + '\n' })
  const result = resolveOpenApiRefs(entry, root)
  assert.ok(codes(result).includes('depth'))
  assert.equal(result.complete, false)
})

test('too many files and oversized or invalid referenced files are reported', () => {
  const files: Record<string, string> = {}
  const refs: string[] = []
  for (let i = 0; i < REF_LIMITS.files + 3; i += 1) {
    files[`f${i}.yaml`] = 'v: 1\n'
    refs.push(`r${i}:\n  $ref: "./f${i}.yaml#/v"`)
  }
  files['openapi.yaml'] = 'bad:\n  $ref: "./bad.yaml"' + '\n' + refs.join('\n') + '\n'
  files['bad.yaml'] = 'x: !!js/function "function(){}"\n'
  const { root, entry } = project(files)
  const result = resolveOpenApiRefs(entry, root)
  assert.ok(codes(result).includes('limit'))
  assert.ok(codes(result).includes('invalid'))
  assert.ok(result.files.length <= REF_LIMITS.files)
})

test('an entry file that is missing or outside the root is a diagnostic, not an exception', () => {
  const { dir, root } = project({ 'openapi.yaml': 'a: 1\n' })
  assert.deepEqual(codes(resolveOpenApiRefs(path.join(root, 'none.yaml'), root)), ['missing'])
  assert.deepEqual(codes(resolveOpenApiRefs(path.join(dir, 'outside', 'secret.yaml'), root)), ['outside-root'])
})

test('JSON pointers decode escapes and array indexes', () => {
  const { root, entry } = project({
    'openapi.yaml':
      'paths:\n  /a/b:\n    get: {id: one}\nlist:\n  - {n: 1}\n  - {n: 2}\nx:\n  $ref: "#/paths/~1a~1b/get"\ny:\n  $ref: "#/list/1"\nz:\n  $ref: "#/paths/%2Fa%2Fb/get"\n',
  })
  const result = resolveOpenApiRefs(entry, root)
  assert.deepEqual(result.diagnostics, [])
  const doc = result.document as { x: unknown; y: unknown; z: unknown }
  assert.deepEqual(doc.x, { id: 'one' })
  assert.deepEqual(doc.y, { n: 2 })
  assert.deepEqual(doc.z, { id: 'one' })
})
