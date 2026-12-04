import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { parseCollection } from '../src/lib/parser'
import { analysisLimits, limitGaps } from '../src/lib/analysisLimits'
import { buildCoverage } from '../src/lib/coverage'
import { cleanCollection } from './fixtures'

const SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'
const withItems = (item: unknown[], extra: Record<string, unknown> = {}) => ({
  info: { name: 'Limits', schema: SCHEMA },
  item,
  variable: [{ key: 'baseUrl', value: 'https://api.example.com' }],
  ...extra,
})
const req = (name: string, url: string, extra: Record<string, unknown> = {}) => ({
  name,
  request: { method: 'GET', url, description: 'd' },
  ...extra,
})

test('a plain collection has no analysis limits', () => {
  const limits = analysisLimits(parseCollection(cleanCollection()))
  assert.deepEqual(limits, { warnings: [], unsupportedProtocols: {}, unsupportedScripts: 0, unresolvedHosts: 0 })
  assert.deepEqual(limitGaps(limits), [])
})

test('parser warnings, other protocols, dynamic scripts and unresolved hosts each limit the analysis', () => {
  const collection = withItems(
    [
      req('Socket', 'wss://stream.example.com/feed'),
      req('Hidden host', '{{gatewayHost}}/items'),
      req('Known host', '{{baseUrl}}/items'),
      req('Dynamic', '{{baseUrl}}/d', { event: [{ listen: 'prerequest', script: { exec: ['eval(pm.variables.get("code"))'] } }] }),
      'not an item',
    ],
    { event: [{ listen: 'test', script: { exec: ['const x = require(moduleName)'] } }] }
  )
  const limits = analysisLimits(parseCollection(collection))
  assert.equal(limits.unsupportedProtocols.websocket, 1)
  assert.equal(limits.unresolvedHosts, 1)
  assert.equal(limits.unsupportedScripts, 2)
  assert.ok(limits.warnings.length > 0)
  const coverage = buildCoverage({ requests: 4, audit: {}, packs: ['core'], active: 0, suppressed: 0, limits })
  assert.equal(coverage.analysis, 'partial')
  assert.equal(coverage.verdict, 'clean_with_gaps', 'a partial analysis cannot be a clean result')
  assert.match(coverage.gaps.join('\n'), /websocket request\(s\) are only checked as plain HTTP/)
  assert.match(coverage.gaps.join('\n'), /host variable that no input defines/)
  assert.match(coverage.gaps.join('\n'), /dynamic constructs/)
  assert.equal(
    buildCoverage({ requests: 4, audit: {}, packs: ['core'], active: 3, suppressed: 0, limits }).analysis,
    'partial',
    'findings do not make it complete'
  )
})

test('static, simple scripts are not flagged as dynamic', () => {
  const limits = analysisLimits(
    parseCollection(
      withItems([
        req('Ok', '{{baseUrl}}/x', {
          event: [
            {
              listen: 'test',
              script: { exec: ['pm.test("ok", function () {})', 'setTimeout(() => {}, 10)', 'const m = require("lodash")'] },
            },
          ],
        }),
      ])
    )
  )
  assert.equal(limits.unsupportedScripts, 0)
})

test('strict CI fails an incomplete analysis with its own reason', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'postscope-limits-'))
  try {
    const file = path.join(dir, 'c.postman_collection.json')
    fs.writeFileSync(
      file,
      JSON.stringify(
        withItems([req('Socket', 'wss://stream.example.com/feed')], {
          auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{t}}' }] },
        })
      )
    )
    const run = (...args: string[]) =>
      spawnSync(process.execPath, ['--import', 'tsx', 'cli/postscope.ts', file, '--no-config', '--fail-on', 'none', ...args], {
        encoding: 'utf8',
        cwd: process.cwd(),
      })
    const normal = run()
    assert.equal(normal.status, 0, normal.stderr)
    assert.match(normal.stdout, /Coverage: .*websocket/)
    const strict = run('--require-complete-analysis')
    assert.equal(strict.status, 1)
    assert.match(strict.stderr, /FAIL \(incomplete analysis: .*websocket/)
    assert.doesNotMatch(strict.stderr, /not a governed result/)
    const json = JSON.parse(run('--format', 'json').stdout)
    assert.equal(json.provenance.coverage.analysis, 'partial')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
