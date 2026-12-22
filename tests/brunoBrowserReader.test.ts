import assert from 'node:assert/strict'
import test from 'node:test'
import { readBrunoFiles, type BrowserFile } from '../src/lib/bruno/browserReader'

const file = (path: string, size = 10, text = 'x'): BrowserFile => ({ path, size, text: async () => text })

test('reads only .bru and bruno.json', async () => {
  const result = await readBrunoFiles([
    file('bruno.json'),
    file('a.bru'),
    file('README.md'),
    file('node_modules/x.bru'),
    file('.git/y.bru'),
  ])
  assert.deepEqual(
    result.files.map((f) => f.path),
    ['bruno.json', 'a.bru']
  )
  assert.equal(
    result.notes.some((n) => n.includes('README.md')),
    false
  )
})

test('roots at the shallowest bruno.json', async () => {
  const result = await readBrunoFiles([file('repo/api/users/get.bru'), file('repo/api/bruno.json')])
  assert.equal(result.root, 'repo/api')
  assert.deepEqual(
    result.files.map((f) => f.path),
    ['bruno.json', 'users/get.bru']
  )
  assert.ok(result.notes.includes('Collection found in repo/api'))
})

test('stops at the file limit', async () => {
  const input = Array.from({ length: 2001 }, (_, i) => file(`r${String(i).padStart(4, '0')}.bru`))
  const result = await readBrunoFiles(input)
  assert.equal(result.files.length, 2000)
  assert.ok(result.notes.some((n) => /2000 files/.test(n)))
})

test('skips a file over 2 MB and stops at 20 MB in total', async () => {
  const big = await readBrunoFiles([file('big.bru', 2_000_001), file('ok.bru')])
  assert.deepEqual(
    big.files.map((f) => f.path),
    ['ok.bru']
  )
  assert.ok(big.notes.some((n) => n.includes('big.bru')))
  const many = await readBrunoFiles(Array.from({ length: 11 }, (_, i) => file(`f${String(i).padStart(2, '0')}.bru`, 2_000_000)))
  assert.equal(many.files.length, 10)
  assert.ok(many.notes.some((n) => n.includes('f10.bru')))
})
