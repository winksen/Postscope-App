import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { diagnose } from '../cli/diagnostics'
import { runInit } from '../cli/init'
import { cleanCollection, kitchenSinkCollection } from './fixtures'

test('rehearsal: an empty repository gets a setup, a gate result and diagnostics for mixed formats', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-pilot-'))
  assert.equal(runInit(['--platform', 'github', '--write'], '0.5.39', root).code, 0)
  assert.ok(fs.existsSync(path.join(root, '.github/workflows/postscope.yml')))
  const collections = path.join(root, 'collections')
  fs.mkdirSync(collections)
  const scan = (name: string, content: unknown) => {
    fs.writeFileSync(path.join(collections, name), JSON.stringify(content))
    return spawnSync(
      process.execPath,
      ['--import', pathToFileURL(path.resolve('node_modules/tsx/dist/loader.mjs')).href, path.resolve('cli/postscope.ts'), 'collections'],
      { cwd: root, encoding: 'utf8', timeout: 90_000 }
    )
  }
  assert.equal(scan('a.postman_collection.json', cleanCollection()).status, 0)
  assert.equal(scan('b.postman_collection.json', kitchenSinkCollection()).status, 1)
  const bruno = path.join(root, 'bruno')
  fs.mkdirSync(bruno)
  fs.writeFileSync(path.join(bruno, 'bruno.json'), '{"version":"1","name":"b","type":"collection"}')
  fs.writeFileSync(path.join(bruno, 'a.bru'), 'meta {\n  name: a\n}\n\nget {\n  url: http://api.example.test\n}\n')
  assert.ok(diagnose(bruno).length)
  const spec = path.join(root, 'openapi.json')
  fs.writeFileSync(spec, '{"openapi":"3.0.3","info":{"title":"t","version":"1"},"paths":{}}')
  assert.deepEqual(diagnose(spec), [])
  fs.rmSync(root, { recursive: true, force: true })
})
